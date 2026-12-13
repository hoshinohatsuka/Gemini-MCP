import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ensureRuntimeDirs } from "../src/config.js";
import { formatDoctorText, parseDoctorArgs, runDoctor } from "../src/doctor.js";
import { persistJobInitArtifacts } from "../src/job-store.js";
import { JobMeta, JobProgressSnapshot } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("doctor CLI & checks", () => {
  it("parses --check, --ping, --json, and --help flags", () => {
    assert.deepEqual(parseDoctorArgs([]), {
      check: true,
      ping: false,
      json: false,
      help: false,
    });
    assert.deepEqual(parseDoctorArgs(["--ping", "--json"]), {
      check: false,
      ping: true,
      json: true,
      help: false,
    });
    assert.equal(parseDoctorArgs(["--help"]).help, true);
  });

  it("runs zero-token --check cleanly on isolated homeDir and summarizes recent jobs", async () => {
    const homeDir = makeTempDir("gemini-doctor-home-");
    const { runsDir } = ensureRuntimeDirs(homeDir);
    const jobId = "20261213-120000-abcdef";
    const artifactDir = path.join(runsDir, jobId);
    fs.mkdirSync(artifactDir, { recursive: true });
    const nowIso = "2026-12-13T04:00:00.000Z";
    const meta: JobMeta = {
      job_id: jobId,
      status: "done",
      artifact_dir: artifactDir,
      conversation_url: "https://gemini.google.com/app/doc123",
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
      finished_at: nowIso,
      timing: { queued_ms: 1, run_ms: 10 },
    };
    const progress: JobProgressSnapshot = {
      job_id: jobId,
      phase: "done",
      elapsed_ms: 11,
      last_event_at: nowIso,
      recent_activities: [],
      latest_text: null,
      warnings: [],
    };
    await persistJobInitArtifacts({
      artifactDir,
      finalPrompt: "test prompt",
      uploadSummary: meta.upload_summary,
      files: [],
      skippedFiles: [],
      initialProgress: progress,
      meta,
    });

    const report = await runDoctor({
      check: true,
      ping: false,
      env: {
        ...process.env,
        GEMINI_MCP_HOME: homeDir,
        GEMINI_CDP_URL: "http://127.0.0.1:59999",
      },
    });

    assert.equal(report.ok, true);
    assert.equal(report.mode, "check");
    assert.equal(report.config.ok, true);
    assert.equal(report.runtime_dirs.writable, true);
    assert.equal(report.cdp.probed, true);
    assert.equal(report.cdp.reachable, false);
    assert.equal(report.jobs.recent_count, 1);
    assert.equal(report.jobs.recent[0].job_id, jobId);
    assert.equal(report.live_ping, undefined);

    const text = formatDoctorText(report);
    assert.match(text, /Doctor \(check\) — OK/);
    assert.match(text, /20261213-120000-abcdef\[done\]/);
  });

  it("reports malformed config cleanly with ok=false", async () => {
    const homeDir = makeTempDir("gemini-doctor-bad-");
    fs.writeFileSync(path.join(homeDir, "config.json"), "{ invalid", "utf8");

    const report = await runDoctor({
      check: true,
      env: {
        ...process.env,
        GEMINI_MCP_HOME: homeDir,
      },
    });

    assert.equal(report.ok, false);
    assert.equal(report.config.ok, false);
    assert.match(report.config.error ?? "", /config\.json/);
  });
});
