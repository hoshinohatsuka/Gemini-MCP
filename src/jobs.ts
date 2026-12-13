import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prepareUploads } from "./bundle.js";
import { ensureRuntimeDirs } from "./config.js";
import { BrowserDriver } from "./driver.js";
import { buildPromptEnvelope } from "./envelope.js";
import { validateRequestedMode } from "./mode-guard.js";
import {
  AppConfig,
  JobMeta,
  JobResult,
  Logger,
  McpToolError,
  SendInput,
  toJobError,
} from "./types.js";

const JOB_ID_PATTERN = /^[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$/;

interface ActiveTask {
  meta: JobMeta;
  finalPrompt: string;
  attachedPaths: string[];
  conversationUrl?: string;
  reuseCurrent: boolean;
  force: boolean;
  model?: string;
  canceled: boolean;
  responseMarkdown?: string;
  enqueuedAtMs: number;
  startedAtMs?: number;
  donePromise: Promise<JobResult>;
  resolveDone: (res: JobResult) => void;
}

function generateJobId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString("hex");
  return `${datePart}-${timePart}-${rand}`;
}

function writeFileAtomic(targetPath: string, content: string): void {
  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

/**
 * Race a promise against a timeout and always clear the timer once settled.
 */
async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class JobManager {
  private readonly config: AppConfig;
  private readonly driver: BrowserDriver;
  private readonly logger: Logger;
  private readonly runsDir: string;

  private readonly queue: ActiveTask[] = [];
  private activeTask: ActiveTask | null = null;
  private readonly liveTasks = new Map<string, ActiveTask>();
  private readonly recentSubmitTimestamps: number[] = [];
  private lastSubmitMs = 0;

  constructor(config: AppConfig, driver: BrowserDriver, logger: Logger) {
    this.config = config;
    this.driver = driver;
    this.logger = logger;
    const dirs = ensureRuntimeDirs(config.homeDir);
    this.runsDir = dirs.runsDir;
  }

  getQueueState(): { active_job_id: string | null; queued_job_ids: string[] } {
    return {
      active_job_id: this.activeTask?.meta.job_id ?? null,
      queued_job_ids: this.queue.map((t) => t.meta.job_id),
    };
  }

  private persistMeta(meta: JobMeta): void {
    meta.updated_at = new Date().toISOString();
    writeFileAtomic(path.join(meta.artifact_dir, "meta.json"), JSON.stringify(meta, null, 2));
  }

  private persistResponse(artifactDir: string, markdown: string): void {
    writeFileAtomic(path.join(artifactDir, "response.md"), markdown);
  }

  private toJobResult(task: ActiveTask): JobResult {
    const publicStatus = task.meta.status === "running" ? "pending" : task.meta.status;
    return {
      status: publicStatus,
      job_id: task.meta.job_id,
      artifact_dir: task.meta.artifact_dir,
      ...(task.meta.conversation_url ? { conversation_url: task.meta.conversation_url } : {}),
      intent: task.meta.intent,
      mode_requested: task.meta.mode_requested,
      ...(task.meta.mode_verified ? { mode_verified: task.meta.mode_verified } : {}),
      ...(task.meta.model_label ? { model_label: task.meta.model_label } : {}),
      upload_summary: task.meta.upload_summary,
      files: task.meta.files,
      skipped_files: task.meta.skipped_files,
      ...(task.responseMarkdown ? { response_markdown: task.responseMarkdown } : {}),
      warnings: task.meta.warnings,
      timing: task.meta.timing,
      ...(task.meta.error ? { error: task.meta.error } : {}),
    };
  }

  private checkRateLimits(): void {
    const now = Date.now();
    const minIntervalMs = this.config.limits.minIntervalSeconds * 1000;
    if (minIntervalMs > 0 && this.lastSubmitMs > 0) {
      const waitMs = minIntervalMs - (now - this.lastSubmitMs);
      if (waitMs > 0) {
        throw new McpToolError(
          "RATE_LIMITED_LOCAL",
          `Local pacing limit active: wait ${Math.ceil(waitMs / 1000)}s before submitting another job.`,
          { hint: "Adjust limits.minIntervalSeconds in config/default.json if needed." }
        );
      }
    }

    const maxPerHour = this.config.limits.maxJobsPerHour;
    if (maxPerHour > 0) {
      const oneHourAgo = now - 3600_000;
      while (this.recentSubmitTimestamps.length > 0 && this.recentSubmitTimestamps[0] < oneHourAgo) {
        this.recentSubmitTimestamps.shift();
      }
      if (this.recentSubmitTimestamps.length >= maxPerHour) {
        throw new McpToolError(
          "RATE_LIMITED_LOCAL",
          `Local hourly quota reached (${maxPerHour} jobs/hour).`,
          { hint: "Wait before submitting or set limits.maxJobsPerHour=0 to disable." }
        );
      }
    }
  }

  async submit(input: SendInput): Promise<JobResult> {
    const validatedMode = validateRequestedMode({
      intent: input.intent,
      mode: input.mode,
      taskReason: input.task_reason,
      allowTaskMode: this.config.allowTaskMode,
    });

    const inFlightCount = (this.activeTask ? 1 : 0) + this.queue.length;
    if (inFlightCount >= this.config.limits.maxQueueSize) {
      throw new McpToolError(
        "QUEUE_FULL",
        `Job queue is full (${inFlightCount}/${this.config.limits.maxQueueSize}).`,
        { hint: "Wait for an existing job via gemini_result or cancel one with gemini_cancel." }
      );
    }

    this.checkRateLimits();

    const jobId = generateJobId();
    const artifactDir = path.join(this.runsDir, jobId);
    fs.mkdirSync(artifactDir, { recursive: true });

    let prepared;
    try {
      const extraBudgetBytes = input.diff ? Buffer.byteLength(input.diff, "utf8") : 0;
      const includeLineNumbers =
        input.include_line_numbers ?? input.intent === "review";

      prepared = prepareUploads({
        files: input.files,
        directories: input.directories,
        baseDir: input.base_dir,
        strategy: input.upload_strategy,
        includeLineNumbers,
        truncateLargeFiles: input.truncate_large_files,
        artifactDir,
        config: this.config,
        extraBudgetBytes,
      });
    } catch (err) {
      fs.rmSync(artifactDir, { recursive: true, force: true });
      throw err;
    }

    const finalPrompt = buildPromptEnvelope({
      prompt: input.prompt,
      intent: input.intent,
      diff: input.diff,
      language: input.language,
      files: prepared.files,
      strategyUsed: prepared.upload_summary.strategy_used,
      rawPrompt: input.raw_prompt,
    });

    const nowIso = new Date().toISOString();
    const meta: JobMeta = {
      job_id: jobId,
      status: "queued",
      artifact_dir: artifactDir,
      ...(input.conversation_url ? { conversation_url: input.conversation_url } : {}),
      intent: input.intent,
      mode_requested: validatedMode,
      upload_summary: prepared.upload_summary,
      files: prepared.files,
      skipped_files: prepared.skipped_files,
      warnings: [...prepared.warnings],
      include_thinking: input.include_thinking,
      created_at: nowIso,
      updated_at: nowIso,
      timing: { queued_ms: 0, run_ms: 0 },
    };

    writeFileAtomic(path.join(artifactDir, "prompt.md"), finalPrompt);
    writeFileAtomic(
      path.join(artifactDir, "manifest.json"),
      JSON.stringify(
        {
          upload_summary: prepared.upload_summary,
          files: prepared.files,
          skipped_files: prepared.skipped_files,
        },
        null,
        2
      )
    );
    this.persistMeta(meta);

    let resolveDone!: (res: JobResult) => void;
    const donePromise = new Promise<JobResult>((resolve) => {
      resolveDone = resolve;
    });

    const task: ActiveTask = {
      meta,
      finalPrompt,
      attachedPaths: prepared.attached_paths,
      conversationUrl: input.conversation_url,
      reuseCurrent: input.reuse_current,
      force: input.force,
      model: input.model,
      canceled: false,
      enqueuedAtMs: Date.now(),
      donePromise,
      resolveDone,
    };

    this.lastSubmitMs = task.enqueuedAtMs;
    this.recentSubmitTimestamps.push(task.enqueuedAtMs);
    this.liveTasks.set(jobId, task);
    this.queue.push(task);
    this.pumpQueue();

    const waitSec = input.wait_seconds ?? this.config.limits.defaultWaitSeconds;
    if (waitSec <= 0) {
      return this.toJobResult(task);
    }

    const waitResult = await raceWithTimeout(donePromise, waitSec * 1000);

    if (waitResult === "timeout") {
      if (task.startedAtMs) {
        task.meta.timing.run_ms = Date.now() - task.startedAtMs;
      } else {
        task.meta.timing.queued_ms = Date.now() - task.enqueuedAtMs;
      }
      return this.toJobResult(task);
    }

    return waitResult;
  }

  private pumpQueue(): void {
    if (this.activeTask || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    this.activeTask = next;
    void this.runTask(next);
  }

  private async runTask(task: ActiveTask): Promise<void> {
    if (task.canceled) {
      task.meta.status = "canceled";
      task.meta.finished_at = new Date().toISOString();
      this.persistMeta(task.meta);
      const res = this.toJobResult(task);
      task.resolveDone(res);
      this.activeTask = null;
      this.pumpQueue();
      return;
    }

    task.startedAtMs = Date.now();
    task.meta.timing.queued_ms = task.startedAtMs - task.enqueuedAtMs;
    task.meta.status = "running";
    task.meta.started_at = new Date(task.startedAtMs).toISOString();
    this.persistMeta(task.meta);

    try {
      const outcome = await this.driver.executeSend(
        {
          jobId: task.meta.job_id,
          artifactDir: task.meta.artifact_dir,
          finalPrompt: task.finalPrompt,
          mode: task.meta.mode_requested,
          attachedPaths: task.attachedPaths,
          conversationUrl: task.conversationUrl,
          reuseCurrent: task.reuseCurrent,
          force: task.force,
          model: task.model,
          includeThinking: task.meta.include_thinking,
        },
        {
          isCanceled: () => task.canceled,
          onConversationUrl: (url) => {
            if (url && task.meta.conversation_url !== url) {
              task.meta.conversation_url = url;
              this.persistMeta(task.meta);
            }
          },
        }
      );

      task.meta.status = outcome.status;
      task.meta.mode_verified = outcome.modeVerified;
      if (outcome.modelLabel) task.meta.model_label = outcome.modelLabel;
      if (outcome.conversationUrl) task.meta.conversation_url = outcome.conversationUrl;
      if (outcome.warnings.length > 0) task.meta.warnings.push(...outcome.warnings);
      task.meta.timing.run_ms = Date.now() - task.startedAtMs;
      task.meta.finished_at = new Date().toISOString();

      if (outcome.responseMarkdown) {
        task.responseMarkdown = outcome.responseMarkdown;
        this.persistResponse(task.meta.artifact_dir, outcome.responseMarkdown);
      }
      this.persistMeta(task.meta);
    } catch (err) {
      task.meta.status = "failed";
      task.meta.timing.run_ms = Date.now() - task.startedAtMs;
      task.meta.finished_at = new Date().toISOString();
      task.meta.error = toJobError(err);
      this.logger.error("Job failed", {
        job_id: task.meta.job_id,
        code: task.meta.error.code,
        message: task.meta.error.message,
      });
      this.persistMeta(task.meta);
    } finally {
      const finalResult = this.toJobResult(task);
      task.resolveDone(finalResult);
      this.activeTask = null;
      this.pumpQueue();
    }
  }

  async getResult(jobId: string, waitSeconds = 0): Promise<JobResult> {
    if (!JOB_ID_PATTERN.test(jobId)) {
      throw new McpToolError("JOB_NOT_FOUND", `Invalid job_id format: ${jobId}`);
    }

    const live = this.liveTasks.get(jobId);
    if (live) {
      if (
        waitSeconds > 0 &&
        (live.meta.status === "queued" || live.meta.status === "running")
      ) {
        const res = await raceWithTimeout(live.donePromise, waitSeconds * 1000);
        if (res !== "timeout") return res;
      }
      if (live.startedAtMs && live.meta.status === "running") {
        live.meta.timing.run_ms = Date.now() - live.startedAtMs;
      }
      return this.toJobResult(live);
    }

    const artifactDir = path.join(this.runsDir, jobId);
    const metaPath = path.join(artifactDir, "meta.json");
    if (!fs.existsSync(metaPath)) {
      throw new McpToolError("JOB_NOT_FOUND", `No job found with id "${jobId}".`);
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as JobMeta;
    const responsePath = path.join(artifactDir, "response.md");
    let responseMarkdown = fs.existsSync(responsePath)
      ? fs.readFileSync(responsePath, "utf8")
      : undefined;

    // Cross-restart recovery for jobs left running when a prior server exited.
    if (
      (meta.status === "running" || meta.status === "pending") &&
      meta.conversation_url
    ) {
      const recovered = await this.driver.readConversation(
        meta.conversation_url,
        meta.include_thinking
      );
      if (recovered.done && recovered.markdown) {
        responseMarkdown = recovered.markdown;
        this.persistResponse(artifactDir, recovered.markdown);
        meta.status = "done";
        meta.finished_at = new Date().toISOString();
        meta.warnings.push("Recovered completed response from conversation_url after server restart.");
        this.persistMeta(meta);
      } else if (recovered.error) {
        meta.status = "failed";
        meta.error = recovered.error;
        meta.finished_at = new Date().toISOString();
        this.persistMeta(meta);
      }
    }

    return {
      status: meta.status === "running" ? "pending" : meta.status,
      job_id: meta.job_id,
      artifact_dir: meta.artifact_dir,
      ...(meta.conversation_url ? { conversation_url: meta.conversation_url } : {}),
      intent: meta.intent,
      mode_requested: meta.mode_requested,
      ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
      ...(meta.model_label ? { model_label: meta.model_label } : {}),
      upload_summary: meta.upload_summary,
      files: meta.files,
      skipped_files: meta.skipped_files,
      ...(responseMarkdown ? { response_markdown: responseMarkdown } : {}),
      warnings: meta.warnings,
      timing: meta.timing,
      ...(meta.error ? { error: meta.error } : {}),
    };
  }

  async cancel(jobId: string): Promise<JobResult> {
    if (!JOB_ID_PATTERN.test(jobId)) {
      throw new McpToolError("JOB_NOT_FOUND", `Invalid job_id format: ${jobId}`);
    }

    const live = this.liveTasks.get(jobId);
    if (!live) {
      return this.getResult(jobId, 0);
    }

    live.canceled = true;
    const queueIdx = this.queue.indexOf(live);
    if (queueIdx >= 0) {
      this.queue.splice(queueIdx, 1);
      live.meta.status = "canceled";
      live.meta.finished_at = new Date().toISOString();
      live.meta.warnings.push("Canceled while queued.");
      this.persistMeta(live.meta);
      const res = this.toJobResult(live);
      live.resolveDone(res);
      return res;
    }

    if (this.activeTask === live) {
      const awaited = await raceWithTimeout(live.donePromise, 5000);
      if (awaited !== "timeout") {
        return awaited;
      }
    }

    return this.toJobResult(live);
  }
}
