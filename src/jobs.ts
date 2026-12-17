import fs from "node:fs";
import path from "node:path";
import { ensureRuntimeDirs } from "./config.js";
import { raceWithTimeout } from "./fs-utils.js";
import { BrowserDriver, ExecuteSendHooks } from "./driver.js";
import { prepareSendSubmission, PreparedSubmission } from "./git-context.js";
import {
  assembleJobResult,
  buildStatusSentinel,
  generateJobId,
  getLatestJobId,
  hasCancelRequest,
  isAttentionErrorCode,
  JOB_ID_PATTERN,
  persistJobInitArtifacts,
  persistMetaSnapshot,
  persistProgressSnapshot,
  persistResponseMarkdown,
  persistStatusSentinel,
  pruneOldRuns,
  readJobFromDisk,
  readProgressFromDisk,
  resolveContinueConversationUrl,
  resolveNeedsUserAction,
  resolveTerminalPhase,
} from "./job-store.js";
import { validateRequestedMode } from "./mode-guard.js";
import { JobProgressTracker } from "./observation.js";
import {
  AppConfig,
  JobMeta,
  JobResult,
  JobStatus,
  Logger,
  McpToolError,
  SendInput,
  ThinkingLevel,
  toJobError,
} from "./types.js";

interface ActiveTask {
  meta: JobMeta;
  finalPrompt: string;
  attachedPaths: string[];
  conversationUrl?: string;
  reuseCurrent: boolean;
  force: boolean;
  model?: string;
  modelExplicit: boolean;
  thinkingLevel?: ThinkingLevel;
  thinkingLevelExplicit: boolean;
  imageOutputDir?: string;
  canceled: boolean;
  settled: boolean;
  responseMarkdown?: string;
  enqueuedAtMs: number;
  startedAtMs?: number;
  progress: JobProgressTracker;
  lastProgressPersistMs: number;
  persistChain: Promise<void>;
  donePromise: Promise<JobResult>;
  resolveDone: (res: JobResult) => void;
}

function needsProgress(publicStatus: JobStatus, options?: { observeOnly?: boolean }): boolean {
  return Boolean(options?.observeOnly) || publicStatus === "queued" || publicStatus === "pending" || publicStatus === "incomplete";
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

  private collectActiveJobIds(): Set<string> {
    const activeIds = new Set<string>();
    for (const [id, live] of this.liveTasks) {
      if (live.meta.status === "queued" || live.meta.status === "running") activeIds.add(id);
    }
    return activeIds;
  }

  private enqueuePersist(task: ActiveTask, op: () => Promise<void>): void {
    task.persistChain = task.persistChain.then(op).catch((err) => {
      this.logger.warn("Background job persist failed", {
        job_id: task.meta.job_id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private persistProgressThrottled(task: ActiveTask, immediate: boolean): void {
    const now = Date.now();
    if (!immediate && now - task.lastProgressPersistMs < 1500) {
      return;
    }
    task.lastProgressPersistMs = now;
    const snap = task.progress.snapshot(now);
    this.enqueuePersist(task, () => persistProgressSnapshot(task.meta.artifact_dir, snap));
  }

  private async persistTerminalCommit(task: ActiveTask): Promise<void> {
    await task.persistChain;
    const artifactDir = task.meta.artifact_dir;
    if (task.responseMarkdown) task.progress.updateLatestText(task.responseMarkdown, task.meta.status !== "done");
    if (task.meta.error?.message) task.progress.warn(task.meta.error.message);
    task.progress.setPhase(resolveTerminalPhase(task.meta), task.meta.error?.code);
    await persistProgressSnapshot(artifactDir, task.progress.snapshot());
    if (task.responseMarkdown) await persistResponseMarkdown(artifactDir, task.responseMarkdown);
    const sentinel = buildStatusSentinel(task.meta);
    if (sentinel) await persistStatusSentinel(artifactDir, sentinel);
    await persistMetaSnapshot(task.meta);

    const maxRetained = this.config.limits.maxRetainedRuns ?? 50;
    const evicted = await pruneOldRuns(this.runsDir, maxRetained, this.collectActiveJobIds()).catch((err) => {
      this.logger.warn("Failed to prune old runs", { error: err instanceof Error ? err.message : String(err) });
      return [] as string[];
    });
    for (const id of evicted) this.liveTasks.delete(id);
  }

  private toJobResult(task: ActiveTask, options?: { observeOnly?: boolean }): JobResult {
    const publicStatus: JobStatus =
      task.meta.status === "running" ? "pending" : task.meta.status;
    return assembleJobResult({
      meta: task.meta,
      publicStatus,
      responseMarkdown: task.responseMarkdown,
      maxInlineResponseBytes: this.config.limits.maxInlineResponseBytes ?? 262144,
      progress: needsProgress(publicStatus, options) ? task.progress.snapshot() : undefined,
      observeOnly: options?.observeOnly,
    });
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
    if (maxPerHour <= 0) return;
    const oneHourAgo = now - 3600_000;
    while (this.recentSubmitTimestamps.length > 0 && this.recentSubmitTimestamps[0] < oneHourAgo) {
      this.recentSubmitTimestamps.shift();
    }
    if (this.recentSubmitTimestamps.length >= maxPerHour) {
      throw new McpToolError("RATE_LIMITED_LOCAL", `Local hourly quota reached (${maxPerHour} jobs/hour).`, {
        hint: "Wait before submitting or set limits.maxJobsPerHour=0 to disable.",
      });
    }
  }

  private async resolveTargetConversationUrl(
    input: SendInput
  ): Promise<{ conversationUrl?: string; continuedFromJobId?: string }> {
    const modeCount =
      Number(Boolean(input.conversation_url)) +
      Number(Boolean(input.continue_job_id)) +
      Number(Boolean(input.continue_last));
    if (modeCount > 1) {
      throw new McpToolError(
        "INVALID_INPUT",
        "Specify at most one of conversation_url, continue_job_id, or continue_last.",
        { hint: "Pass only one continuation target per gemini_send call." }
      );
    }
    if (input.conversation_url) return { conversationUrl: input.conversation_url };
    if (input.continue_job_id) {
      const live = this.liveTasks.get(input.continue_job_id);
      if (live) {
        if (!live.meta.conversation_url) {
          throw new McpToolError(
            "INVALID_INPUT",
            `Job "${input.continue_job_id}" does not have a conversation_url yet.`
          );
        }
        return { conversationUrl: live.meta.conversation_url, continuedFromJobId: live.meta.job_id };
      }
      const disk = await resolveContinueConversationUrl(this.runsDir, { jobId: input.continue_job_id }, this.logger);
      return { conversationUrl: disk.conversation_url, continuedFromJobId: disk.job_id };
    }
    if (!input.continue_last) return {};
    const liveWithUrl = Array.from(this.liveTasks.values())
      .reverse()
      .find((t) => Boolean(t.meta.conversation_url));
    if (liveWithUrl?.meta.conversation_url) {
      return { conversationUrl: liveWithUrl.meta.conversation_url, continuedFromJobId: liveWithUrl.meta.job_id };
    }
    const disk = await resolveContinueConversationUrl(this.runsDir, { latest: true }, this.logger);
    return { conversationUrl: disk.conversation_url, continuedFromJobId: disk.job_id };
  }

  private async resolveResultJobId(jobId?: string): Promise<string> {
    if (jobId) return jobId;
    if (this.activeTask) return this.activeTask.meta.job_id;
    const liveIds = Array.from(this.liveTasks.keys());
    if (liveIds.length > 0) return liveIds[liveIds.length - 1];
    const latestDisk = await getLatestJobId(this.runsDir, this.logger);
    if (latestDisk) return latestDisk;
    throw new McpToolError(
      "JOB_NOT_FOUND",
      "No recent job found. Pass an explicit job_id or run gemini_send first."
    );
  }

  private async createAndQueueTask(params: {
    input: SendInput;
    validatedMode: JobMeta["mode_requested"];
    resolvedTarget: { conversationUrl?: string; continuedFromJobId?: string };
  }): Promise<ActiveTask> {
    const { input, validatedMode, resolvedTarget } = params;
    const jobId = generateJobId();
    const artifactDir = path.join(this.runsDir, jobId);
    fs.mkdirSync(artifactDir, { recursive: true });

    let submission: PreparedSubmission;
    try {
      submission = await prepareSendSubmission({
        input,
        artifactDir,
        config: this.config,
      });
    } catch (err) {
      fs.rmSync(artifactDir, { recursive: true, force: true });
      throw err;
    }
    const {
      prepared,
      finalPrompt,
      taskReason,
      effectiveModel,
      modelExplicit,
      effectiveThinkingLevel,
      thinkingLevelExplicit,
    } = submission;

    const enqueuedAtMs = Date.now();
    const nowIso = new Date(enqueuedAtMs).toISOString();
    const initialWarnings = resolvedTarget.continuedFromJobId
      ? [
          ...prepared.warnings,
          `Continuing conversation thread from job ${resolvedTarget.continuedFromJobId}`,
        ]
      : [...prepared.warnings];
    const meta: JobMeta = {
      job_id: jobId,
      status: "queued",
      artifact_dir: artifactDir,
      ...(resolvedTarget.conversationUrl ? { conversation_url: resolvedTarget.conversationUrl } : {}),
      intent: input.intent,
      mode_requested: validatedMode,
      ...(taskReason ? { task_reason: taskReason } : {}),
      ...(effectiveThinkingLevel && effectiveThinkingLevel !== "default"
        ? { thinking_level_requested: effectiveThinkingLevel }
        : {}),
      upload_summary: prepared.upload_summary,
      files: prepared.files,
      skipped_files: prepared.skipped_files,
      warnings: initialWarnings,
      include_thinking: input.include_thinking,
      created_at: nowIso,
      updated_at: nowIso,
      timing: { queued_ms: 0, run_ms: 0 },
    };

    const progress = new JobProgressTracker(jobId, "queued", enqueuedAtMs);
    for (const warning of initialWarnings) progress.warn(warning);

    await persistJobInitArtifacts({
      artifactDir,
      finalPrompt,
      uploadSummary: prepared.upload_summary,
      files: prepared.files,
      skippedFiles: prepared.skipped_files,
      initialProgress: progress.snapshot(enqueuedAtMs),
      meta,
    });

    let resolveDone!: (res: JobResult) => void;
    const donePromise = new Promise<JobResult>((resolve) => {
      resolveDone = resolve;
    });

    const task: ActiveTask = {
      meta,
      finalPrompt,
      attachedPaths: prepared.attached_paths,
      conversationUrl: resolvedTarget.conversationUrl,
      reuseCurrent: input.reuse_current,
      force: input.force,
      model: effectiveModel,
      modelExplicit,
      thinkingLevel: effectiveThinkingLevel,
      thinkingLevelExplicit,
      imageOutputDir: input.image_output_dir?.trim() || undefined,
      canceled: false,
      settled: false,
      enqueuedAtMs,
      progress,
      lastProgressPersistMs: enqueuedAtMs,
      persistChain: Promise.resolve(),
      donePromise,
      resolveDone,
    };

    this.lastSubmitMs = enqueuedAtMs;
    this.recentSubmitTimestamps.push(enqueuedAtMs);
    this.liveTasks.set(jobId, task);
    this.queue.push(task);
    this.pumpQueue();
    return task;
  }

  async submit(input: SendInput): Promise<JobResult> {
    const validatedMode = validateRequestedMode({
      intent: input.intent,
      mode: input.mode,
      taskReason: input.task_reason,
      allowTaskMode: this.config.allowTaskMode,
    });
    const resolvedTarget = await this.resolveTargetConversationUrl(input);

    const inFlightCount = (this.activeTask ? 1 : 0) + this.queue.length;
    if (inFlightCount >= this.config.limits.maxQueueSize) {
      throw new McpToolError(
        "QUEUE_FULL",
        `Job queue is full (${inFlightCount}/${this.config.limits.maxQueueSize}).`,
        { hint: "Wait for an existing job via gemini_result or cancel one with gemini_cancel." }
      );
    }
    this.checkRateLimits();

    const task = await this.createAndQueueTask({ input, validatedMode, resolvedTarget });
    const waitSec = input.wait_seconds ?? this.config.limits.defaultWaitSeconds;
    if (waitSec <= 0) {
      return this.toJobResult(task);
    }

    const waitResult = await raceWithTimeout(task.donePromise, waitSec * 1000);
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

  private buildDriverHooks(task: ActiveTask): ExecuteSendHooks {
    return {
      isCanceled: () => task.canceled || hasCancelRequest(task.meta.artifact_dir),
      onConversationUrl: (url) => {
        if (url && task.meta.conversation_url !== url) {
          task.meta.conversation_url = url;
          const snap = structuredClone(task.meta);
          this.enqueuePersist(task, () => persistMetaSnapshot(snap));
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
    };
  }

  private async runTask(task: ActiveTask): Promise<void> {
    if (task.canceled || hasCancelRequest(task.meta.artifact_dir)) {
      task.canceled = true;
      task.meta.status = "canceled";
      task.meta.finished_at = new Date().toISOString();
      await this.persistTerminalCommit(task);
      task.settled = true;
      task.resolveDone(this.toJobResult(task));
      this.activeTask = null;
      this.pumpQueue();
      return;
    }

    task.startedAtMs = Date.now();
    task.meta.timing.queued_ms = task.startedAtMs - task.enqueuedAtMs;
    task.meta.status = "running";
    task.meta.started_at = new Date(task.startedAtMs).toISOString();
    task.progress.setPhase("connecting");
    const runningSnap = structuredClone(task.meta);
    this.enqueuePersist(task, () => persistMetaSnapshot(runningSnap));
    this.persistProgressThrottled(task, true);

    try {
      const outcome = await this.driver.executeSend(
        {
          jobId: task.meta.job_id,
          artifactDir: task.meta.artifact_dir,
          intent: task.meta.intent,
          finalPrompt: task.finalPrompt,
          mode: task.meta.mode_requested,
          attachedPaths: task.attachedPaths,
          conversationUrl: task.conversationUrl,
          reuseCurrent: task.reuseCurrent,
          force: task.force,
          model: task.model,
          modelExplicit: task.modelExplicit,
          thinkingLevel: task.thinkingLevel,
          thinkingLevelExplicit: task.thinkingLevelExplicit,
          imageOutputDir: task.imageOutputDir,
          includeThinking: task.meta.include_thinking,
        },
        this.buildDriverHooks(task)
      );

      task.meta.status = outcome.status;
      task.meta.mode_verified = outcome.modeVerified;
      task.meta.model_label = outcome.modelLabel ?? task.meta.model_label;
      task.meta.thinking_level_verified = outcome.thinkingLevelVerified ?? task.meta.thinking_level_verified;
      if (outcome.savedImages?.length) task.meta.saved_images = outcome.savedImages;
      task.meta.conversation_url = outcome.conversationUrl ?? task.meta.conversation_url;
      if (outcome.warnings.length > 0) task.meta.warnings.push(...outcome.warnings);
      task.meta.timing.run_ms = Date.now() - task.startedAtMs;
      task.meta.finished_at = new Date().toISOString();
      if (outcome.responseMarkdown) task.responseMarkdown = outcome.responseMarkdown;
      await this.persistTerminalCommit(task);
    } catch (err) {
      const jobErr = toJobError(err);
      task.meta.status = isAttentionErrorCode(jobErr.code) ? "attention" : "failed";
      task.meta.timing.run_ms = Date.now() - task.startedAtMs;
      task.meta.finished_at = new Date().toISOString();
      task.meta.error = jobErr;
      this.logger.error(task.meta.status === "attention" ? "Job requires manual user attention" : "Job failed", {
        job_id: task.meta.job_id,
        code: jobErr.code,
        message: jobErr.message,
      });
      await this.persistTerminalCommit(task);
    } finally {
      task.settled = true;
      task.resolveDone(this.toJobResult(task));
      this.activeTask = null;
      this.pumpQueue();
    }
  }

  private async recoverDiskJobIfNeeded(
    artifactDir: string,
    meta: JobMeta,
    hasTerminalSentinel: boolean,
    initialResponse?: string
  ): Promise<string | undefined> {
    if (
      hasTerminalSentinel ||
      (meta.status !== "running" && meta.status !== "pending") ||
      !meta.conversation_url
    ) {
      return initialResponse;
    }

    const recovered = await this.driver.readConversation(
      meta.conversation_url,
      meta.include_thinking
    );
    if (recovered.done && recovered.markdown) {
      meta.status = "done";
      meta.finished_at = new Date().toISOString();
      meta.warnings.push("Recovered completed response from conversation_url after server restart.");
      await persistResponseMarkdown(artifactDir, recovered.markdown);
      const sentinel = buildStatusSentinel(meta);
      if (sentinel) await persistStatusSentinel(artifactDir, sentinel);
      await persistMetaSnapshot(meta);
      return recovered.markdown;
    }
    if (recovered.error) {
      meta.status = isAttentionErrorCode(recovered.error.code) ? "attention" : "failed";
      meta.error = recovered.error;
      meta.finished_at = new Date().toISOString();
      const sentinel = buildStatusSentinel(meta);
      if (sentinel) await persistStatusSentinel(artifactDir, sentinel);
      await persistMetaSnapshot(meta);
    }
    return initialResponse;
  }

  private async getLiveResult(
    live: ActiveTask,
    effectiveWaitSeconds: number,
    options?: { observeOnly?: boolean }
  ): Promise<JobResult> {
    if (effectiveWaitSeconds > 0 && !live.settled) {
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

  private async getDiskResult(
    jobId: string,
    options?: { observeOnly?: boolean }
  ): Promise<JobResult> {
    const { artifactDir, meta, hasTerminalSentinel, responseMarkdown: diskMd } =
      await readJobFromDisk(this.runsDir, jobId, this.logger);
    const responseMarkdown = options?.observeOnly
      ? diskMd
      : await this.recoverDiskJobIfNeeded(artifactDir, meta, hasTerminalSentinel, diskMd);

    const publicStatus: JobStatus = meta.status === "running" ? "pending" : meta.status;
    const needsUserAction = resolveNeedsUserAction(meta.error);
    const progress = needsProgress(publicStatus, options)
      ? await readProgressFromDisk(artifactDir, meta, needsUserAction, responseMarkdown)
      : undefined;

    return assembleJobResult({
      meta,
      publicStatus,
      responseMarkdown,
      maxInlineResponseBytes: this.config.limits.maxInlineResponseBytes ?? 262144,
      progress,
      observeOnly: options?.observeOnly,
    });
  }

  async getResult(
    jobId?: string,
    waitSeconds = 0,
    options?: { observeOnly?: boolean }
  ): Promise<JobResult> {
    const targetJobId = await this.resolveResultJobId(jobId);
    if (!JOB_ID_PATTERN.test(targetJobId)) {
      throw new McpToolError("JOB_NOT_FOUND", `Invalid job_id format: ${targetJobId}`);
    }
    const effectiveWaitSeconds = options?.observeOnly ? 0 : waitSeconds;
    const live = this.liveTasks.get(targetJobId);
    if (live) {
      return this.getLiveResult(live, effectiveWaitSeconds, options);
    }
    return this.getDiskResult(targetJobId, options);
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
      live.settled = true;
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
