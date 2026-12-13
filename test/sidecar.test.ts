import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createLogger, ensureRuntimeDirs, loadConfig } from "../src/config.js";
import { FakeDriver } from "../src/fake-driver.js";
import {
  persistJobInitArtifacts,
  persistResponseMarkdown,
  persistStatusSentinel,
} from "../src/job-store.js";
import { JobManager } from "../src/jobs.js";
import { StartedSidecar, startSidecarServer } from "../src/sidecar/server.js";
import { MAX_PREVIEW_BYTES } from "../src/sidecar/board-store.js";
import { JobMeta, JobProgressSnapshot } from "../src/types.js";

const cleanupHooks: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupHooks.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

afterEach(async () => {
  for (const hook of cleanupHooks.splice(0, cleanupHooks.length).reverse()) {
    await hook();
  }
});

async function seedRun(
  runsDir: string,
  jobId: string,
  status: JobMeta["status"],
  responseText?: string
): Promise<string> {
  const artifactDir = path.join(runsDir, jobId);
  fs.mkdirSync(artifactDir, { recursive: true });
  const nowIso = "2026-12-13T05:00:00.000Z";
  const meta: JobMeta = {
    job_id: jobId,
    status,
    artifact_dir: artifactDir,
    conversation_url: "https://gemini.google.com/app/sidecar-test",
    intent: "plan",
    mode_requested: "chat",
    upload_summary: {
      strategy_used: "none",
      attached_paths: [],
      source_file_count: 0,
      total_bytes: 0,
      deduplicated_count: 0,
    },
    files: [],
    skipped_files: [],
    warnings: [],
    include_thinking: false,
    created_at: nowIso,
    updated_at: nowIso,
    ...(status === "done" ? { finished_at: nowIso } : {}),
    timing: { queued_ms: 1, run_ms: 10 },
  };
  const progress: JobProgressSnapshot = {
    job_id: jobId,
    phase: status === "running" || status === "pending" ? "streaming" : status,
    elapsed_ms: 11,
    last_event_at: nowIso,
    recent_activities: [],
    latest_text: null,
    warnings: [],
  };
  await persistJobInitArtifacts({
    artifactDir,
    finalPrompt: "prompt",
    uploadSummary: meta.upload_summary,
    files: [],
    skippedFiles: [],
    initialProgress: progress,
    meta,
  });
  if (status === "done") {
    await persistStatusSentinel(artifactDir, {
      status: "done",
      finished_at: nowIso,
      conversation_url: meta.conversation_url,
    });
  }
  if (responseText !== undefined) {
    await persistResponseMarkdown(artifactDir, responseText);
  }
  return artifactDir;
}

describe("hardened Antigravity Sidecar server", () => {
  it("serves static board assets, enforces timing-safe token auth, caps <=16 KiB preview, enforces 64 KiB body limit, and signals cross-process cancel/delete", async () => {
    const homeDir = makeTempDir("gemini-sidecar-home-");
    const { runsDir } = ensureRuntimeDirs(homeDir);
    const doneId = "20261213-130001-aa11bb";
    const oversizedMd = "## Big\n\n" + "内容😀".repeat(4000);
    await seedRun(runsDir, doneId, "done", oversizedMd);

    const activeId = "20261213-130002-cc22dd";
    const activeDir = await seedRun(runsDir, activeId, "running");

    const token = "secret-sidecar-token-123";
    const sidecar: StartedSidecar = await startSidecarServer({
      port: 0,
      token,
      runsDir,
      quiet: true,
    });
    cleanupHooks.push(() => sidecar.close());

    for (const staticPath of ["/", "/board.css", "/board.js", "/sidecar-bridge.js"]) {
      const res = await fetch(`${sidecar.url}${staticPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${staticPath}`);
    }

    const noAuth = await fetch(`${sidecar.url}/api/board`);
    assert.equal(noAuth.status, 401);

    const wrongAuth = await fetch(`${sidecar.url}/api/board`, {
      headers: { "X-Sidecar-Token": "wrong-token" },
    });
    assert.equal(wrongAuth.status, 401);

    const boardRes = await fetch(`${sidecar.url}/api/board`, {
      headers: { "X-Sidecar-Token": token },
    });
    assert.equal(boardRes.status, 200);
    const boardJson = (await boardRes.json()) as {
      ok: boolean;
      counts: { total: number; done: number; active: number };
      jobs: Array<{ job_id: string }>;
    };
    assert.equal(boardJson.ok, true);
    assert.equal(boardJson.counts.total, 2);
    assert.equal(boardJson.counts.done, 1);
    assert.equal(boardJson.counts.active, 1);

    const badJobRes = await fetch(`${sidecar.url}/api/job?id=..%2Fbad`, {
      headers: { "X-Sidecar-Token": token },
    });
    assert.equal(badJobRes.status, 400);

    const missingJobRes = await fetch(`${sidecar.url}/api/job?id=20261213-000000-000000`, {
      headers: { "X-Sidecar-Token": token },
    });
    assert.equal(missingJobRes.status, 404);

    const bigDetailRes = await fetch(`${sidecar.url}/api/job?id=${doneId}`, {
      headers: { "X-Sidecar-Token": token },
    });
    assert.equal(bigDetailRes.status, 200);
    const detail = (await bigDetailRes.json()) as {
      response_preview?: string;
      response_preview_truncated: boolean;
      response_bytes: number;
    };
    assert.equal(detail.response_preview_truncated, true);
    assert.ok(detail.response_bytes > MAX_PREVIEW_BYTES);
    assert.ok(Buffer.byteLength(detail.response_preview ?? "", "utf8") <= MAX_PREVIEW_BYTES);
    assert.equal((detail.response_preview ?? "").includes("\uFFFD"), false);

    const oversizedBody = JSON.stringify({ id: doneId, pad: "x".repeat(70 * 1024) });
    const tooLargeRes = await fetch(`${sidecar.url}/api/cancel`, {
      method: "POST",
      headers: {
        "X-Sidecar-Token": token,
        "Content-Type": "application/json",
      },
      body: oversizedBody,
    });
    assert.equal(tooLargeRes.status, 413);

    const delActiveRes = await fetch(`${sidecar.url}/api/delete`, {
      method: "POST",
      headers: {
        "X-Sidecar-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: activeId }),
    });
    assert.equal(delActiveRes.status, 409);

    const cancelActiveRes = await fetch(`${sidecar.url}/api/cancel`, {
      method: "POST",
      headers: {
        "X-Sidecar-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: activeId }),
    });
    assert.equal(cancelActiveRes.status, 200);
    assert.equal(fs.existsSync(path.join(activeDir, "cancel.request")), true);

    const delDoneRes = await fetch(`${sidecar.url}/api/delete`, {
      method: "POST",
      headers: {
        "X-Sidecar-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: doneId }),
    });
    assert.equal(delDoneRes.status, 200);
    assert.equal(fs.existsSync(path.join(runsDir, doneId)), false);
  });

  it("cancels a live JobManager slow task when Sidecar writes cancel.request", async () => {
    const homeDir = makeTempDir("gemini-sidecar-live-");
    const cfg = loadConfig({ GEMINI_MCP_HOME: homeDir });
    const driver = new FakeDriver(cfg, {
      behavior: "slow",
      delayMs: 1200,
      partialMarkdown: "## Partial\n\nInterrupted via cancel.request",
    });
    const manager = new JobManager(cfg, driver, createLogger(homeDir));

    const sidecar = await startSidecarServer({
      port: 0,
      token: "tok-live",
      runsDir: ensureRuntimeDirs(homeDir).runsDir,
      quiet: true,
    });
    cleanupHooks.push(() => sidecar.close());

    const pending = await manager.submit({
      prompt: "Slow job",
      intent: "plan",
      mode: "chat",
      upload_strategy: "auto",
      truncate_large_files: false,
      raw_prompt: false,
      language: "zh",
      reuse_current: false,
      force: false,
      include_thinking: false,
      wait_seconds: 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    const cancelRes = await fetch(`${sidecar.url}/api/cancel`, {
      method: "POST",
      headers: {
        "X-Sidecar-Token": "tok-live",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: pending.job_id }),
    });
    assert.equal(cancelRes.status, 200);

    const final = await manager.getResult(pending.job_id, 5);
    assert.equal(final.status, "canceled");
    assert.match(final.response_markdown ?? "", /Partial/);
  });
});
