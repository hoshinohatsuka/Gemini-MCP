import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prepareUploads } from "./bundle.js";
import { ensureRuntimeDirs } from "./config.js";
import { BrowserDriver } from "./driver.js";
import { buildPromptEnvelope } from "./envelope.js";
import {
  getErrorCode,
  readTextRetryAsync,
  rmRetryAsync,
  writeFileAtomicAsync,
} from "./fs-utils.js";
import { validateRequestedMode } from "./mode-guard.js";
import {
  boundSnapshot,
  buildRecoveryHint,
  JobProgressTracker,
} from "./observation.js";
import {
  AppConfig,
  JobMeta,
  JobProgressSnapshot,
  JobResult,
  JobStatus,
  JobStatusSentinel,
  Logger,
  McpToolError,
  SendInput,
  toJobError,
} from "./types.js";

const JOB_ID_PATTERN = /^[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$/;
const TERMINAL_JOB_STATUSES = new Set(["done", "attention", "failed", "canceled", "incomplete"]);

function isAttentionErrorCode(code: string | undefined): boolean {
  return code === "LOGIN_REQUIRED" || code === "HUMAN_VERIFICATION_REQUIRED";
}

function sliceUtf8CodePointSafe(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function applyInlineResponseCap(
  markdown: string | undefined,
  artifactDir: string,
  maxInlineBytes: number
): {
  response_markdown?: string;
  response_file?: string;
  response_truncated?: boolean;
} {
  if (!markdown) return {};
  const responseFile = path.join(artifactDir, "response.md");
  const totalBytes = Buffer.byteLength(markdown, "utf8");
  if (maxInlineBytes <= 0 || totalBytes <= maxInlineBytes) {
    return {
      response_markdown: markdown,
      response_file: responseFile,
    };
  }
  const footer = `\n\n---\n[Truncated inline response at ${maxInlineBytes} bytes (total ${totalBytes} bytes). Full reply saved at: ${responseFile}]`;
  const footerBytes = Buffer.byteLength(footer, "utf8");
  const bodyBudget = Math.max(0, maxInlineBytes - footerBytes);
  const bodySlice = sliceUtf8CodePointSafe(markdown, bodyBudget);
  return {
    response_markdown: `${bodySlice}${footer}`,
    response_file: responseFile,
    response_truncated: true,
  };
}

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
  progress: JobProgressTracker;
  lastProgressPersistMs: number;
  persistChain: Promise<void>;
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

  private async persistMetaAsync(meta: JobMeta): Promise<void> {
    const snapshot = structuredClone(meta);
    snapshot.updated_at = new Date().toISOString();
    meta.updated_at = snapshot.updated_at;
    await writeFileAtomicAsync(
      path.join(snapshot.artifact_dir, "meta.json"),
      JSON.stringify(snapshot, null, 2)
    );
  }

  private async persistResponseAsync(artifactDir: string, markdown: string): Promise<void> {
    await writeFileAtomicAsync(path.join(artifactDir, "response.md"), markdown);
  }

  private async persistStatusSentinelAsync(
    artifactDir: string,
    sentinel: JobStatusSentinel
  ): Promise<void> {
    await writeFileAtomicAsync(
      path.join(artifactDir, "status.json"),
      JSON.stringify(sentinel, null, 2)
    );
  }

  private async persistProgressAsync(
    artifactDir: string,
    snapshot: JobProgressSnapshot
  ): Promise<void> {
    await writeFileAtomicAsync(
      path.join(artifactDir, "progress.json"),
      JSON.stringify(snapshot, null, 2)
    );
  }

  private persistProgressThrottled(task: ActiveTask, immediate: boolean): void {
    const now = Date.now();
    if (!immediate && now - task.lastProgressPersistMs < 1500) {
      return;
    }
    task.lastProgressPersistMs = now;
    const snap = task.progress.snapshot(now);
    this.enqueuePersist(task, () => this.persistProgressAsync(task.meta.artifact_dir, snap));
  }

  private enqueuePersist(task: ActiveTask, op: () => Promise<void>): void {
    task.persistChain = task.persistChain
      .then(op)
      .catch((err) => {
        this.logger.warn("Background job persist failed", {
          job_id: task.meta.job_id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async persistTerminalCommit(task: ActiveTask): Promise<void> {
    await task.persistChain;
    const artifactDir = task.meta.artifact_dir;
    const terminalPhase =
      task.meta.status === "failed" &&
      (task.meta.error?.code === "LOGIN_REQUIRED" ||
        task.meta.error?.code === "HUMAN_VERIFICATION_REQUIRED")
        ? "attention"
        : task.meta.status === "running" || task.meta.status === "pending"
          ? "extracting"
          : task.meta.status;
    if (task.responseMarkdown) {
      task.progress.updateLatestText(
        task.responseMarkdown,
        task.meta.status !== "done"
      );
    }
    if (task.meta.error?.message) {
      task.progress.warn(task.meta.error.message);
    }
    task.progress.setPhase(
      terminalPhase,
      task.meta.error?.code
    );
    await this.persistProgressAsync(artifactDir, task.progress.snapshot());
    if (task.responseMarkdown) {
      await this.persistResponseAsync(artifactDir, task.responseMarkdown);
    }
    const status = task.meta.status;
    if (
      status === "done" ||
      status === "attention" ||
      status === "failed" ||
      status === "canceled" ||
      status === "incomplete"
    ) {
      const sentinel: JobStatusSentinel = {
        status,
        finished_at: task.meta.finished_at ?? new Date().toISOString(),
        ...(task.meta.conversation_url
          ? { conversation_url: task.meta.conversation_url }
          : {}),
        ...(task.meta.mode_verified ? { mode_verified: task.meta.mode_verified } : {}),
        ...(task.meta.model_label ? { model_label: task.meta.model_label } : {}),
        warnings: [...task.meta.warnings],
        ...(task.meta.error ? { error: task.meta.error } : {}),
      };
      await this.persistStatusSentinelAsync(artifactDir, sentinel);
    }
    await this.persistMetaAsync(task.meta);
    await this.pruneOldRunsAsync().catch((err) => {
      this.logger.warn("Failed to prune old runs", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private async pruneOldRunsAsync(): Promise<void> {
    const maxRetained = this.config.limits.maxRetainedRuns ?? 50;
    if (maxRetained <= 0) return;

    const entries = await fs.promises
      .readdir(this.runsDir, { withFileTypes: true })
      .catch(() => [] as fs.Dirent[]);

    const activeIds = new Set<string>();
    if (
      this.activeTask &&
      (this.activeTask.meta.status === "queued" || this.activeTask.meta.status === "running")
    ) {
      activeIds.add(this.activeTask.meta.job_id);
    }
    for (const queued of this.queue) {
      activeIds.add(queued.meta.job_id);
    }
    for (const [id, live] of this.liveTasks) {
      if (live.meta.status === "queued" || live.meta.status === "running") {
        activeIds.add(id);
      }
    }

    const terminalRuns: Array<{ jobId: string; dirPath: string; completedMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
      const jobId = entry.name;
      if (activeIds.has(jobId)) continue;

      const dirPath = path.join(this.runsDir, jobId);
      const statusPath = path.join(dirPath, "status.json");
      const metaPath = path.join(dirPath, "meta.json");

      let terminalStatus: string | undefined;
      let timestampStr: string | undefined;

      try {
        const sentinel = JSON.parse(await readTextRetryAsync(statusPath)) as Partial<JobStatusSentinel>;
        terminalStatus = sentinel.status;
        timestampStr = sentinel.finished_at;
      } catch {
        // Fall back to meta.json if sentinel is missing or unreadable.
      }

      if (!terminalStatus) {
        try {
          const meta = JSON.parse(await readTextRetryAsync(metaPath)) as Partial<JobMeta>;
          terminalStatus = meta.status;
          timestampStr = meta.finished_at ?? meta.updated_at ?? meta.created_at;
        } catch {
          continue;
        }
      }

      if (!terminalStatus || !TERMINAL_JOB_STATUSES.has(terminalStatus)) {
        continue;
      }

      let completedMs = timestampStr ? Date.parse(timestampStr) : Number.NaN;
      if (!Number.isFinite(completedMs)) {
        const stat = await fs.promises.stat(dirPath).catch(() => null);
        completedMs = stat?.mtimeMs ?? 0;
      }
      terminalRuns.push({ jobId, dirPath, completedMs });
    }

    if (terminalRuns.length <= maxRetained) return;

    terminalRuns.sort(
      (a, b) => a.completedMs - b.completedMs || a.jobId.localeCompare(b.jobId)
    );
    const evictable = terminalRuns.slice(0, terminalRuns.length - maxRetained);
    for (const old of evictable) {
      await rmRetryAsync(old.dirPath);
      this.liveTasks.delete(old.jobId);
    }
  }

  private toJobResult(
    task: ActiveTask,
    options?: { observeOnly?: boolean }
  ): JobResult {
    const publicStatus: JobStatus =
      task.meta.status === "running" ? "pending" : task.meta.status;
    const needsUserAction =
      task.meta.error?.code === "LOGIN_REQUIRED"
        ? ("login_required" as const)
        : task.meta.error?.code === "HUMAN_VERIFICATION_REQUIRED"
          ? ("human_verification_required" as const)
          : undefined;
    const recovery = buildRecoveryHint({
      status: publicStatus,
      error: task.meta.error,
      conversationUrl: task.meta.conversation_url,
    });
    const includeProgress =
      Boolean(options?.observeOnly) ||
      publicStatus === "queued" ||
      publicStatus === "pending" ||
      publicStatus === "incomplete";

    const inlineResponse = options?.observeOnly
      ? {}
      : applyInlineResponseCap(
          task.responseMarkdown,
          task.meta.artifact_dir,
          this.config.limits.maxInlineResponseBytes ?? 262144
        );

    return {
      status: publicStatus,
      job_id: task.meta.job_id,
      artifact_dir: task.meta.artifact_dir,
      ...(task.meta.conversation_url ? { conversation_url: task.meta.conversation_url } : {}),
      intent: task.meta.intent,
      mode_requested: task.meta.mode_requested,
      ...(task.meta.mode_verified ? { mode_verified: task.meta.mode_verified } : {}),
      ...(task.meta.model_label ? { model_label: task.meta.model_label } : {}),
      ...(needsUserAction ? { needs_user_action: needsUserAction } : {}),
      upload_summary: task.meta.upload_summary,
      files: task.meta.files,
      skipped_files: task.meta.skipped_files,
      ...inlineResponse,
      ...(includeProgress ? { progress: task.progress.snapshot() } : {}),
      ...(recovery ? { recovery } : {}),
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

    const enqueuedAtMs = Date.now();
    const progress = new JobProgressTracker(jobId, "queued", enqueuedAtMs);
    for (const warning of prepared.warnings) {
      progress.warn(warning);
    }

    await writeFileAtomicAsync(path.join(artifactDir, "prompt.md"), finalPrompt);
    await writeFileAtomicAsync(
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
    await this.persistProgressAsync(artifactDir, progress.snapshot(enqueuedAtMs));
    await this.persistMetaAsync(meta);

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
      enqueuedAtMs,
      progress,
      lastProgressPersistMs: enqueuedAtMs,
      persistChain: Promise.resolve(),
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
      await this.persistTerminalCommit(task);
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
    task.progress.setPhase("connecting");
    const initialRunningSnap = structuredClone(task.meta);
    this.enqueuePersist(task, () => this.persistMetaAsync(initialRunningSnap));
    this.persistProgressThrottled(task, true);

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
              const urlSnap = structuredClone(task.meta);
              this.enqueuePersist(task, () => this.persistMetaAsync(urlSnap));
            }
          },
          onProgress: (event) => {
            if (event.kind === "phase") {
              task.progress.setPhase(event.phase, event.detail);
              this.persistProgressThrottled(task, true);
            } else if (event.kind === "text") {
              task.progress.updateLatestText(event.markdown, event.incomplete ?? true);
              this.persistProgressThrottled(task, false);
            } else if (event.kind === "warning") {
              task.progress.warn(event.message);
              this.persistProgressThrottled(task, false);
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
      }
      await this.persistTerminalCommit(task);
    } catch (err) {
      const jobErr = toJobError(err);
      task.meta.status = isAttentionErrorCode(jobErr.code) ? "attention" : "failed";
      task.meta.timing.run_ms = Date.now() - task.startedAtMs;
      task.meta.finished_at = new Date().toISOString();
      task.meta.error = jobErr;
      this.logger.error(
        task.meta.status === "attention" ? "Job requires manual user attention" : "Job failed",
        {
          job_id: task.meta.job_id,
          code: task.meta.error.code,
          message: task.meta.error.message,
        }
      );
      await this.persistTerminalCommit(task);
    } finally {
      const finalResult = this.toJobResult(task);
      task.resolveDone(finalResult);
      this.activeTask = null;
      this.pumpQueue();
    }
  }

  async getResult(
    jobId: string,
    waitSeconds = 0,
    options?: { observeOnly?: boolean }
  ): Promise<JobResult> {
    if (!JOB_ID_PATTERN.test(jobId)) {
      throw new McpToolError("JOB_NOT_FOUND", `Invalid job_id format: ${jobId}`);
    }

    const effectiveWaitSeconds = options?.observeOnly ? 0 : waitSeconds;
    const live = this.liveTasks.get(jobId);
    if (live) {
      if (
        effectiveWaitSeconds > 0 &&
        (live.meta.status === "queued" || live.meta.status === "running")
      ) {
        const res = await raceWithTimeout(live.donePromise, effectiveWaitSeconds * 1000);
        if (res !== "timeout") {
          return options?.observeOnly ? this.toJobResult(live, options) : res;
        }
      }
      if (live.startedAtMs && live.meta.status === "running") {
        live.meta.timing.run_ms = Date.now() - live.startedAtMs;
      }
      return this.toJobResult(live, options);
    }

    const artifactDir = path.join(this.runsDir, jobId);
    const metaPath = path.join(artifactDir, "meta.json");
    if (!fs.existsSync(metaPath)) {
      throw new McpToolError("JOB_NOT_FOUND", `No job found with id "${jobId}".`);
    }

    const meta = JSON.parse(await readTextRetryAsync(metaPath)) as JobMeta;
    const statusPath = path.join(artifactDir, "status.json");
    let hasTerminalSentinel = false;
    if (fs.existsSync(statusPath)) {
      try {
        const sentinel = JSON.parse(
          await readTextRetryAsync(statusPath)
        ) as JobStatusSentinel;
        hasTerminalSentinel = true;
        if (
          meta.status === "running" ||
          meta.status === "queued" ||
          meta.status === "pending"
        ) {
          meta.status = sentinel.status;
          meta.finished_at = meta.finished_at ?? sentinel.finished_at;
          if (sentinel.conversation_url && !meta.conversation_url) {
            meta.conversation_url = sentinel.conversation_url;
          }
          if (sentinel.mode_verified && !meta.mode_verified) {
            meta.mode_verified = sentinel.mode_verified;
          }
          if (sentinel.model_label && !meta.model_label) {
            meta.model_label = sentinel.model_label;
          }
          if (sentinel.error && !meta.error) {
            meta.error = sentinel.error;
          }
          if (sentinel.warnings?.length) {
            for (const warning of sentinel.warnings) {
              if (!meta.warnings.includes(warning)) {
                meta.warnings.push(warning);
              }
            }
          }
          await this.persistMetaAsync(meta);
        }
      } catch (err) {
        this.logger.warn("Failed to parse status.json sentinel", {
          job_id: jobId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const responsePath = path.join(artifactDir, "response.md");
    let responseMarkdown = fs.existsSync(responsePath)
      ? await readTextRetryAsync(responsePath)
      : undefined;

    // Cross-restart recovery for jobs left running when a prior server exited.
    if (
      !options?.observeOnly &&
      !hasTerminalSentinel &&
      (meta.status === "running" || meta.status === "pending") &&
      meta.conversation_url
    ) {
      const recovered = await this.driver.readConversation(
        meta.conversation_url,
        meta.include_thinking
      );
      if (recovered.done && recovered.markdown) {
        responseMarkdown = recovered.markdown;
        meta.status = "done";
        meta.finished_at = new Date().toISOString();
        meta.warnings.push("Recovered completed response from conversation_url after server restart.");
        await this.persistResponseAsync(artifactDir, recovered.markdown);
        await this.persistStatusSentinelAsync(artifactDir, {
          status: "done",
          finished_at: meta.finished_at,
          conversation_url: meta.conversation_url,
          ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
          ...(meta.model_label ? { model_label: meta.model_label } : {}),
          warnings: [...meta.warnings],
        });
        await this.persistMetaAsync(meta);
      } else if (recovered.error) {
        const nextStatus = isAttentionErrorCode(recovered.error.code) ? "attention" : "failed";
        meta.status = nextStatus;
        meta.error = recovered.error;
        meta.finished_at = new Date().toISOString();
        await this.persistStatusSentinelAsync(artifactDir, {
          status: nextStatus,
          finished_at: meta.finished_at,
          conversation_url: meta.conversation_url,
          warnings: [...meta.warnings],
          error: meta.error,
        });
        await this.persistMetaAsync(meta);
      }
    }

    const publicStatus: JobStatus = meta.status === "running" ? "pending" : meta.status;
    const needsUserAction =
      meta.error?.code === "LOGIN_REQUIRED"
        ? ("login_required" as const)
        : meta.error?.code === "HUMAN_VERIFICATION_REQUIRED"
          ? ("human_verification_required" as const)
          : undefined;
    const recovery = buildRecoveryHint({
      status: publicStatus,
      error: meta.error,
      conversationUrl: meta.conversation_url,
    });
    const includeProgress =
      Boolean(options?.observeOnly) ||
      publicStatus === "queued" ||
      publicStatus === "pending" ||
      publicStatus === "incomplete";

    let progress: JobProgressSnapshot | undefined;
    if (includeProgress) {
      const progressPath = path.join(artifactDir, "progress.json");
      if (fs.existsSync(progressPath)) {
        try {
          const rawSnap = JSON.parse(
            await readTextRetryAsync(progressPath)
          ) as JobProgressSnapshot;
          progress = boundSnapshot(rawSnap);
        } catch {
          // Fall through to synthesized minimal snapshot.
        }
      }
      if (!progress) {
        const startedMs = Date.parse(meta.started_at ?? meta.created_at);
        const fallbackTracker = new JobProgressTracker(
          meta.job_id,
          needsUserAction
            ? "attention"
            : meta.status === "running"
              ? "streaming"
              : meta.status === "pending"
                ? "streaming"
                : meta.status,
          Number.isFinite(startedMs) ? startedMs : Date.now()
        );
        if (responseMarkdown) {
          fallbackTracker.updateLatestText(
            responseMarkdown,
            publicStatus !== "done"
          );
        }
        progress = fallbackTracker.snapshot();
      }
    }

    const inlineResponse = options?.observeOnly
      ? {}
      : applyInlineResponseCap(
          responseMarkdown,
          artifactDir,
          this.config.limits.maxInlineResponseBytes ?? 262144
        );

    return {
      status: publicStatus,
      job_id: meta.job_id,
      artifact_dir: meta.artifact_dir,
      ...(meta.conversation_url ? { conversation_url: meta.conversation_url } : {}),
      intent: meta.intent,
      mode_requested: meta.mode_requested,
      ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
      ...(meta.model_label ? { model_label: meta.model_label } : {}),
      ...(needsUserAction ? { needs_user_action: needsUserAction } : {}),
      upload_summary: meta.upload_summary,
      files: meta.files,
      skipped_files: meta.skipped_files,
      ...inlineResponse,
      ...(progress ? { progress } : {}),
      ...(recovery ? { recovery } : {}),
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
      await this.persistTerminalCommit(live);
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
