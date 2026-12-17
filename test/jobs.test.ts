import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createLogger, loadConfig } from "../src/config.js";
import { FakeDriver } from "../src/fake-driver.js";
import { JobManager } from "../src/jobs.js";
import { AppConfig, JobMeta, McpToolError, SendInput } from "../src/types.js";

function makeBaseInput(overrides: Partial<SendInput> = {}): SendInput {
  return {
    prompt: "Plan the architecture",
    intent: "plan",
    mode: "chat",
    upload_strategy: "auto",
    truncate_large_files: false,
    raw_prompt: false,
    language: "zh",
    reuse_current: false,
    force: false,
    include_thinking: false,
    ...overrides,
  };
}

describe("JobManager", () => {
  let homeDir: string;
  let config: AppConfig;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-jobs-test-"));
    const loaded = loadConfig({ GEMINI_MCP_HOME: homeDir });
    config = {
      ...loaded,
      limits: {
        ...loaded.limits,
        minIntervalSeconds: 0,
        maxJobsPerHour: 0,
        maxQueueSize: 2,
        defaultWaitSeconds: 5,
      },
    };
  });

  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it("returns pending on short wait_seconds, persists artifacts, and completes via getResult", async () => {
    const driver = new FakeDriver(config, {
      behavior: "slow",
      delayMs: 120,
      replyMarkdown: "## 结论\n\nAll good.",
    });
    const manager = new JobManager(config, driver, createLogger(homeDir));

    const first = await manager.submit(makeBaseInput({ wait_seconds: 0 }));
    assert.ok(first.status === "queued" || first.status === "pending");
    assert.ok(fs.existsSync(path.join(first.artifact_dir, "prompt.md")));
    assert.ok(fs.existsSync(path.join(first.artifact_dir, "manifest.json")));
    assert.ok(fs.existsSync(path.join(first.artifact_dir, "meta.json")));

    const completed = await manager.getResult(first.job_id, 5);
    assert.equal(completed.status, "done");
    assert.equal(completed.response_markdown, "## 结论\n\nAll good.");
    assert.ok(fs.existsSync(path.join(first.artifact_dir, "response.md")));

    // Fresh JobManager instance reads result cleanly from disk.
    const reloadedManager = new JobManager(config, driver, createLogger(homeDir));
    const fromDisk = await reloadedManager.getResult(first.job_id, 0);
    assert.equal(fromDisk.status, "done");
    assert.equal(fromDisk.response_markdown, "## 结论\n\nAll good.");
  });

  it("recovers an interrupted running job from disk using conversation_url", async () => {
    const driver = new FakeDriver(config);
    const jobId = "20261210-010203-abcdef";
    const jobDir = path.join(homeDir, "runs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const convUrl = "https://gemini.google.com/app/recovered123";
    driver.seedConversation(convUrl, "## 结论\n\nRecovered reply!");

    const meta: JobMeta = {
      job_id: jobId,
      status: "running",
      artifact_dir: jobDir,
      conversation_url: convUrl,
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
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      timing: { queued_ms: 0, run_ms: 1000 },
    };
    fs.writeFileSync(path.join(jobDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

    const manager = new JobManager(config, driver, createLogger(homeDir));
    const res = await manager.getResult(jobId, 0);
    assert.equal(res.status, "done");
    assert.equal(res.response_markdown, "## 结论\n\nRecovered reply!");
  });

  it("cancels an active slow job while preserving partial text, and enforces maxQueueSize", async () => {
    const driver = new FakeDriver(config, {
      behavior: "slow",
      delayMs: 800,
      partialMarkdown: "## 结论\n\nPartial output saved.",
    });
    const manager = new JobManager(config, driver, createLogger(homeDir));

    const j1 = await manager.submit(makeBaseInput({ wait_seconds: 0 }));
    const j2 = await manager.submit(makeBaseInput({ wait_seconds: 0 }));

    await assert.rejects(
      () => manager.submit(makeBaseInput({ wait_seconds: 0 })),
      (err: unknown) => err instanceof McpToolError && err.code === "QUEUE_FULL"
    );

    const canceledQueued = await manager.cancel(j2.job_id);
    assert.equal(canceledQueued.status, "canceled");

    const canceledActive = await manager.cancel(j1.job_id);
    assert.equal(canceledActive.status, "canceled");
    assert.equal(canceledActive.response_markdown, "## 结论\n\nPartial output saved.");
  });

  it("enforces local minIntervalSeconds pacing", async () => {
    const pacedConfig: AppConfig = {
      ...config,
      limits: {
        ...config.limits,
        minIntervalSeconds: 30,
      },
    };
    const driver = new FakeDriver(pacedConfig, { behavior: "fast", delayMs: 5 });
    const manager = new JobManager(pacedConfig, driver, createLogger(homeDir));

    const first = await manager.submit(makeBaseInput({ wait_seconds: 5 }));
    assert.equal(first.status, "done");

    await assert.rejects(
      () => manager.submit(makeBaseInput({ wait_seconds: 5 })),
      (err: unknown) => err instanceof McpToolError && err.code === "RATE_LIMITED_LOCAL"
    );
  });

  it("clears long wait_seconds timeouts cleanly when rapid sequential jobs finish early", async () => {
    const driver = new FakeDriver(config, {
      behavior: "fast",
      delayMs: 5,
      replyMarkdown: "## 结论\n\nFast clean completion.",
    });
    const manager = new JobManager(config, driver, createLogger(homeDir));

    const r1 = await manager.submit(makeBaseInput({ wait_seconds: 60 }));
    const r2 = await manager.submit(makeBaseInput({ wait_seconds: 60 }));
    assert.equal(r1.status, "done");
    assert.equal(r2.status, "done");
    assert.notEqual(r1.job_id, r2.job_id);
  });

  it("reconciles interrupted meta.json using two-phase status.json sentinel without conversation_url", async () => {
    const driver = new FakeDriver(config);
    const jobId = "20261210-020304-deadbe";
    const jobDir = path.join(homeDir, "runs", jobId);
    fs.mkdirSync(jobDir, { recursive: true });

    const meta: JobMeta = {
      job_id: jobId,
      status: "running",
      artifact_dir: jobDir,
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
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      timing: { queued_ms: 0, run_ms: 500 },
    };
    fs.writeFileSync(path.join(jobDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
    fs.writeFileSync(path.join(jobDir, "response.md"), "## 结论\n\nCommitted before meta flush.", "utf8");
    fs.writeFileSync(
      path.join(jobDir, "status.json"),
      JSON.stringify(
        {
          status: "done",
          finished_at: new Date().toISOString(),
          mode_verified: "chat",
          model_label: "2.5 Pro",
          warnings: ["Sentinel warning preserved."],
        },
        null,
        2
      ),
      "utf8"
    );

    const manager = new JobManager(config, driver, createLogger(homeDir));
    const res = await manager.getResult(jobId, 0);
    assert.equal(res.status, "done");
    assert.equal(res.response_markdown, "## 结论\n\nCommitted before meta flush.");
    assert.equal(res.mode_verified, "chat");
    assert.ok(res.warnings.includes("Sentinel warning preserved."));

    const persistedMeta = JSON.parse(
      fs.readFileSync(path.join(jobDir, "meta.json"), "utf8")
    ) as JobMeta;
    assert.equal(persistedMeta.status, "done");
  });

  it("prunes oldest completed runs beyond maxRetainedRuns while preserving active jobs", async () => {
    const pruneConfig: AppConfig = {
      ...config,
      limits: {
        ...config.limits,
        maxRetainedRuns: 3,
        maxQueueSize: 5,
      },
    };
    const fastDriver = new FakeDriver(pruneConfig, { behavior: "fast", delayMs: 5 });
    const manager = new JobManager(pruneConfig, fastDriver, createLogger(homeDir));

    const runsDir = path.join(homeDir, "runs");
    const activeOldId = "20261201-000001-111111";
    const activeOldDir = path.join(runsDir, activeOldId);
    fs.mkdirSync(activeOldDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeOldDir, "meta.json"),
      JSON.stringify(
        {
          job_id: activeOldId,
          status: "running",
          artifact_dir: activeOldDir,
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
          created_at: "2026-12-01T00:00:01.000Z",
          updated_at: "2026-12-01T00:00:01.000Z",
          timing: { queued_ms: 0, run_ms: 0 },
        },
        null,
        2
      ),
      "utf8"
    );

    const completedIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const done = await manager.submit(makeBaseInput({ wait_seconds: 5 }));
      assert.equal(done.status, "done");
      completedIds.push(done.job_id);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    assert.equal(fs.existsSync(activeOldDir), true);
    assert.equal(fs.existsSync(path.join(runsDir, completedIds[0])), false);
    assert.equal(fs.existsSync(path.join(runsDir, completedIds[1])), false);
    assert.equal(fs.existsSync(path.join(runsDir, completedIds[2])), true);
    assert.equal(fs.existsSync(path.join(runsDir, completedIds[3])), true);
    assert.equal(fs.existsSync(path.join(runsDir, completedIds[4])), true);
  });

  it("caps oversized inline response_markdown while preserving full text in response.md and marks login as attention", async () => {
    const longReply = "## 结论\n\n" + "长内容😀".repeat(600);
    const cappedConfig: AppConfig = {
      ...config,
      limits: {
        ...config.limits,
        maxInlineResponseBytes: 1024,
      },
    };
    const driver = new FakeDriver(cappedConfig, {
      behavior: "fast",
      delayMs: 5,
      replyMarkdown: longReply,
    });
    const manager = new JobManager(cappedConfig, driver, createLogger(homeDir));

    const done = await manager.submit(makeBaseInput({ wait_seconds: 5 }));
    assert.equal(done.status, "done");
    assert.equal(done.response_truncated, true);
    assert.ok(done.response_file?.endsWith("response.md"));
    assert.ok(done.response_markdown);
    assert.ok(Buffer.byteLength(done.response_markdown, "utf8") <= 1024);
    assert.equal(done.response_markdown.includes("\uFFFD"), false);
    assert.equal(fs.readFileSync(done.response_file!, "utf8"), longReply);

    const loginDriver = new FakeDriver(cappedConfig, { behavior: "login_required" });
    const loginManager = new JobManager(cappedConfig, loginDriver, createLogger(homeDir));
    const attention = await loginManager.submit(makeBaseInput({ wait_seconds: 5 }));
    assert.equal(attention.status, "attention");
    assert.equal(attention.needs_user_action, "login_required");
    assert.equal(attention.error?.code, "LOGIN_REQUIRED");
    const sentinel = JSON.parse(
      fs.readFileSync(path.join(attention.artifact_dir, "status.json"), "utf8")
    ) as { status: string };
    assert.equal(sentinel.status, "attention");
  });

  it("supports continue_job_id, continue_last, optional getResult job_id, and conflict validation", async () => {
    const driver = new FakeDriver(config, {
      behavior: "fast",
      delayMs: 5,
      replyMarkdown: "## First reply",
    });
    const manager = new JobManager(config, driver, createLogger(homeDir));

    const first = await manager.submit(makeBaseInput({ wait_seconds: 5 }));
    assert.equal(first.status, "done");
    assert.ok(first.conversation_url?.startsWith("https://gemini.google.com/"));

    const latestViaOmittedId = await manager.getResult(undefined, 0);
    assert.equal(latestViaOmittedId.job_id, first.job_id);

    const contById = await manager.submit(
      makeBaseInput({ continue_job_id: first.job_id, wait_seconds: 5 })
    );
    assert.equal(contById.status, "done");
    assert.equal(contById.conversation_url, first.conversation_url);
    assert.ok(
      contById.warnings.some((w) => w.includes(`Continuing conversation thread from job ${first.job_id}`))
    );

    const contByLast = await manager.submit(
      makeBaseInput({ continue_last: true, wait_seconds: 5 })
    );
    assert.equal(contByLast.status, "done");
    assert.equal(contByLast.conversation_url, first.conversation_url);

    await assert.rejects(
      () =>
        manager.submit(
          makeBaseInput({
            conversation_url: "https://gemini.google.com/app/explicit",
            continue_last: true,
          })
        ),
      (err: unknown) => (err as { code?: string })?.code === "INVALID_INPUT"
    );

    const noUrlDriver = new FakeDriver(config, { behavior: "login_required" });
    const noUrlMgr = new JobManager(config, noUrlDriver, createLogger(homeDir));
    const failedJob = await noUrlMgr.submit(makeBaseInput({ wait_seconds: 5 }));
    assert.equal(failedJob.conversation_url, undefined);

    await assert.rejects(
      () => noUrlMgr.submit(makeBaseInput({ continue_job_id: failedJob.job_id })),
      (err: unknown) => (err as { code?: string })?.code === "INVALID_INPUT"
    );
  });

  it("defaults plan to task mode with Neon + high thinking, and runs core-file plan -> changed-file review loop", async () => {
    const driver = new FakeDriver(config, {
      behavior: "fast",
      delayMs: 5,
      replyMarkdown: "## 结论\n\nTask mode verified.",
    });
    const manager = new JobManager(config, driver, createLogger(homeDir));

    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-job-git-"));
    try {
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const a = 1;\n", "utf8");
      execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "ignore",
        windowsHide: true,
      });
      execFileSync("git", ["config", "user.name", "Tester"], {
        cwd: repoDir,
        stdio: "ignore",
        windowsHide: true,
      });
      execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        stdio: "ignore",
        windowsHide: true,
      });

      const planJob = await manager.submit({
        ...makeBaseInput({ intent: "plan", base_dir: repoDir, files: ["src/core.ts"] }),
        mode: undefined,
        wait_seconds: 5,
      });
      assert.equal(planJob.status, "done");
      assert.equal(planJob.mode_requested, "task");
      assert.equal(planJob.mode_verified, "task");
      assert.equal(planJob.model_label, "Neon");
      assert.equal(planJob.thinking_level_requested, "high");
      assert.equal(planJob.thinking_level_verified, "high");
      assert.equal(planJob.files.length, 1);

      // Local edit after plan
      fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const a = 42;\n", "utf8");

      const reviewJob = await manager.submit({
        ...makeBaseInput({
          intent: "review",
          prompt: "Review local edits",
          continue_last: true,
          base_dir: repoDir,
          include_changed_files: true,
          include_git_diff: true,
        }),
        mode: undefined,
        wait_seconds: 5,
      });
      assert.equal(reviewJob.status, "done");
      assert.equal(reviewJob.mode_requested, "task");
      assert.equal(reviewJob.mode_verified, "task");
      assert.equal(reviewJob.conversation_url, planJob.conversation_url);
      assert.equal(reviewJob.model_label, "Neon");
      assert.equal(reviewJob.thinking_level_requested, "high");
      assert.ok(reviewJob.files.some((f) => f.path === "src/core.ts"));
      const reviewPrompt = fs.readFileSync(path.join(reviewJob.artifact_dir, "prompt.md"), "utf8");
      assert.ok(reviewPrompt.includes("+export const a = 42;"));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }

    const archJob = await manager.submit({
      ...makeBaseInput({ intent: "architecture", task_reason: "需要深度分析" }),
      mode: undefined,
      wait_seconds: 5,
    });
    assert.equal(archJob.status, "done");
    assert.equal(archJob.mode_requested, "task");
    assert.equal(archJob.mode_verified, "task");
    assert.equal(archJob.task_reason, "需要深度分析");
    const promptMd = fs.readFileSync(path.join(archJob.artifact_dir, "prompt.md"), "utf8");
    assert.ok(promptMd.includes("## Task 原因说明\n需要深度分析"));

    const qaDefault = await manager.submit({
      ...makeBaseInput({ intent: "qa" }),
      mode: undefined,
      wait_seconds: 5,
    });
    assert.equal(qaDefault.mode_requested, "chat");

    const imageOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-job-img-out-"));
    const imgManager = new JobManager(
      config,
      new FakeDriver(config, { behavior: "fast", delayMs: 5 }),
      createLogger(homeDir)
    );
    try {
      const imgJob = await imgManager.submit({
        ...makeBaseInput({
          intent: "image",
          prompt: "Draw a minimal paper plane icon",
          image_output_dir: imageOutDir,
        }),
        mode: undefined,
        wait_seconds: 5,
      });
      assert.equal(imgJob.status, "done");
      assert.equal(imgJob.mode_requested, "chat");
      assert.equal(imgJob.mode_verified, "chat");
      assert.equal(imgJob.model_label, "Nano Banana");
      assert.equal(imgJob.thinking_level_requested, undefined);
      assert.equal(imgJob.saved_images?.length, 1);
      assert.ok(fs.existsSync(imgJob.saved_images![0].path));
    } finally {
      fs.rmSync(imageOutDir, { recursive: true, force: true });
    }
  });
});
