// Durable job artifact persistence, two-phase .status.json sentinel, retention pruning,
// and cross-process cancel signaling.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getErrorCode,
  readTextRetryAsync,
  rmRetryAsync,
  writeFileAtomicAsync,
} from "./fs-utils.js";
import {
  boundSnapshot,
  buildRecoveryHint,
  JobProgressTracker,
} from "./observation.js";
import {
  FileManifestEntry,
  JobError,
  JobMeta,
  JobPhase,
  JobProgressSnapshot,
  JobResult,
  JobStatus,
  JobStatusSentinel,
  JobSummary,
  Logger,
  McpToolError,
  SkippedFileEntry,
  UploadSummary,
} from "./types.js";

export const JOB_ID_PATTERN = /^[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$/;
export const TERMINAL_JOB_STATUSES = new Set<JobStatus>([
  "done",
  "attention",
  "failed",
  "canceled",
  "incomplete",
]);
export const CANCEL_REQUEST_FILE = "cancel.request";

export function isAttentionErrorCode(code: string | undefined): boolean {
  return code === "LOGIN_REQUIRED" || code === "HUMAN_VERIFICATION_REQUIRED";
}

export function generateJobId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString("hex");
  return `${datePart}-${timePart}-${rand}`;
}

export function sliceUtf8CodePointSafe(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

export function applyInlineResponseCap(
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

export async function persistMetaSnapshot(meta: JobMeta): Promise<void> {
  const snapshot = structuredClone(meta);
  snapshot.updated_at = new Date().toISOString();
  meta.updated_at = snapshot.updated_at;
  await writeFileAtomicAsync(
    path.join(snapshot.artifact_dir, "meta.json"),
    JSON.stringify(snapshot, null, 2)
  );
}

export async function persistResponseMarkdown(
  artifactDir: string,
  markdown: string
): Promise<void> {
  await writeFileAtomicAsync(path.join(artifactDir, "response.md"), markdown);
}

export async function persistStatusSentinel(
  artifactDir: string,
  sentinel: JobStatusSentinel
): Promise<void> {
  await writeFileAtomicAsync(
    path.join(artifactDir, "status.json"),
    JSON.stringify(sentinel, null, 2)
  );
}

export async function persistProgressSnapshot(
  artifactDir: string,
  snapshot: JobProgressSnapshot
): Promise<void> {
  await writeFileAtomicAsync(
    path.join(artifactDir, "progress.json"),
    JSON.stringify(snapshot, null, 2)
  );
}

export async function persistJobInitArtifacts(params: {
  artifactDir: string;
  finalPrompt: string;
  uploadSummary: UploadSummary;
  files: FileManifestEntry[];
  skippedFiles: SkippedFileEntry[];
  initialProgress: JobProgressSnapshot;
  meta: JobMeta;
}): Promise<void> {
  const {
    artifactDir,
    finalPrompt,
    uploadSummary,
    files,
    skippedFiles,
    initialProgress,
    meta,
  } = params;
  await writeFileAtomicAsync(path.join(artifactDir, "prompt.md"), finalPrompt);
  await writeFileAtomicAsync(
    path.join(artifactDir, "manifest.json"),
    JSON.stringify(
      {
        upload_summary: uploadSummary,
        files,
        skipped_files: skippedFiles,
      },
      null,
      2
    )
  );
  await persistProgressSnapshot(artifactDir, initialProgress);
  await persistMetaSnapshot(meta);
}

export function buildStatusSentinel(meta: JobMeta): JobStatusSentinel | null {
  const status = meta.status;
  if (
    status !== "done" &&
    status !== "attention" &&
    status !== "failed" &&
    status !== "canceled" &&
    status !== "incomplete"
  ) {
    return null;
  }
  return {
    status,
    finished_at: meta.finished_at ?? new Date().toISOString(),
    ...(meta.conversation_url ? { conversation_url: meta.conversation_url } : {}),
    ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
    ...(meta.model_label ? { model_label: meta.model_label } : {}),
    ...(meta.thinking_level_requested
      ? { thinking_level_requested: meta.thinking_level_requested }
      : {}),
    ...(meta.thinking_level_verified
      ? { thinking_level_verified: meta.thinking_level_verified }
      : {}),
    ...(meta.saved_images?.length ? { saved_images: meta.saved_images } : {}),
    warnings: [...meta.warnings],
    ...(meta.error ? { error: meta.error } : {}),
  };
}

function mergeSentinelIntoMeta(meta: JobMeta, sentinel: JobStatusSentinel): boolean {
  if (meta.status !== "running" && meta.status !== "queued" && meta.status !== "pending") {
    return false;
  }
  meta.status = sentinel.status;
  meta.finished_at ??= sentinel.finished_at;
  meta.conversation_url ??= sentinel.conversation_url;
  meta.mode_verified ??= sentinel.mode_verified;
  meta.model_label ??= sentinel.model_label;
  meta.thinking_level_requested ??= sentinel.thinking_level_requested;
  meta.thinking_level_verified ??= sentinel.thinking_level_verified;
  meta.saved_images ??= sentinel.saved_images;
  meta.error ??= sentinel.error;
  for (const warning of sentinel.warnings ?? []) {
    if (!meta.warnings.includes(warning)) meta.warnings.push(warning);
  }
  return true;
}

export async function readJobFromDisk(
  runsDir: string,
  jobId: string,
  logger?: Logger
): Promise<{
  artifactDir: string;
  meta: JobMeta;
  hasTerminalSentinel: boolean;
  responseMarkdown?: string;
}> {
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new McpToolError("JOB_NOT_FOUND", `Invalid job_id format: ${jobId}`);
  }
  const artifactDir = path.join(runsDir, jobId);
  const metaPath = path.join(artifactDir, "meta.json");

  let metaText: string;
  try {
    metaText = await readTextRetryAsync(metaPath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      throw new McpToolError("JOB_NOT_FOUND", `No job found with id "${jobId}".`);
    }
    throw err;
  }
  const meta = JSON.parse(metaText) as JobMeta;

  let hasTerminalSentinel = false;
  try {
    const sentinel = JSON.parse(
      await readTextRetryAsync(path.join(artifactDir, "status.json"))
    ) as JobStatusSentinel;
    hasTerminalSentinel = true;
    if (mergeSentinelIntoMeta(meta, sentinel)) {
      await persistMetaSnapshot(meta);
    }
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      logger?.warn("Failed to parse status.json sentinel", {
        job_id: jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let responseMarkdown: string | undefined;
  try {
    responseMarkdown = await readTextRetryAsync(path.join(artifactDir, "response.md"));
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") throw err;
  }

  return { artifactDir, meta, hasTerminalSentinel, responseMarkdown };
}

export async function readProgressFromDisk(
  artifactDir: string,
  meta: JobMeta,
  needsUserAction?: "login_required" | "human_verification_required",
  responseMarkdown?: string
): Promise<JobProgressSnapshot> {
  try {
    const rawSnap = JSON.parse(
      await readTextRetryAsync(path.join(artifactDir, "progress.json"))
    ) as JobProgressSnapshot;
    return boundSnapshot(rawSnap);
  } catch {
    const startedMs = Date.parse(meta.started_at ?? meta.created_at);
    const phase = needsUserAction
      ? "attention"
      : meta.status === "running" || meta.status === "pending"
        ? "streaming"
        : meta.status;
    const fallback = new JobProgressTracker(
      meta.job_id,
      phase,
      Number.isFinite(startedMs) ? startedMs : Date.now()
    );
    if (responseMarkdown) {
      fallback.updateLatestText(responseMarkdown, meta.status !== "done");
    }
    return fallback.snapshot();
  }
}

async function readTerminalRunEntry(
  runsDir: string,
  jobId: string
): Promise<{ jobId: string; dirPath: string; completedMs: number } | null> {
  const dirPath = path.join(runsDir, jobId);
  let terminalStatus: string | undefined;
  let timestampStr: string | undefined;

  try {
    const sentinel = JSON.parse(
      await readTextRetryAsync(path.join(dirPath, "status.json"))
    ) as Partial<JobStatusSentinel>;
    terminalStatus = sentinel.status;
    timestampStr = sentinel.finished_at;
  } catch {
    // Fall back to meta.json if sentinel is absent or unreadable.
  }

  if (!terminalStatus) {
    try {
      const meta = JSON.parse(
        await readTextRetryAsync(path.join(dirPath, "meta.json"))
      ) as Partial<JobMeta>;
      terminalStatus = meta.status;
      timestampStr = meta.finished_at ?? meta.updated_at ?? meta.created_at;
    } catch {
      return null;
    }
  }

  if (!terminalStatus || !TERMINAL_JOB_STATUSES.has(terminalStatus as JobStatus)) {
    return null;
  }

  let completedMs = timestampStr ? Date.parse(timestampStr) : Number.NaN;
  if (!Number.isFinite(completedMs)) {
    const stat = await fs.promises.stat(dirPath).catch(() => null);
    completedMs = stat?.mtimeMs ?? 0;
  }
  return { jobId, dirPath, completedMs };
}

export async function pruneOldRuns(
  runsDir: string,
  maxRetained: number,
  activeIds: Set<string>
): Promise<string[]> {
  if (maxRetained <= 0) return [];
  const entries = await fs.promises
    .readdir(runsDir, { withFileTypes: true })
    .catch(() => [] as fs.Dirent[]);

  const terminalRuns: Array<{ jobId: string; dirPath: string; completedMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_PATTERN.test(entry.name)) continue;
    if (activeIds.has(entry.name)) continue;
    const item = await readTerminalRunEntry(runsDir, entry.name);
    if (item) terminalRuns.push(item);
  }

  if (terminalRuns.length <= maxRetained) return [];

  terminalRuns.sort(
    (a, b) => a.completedMs - b.completedMs || a.jobId.localeCompare(b.jobId)
  );
  const evictable = terminalRuns.slice(0, terminalRuns.length - maxRetained);
  const evicted: string[] = [];
  for (const old of evictable) {
    await rmRetryAsync(old.dirPath);
    evicted.push(old.jobId);
  }
  return evicted;
}

export function hasCancelRequest(artifactDir: string): boolean {
  return fs.existsSync(path.join(artifactDir, CANCEL_REQUEST_FILE));
}

export async function writeCancelRequest(
  runsDir: string,
  jobId: string
): Promise<{ job_id: string; status: JobStatus; artifact_dir: string }> {
  const { artifactDir, meta } = await readJobFromDisk(runsDir, jobId);
  await writeFileAtomicAsync(
    path.join(artifactDir, CANCEL_REQUEST_FILE),
    JSON.stringify({ requested_at: new Date().toISOString() })
  );
  return {
    job_id: meta.job_id,
    status: meta.status,
    artifact_dir: artifactDir,
  };
}

export async function deleteCompletedRun(
  runsDir: string,
  jobId: string,
  activeIds?: Set<string>
): Promise<{ deleted: true; job_id: string } | { conflict: true; status: JobStatus }> {
  const { artifactDir, meta } = await readJobFromDisk(runsDir, jobId);
  const isActive =
    Boolean(activeIds?.has(jobId)) ||
    meta.status === "queued" ||
    meta.status === "running" ||
    meta.status === "pending";
  if (isActive) {
    return { conflict: true, status: meta.status };
  }
  await rmRetryAsync(artifactDir);
  return { deleted: true, job_id: jobId };
}

export function resolveNeedsUserAction(
  error?: JobError
): "login_required" | "human_verification_required" | undefined {
  if (error?.code === "LOGIN_REQUIRED") return "login_required";
  if (error?.code === "HUMAN_VERIFICATION_REQUIRED") return "human_verification_required";
  return undefined;
}

export function resolveTerminalPhase(meta: JobMeta): JobPhase {
  if (
    meta.status === "attention" ||
    (meta.status === "failed" && isAttentionErrorCode(meta.error?.code))
  ) {
    return "attention";
  }
  if (meta.status === "running" || meta.status === "pending") {
    return "extracting";
  }
  return meta.status;
}

export function assembleJobResult(params: {
  meta: JobMeta;
  publicStatus: JobStatus;
  responseMarkdown: string | undefined;
  maxInlineResponseBytes: number;
  progress?: JobProgressSnapshot;
  observeOnly?: boolean;
}): JobResult {
  const { meta, publicStatus, responseMarkdown, maxInlineResponseBytes, progress, observeOnly } =
    params;
  const needsUserAction = resolveNeedsUserAction(meta.error);
  const recovery = buildRecoveryHint({
    status: publicStatus,
    error: meta.error,
    conversationUrl: meta.conversation_url,
  });
  const inlineResponse = observeOnly
    ? {}
    : applyInlineResponseCap(responseMarkdown, meta.artifact_dir, maxInlineResponseBytes);

  return {
    status: publicStatus,
    job_id: meta.job_id,
    artifact_dir: meta.artifact_dir,
    ...(meta.conversation_url ? { conversation_url: meta.conversation_url } : {}),
    intent: meta.intent,
    mode_requested: meta.mode_requested,
    ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
    ...(meta.task_reason ? { task_reason: meta.task_reason } : {}),
    ...(meta.model_label ? { model_label: meta.model_label } : {}),
    ...(meta.thinking_level_requested
      ? { thinking_level_requested: meta.thinking_level_requested }
      : {}),
    ...(meta.thinking_level_verified
      ? { thinking_level_verified: meta.thinking_level_verified }
      : {}),
    ...(needsUserAction ? { needs_user_action: needsUserAction } : {}),
    upload_summary: meta.upload_summary,
    files: meta.files,
    skipped_files: meta.skipped_files,
    ...(meta.saved_images?.length ? { saved_images: meta.saved_images } : {}),
    ...inlineResponse,
    ...(progress ? { progress } : {}),
    ...(recovery ? { recovery } : {}),
    warnings: meta.warnings,
    timing: meta.timing,
    ...(meta.error ? { error: meta.error } : {}),
  };
}

export function toJobSummary(meta: JobMeta): JobSummary {
  const status: JobStatus = meta.status === "running" ? "pending" : meta.status;
  return {
    job_id: meta.job_id,
    status,
    intent: meta.intent,
    mode_requested: meta.mode_requested,
    ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
    ...(meta.conversation_url ? { conversation_url: meta.conversation_url } : {}),
    created_at: meta.created_at,
    updated_at: meta.updated_at,
    ...(meta.finished_at ? { finished_at: meta.finished_at } : {}),
    ...(meta.error?.code ? { error_code: meta.error.code } : {}),
  };
}

export async function listRecentJobs(
  runsDir: string,
  limit = 10,
  logger?: Logger
): Promise<JobSummary[]> {
  const clampedLimit = Math.max(0, Math.min(limit, 50));
  if (clampedLimit === 0) return [];

  const entries = await fs.promises
    .readdir(runsDir, { withFileTypes: true })
    .catch(() => [] as fs.Dirent[]);

  const jobIds = entries
    .filter((entry) => entry.isDirectory() && JOB_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a));

  const scanCap = Math.max(clampedLimit * 4, 25);
  const cutoffSecond = jobIds[scanCap - 1]?.slice(0, 15);
  const summaries: JobSummary[] = [];
  for (let i = 0; i < jobIds.length; i++) {
    const jobId = jobIds[i];
    if (i >= scanCap && jobId.slice(0, 15) !== cutoffSecond) break;
    try {
      const { meta } = await readJobFromDisk(runsDir, jobId, logger);
      summaries.push(toJobSummary(meta));
    } catch (err) {
      logger?.warn("Skipping unreadable run directory", {
        job_id: jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  summaries.sort((a, b) => {
    const aMs = Date.parse(a.created_at);
    const bMs = Date.parse(b.created_at);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && bMs !== aMs) return bMs - aMs;
    return b.updated_at.localeCompare(a.updated_at) || b.job_id.localeCompare(a.job_id);
  });
  return summaries.slice(0, clampedLimit);
}

export async function getLatestJobId(
  runsDir: string,
  logger?: Logger
): Promise<string | null> {
  const recent = await listRecentJobs(runsDir, 1, logger);
  return recent[0]?.job_id ?? null;
}

export async function resolveContinueConversationUrl(
  runsDir: string,
  opts: { jobId?: string; latest?: boolean },
  logger?: Logger
): Promise<{ job_id: string; conversation_url: string }> {
  if (opts.jobId) {
    if (!JOB_ID_PATTERN.test(opts.jobId)) {
      throw new McpToolError("JOB_NOT_FOUND", `Invalid continue_job_id format: ${opts.jobId}`);
    }
    const { meta } = await readJobFromDisk(runsDir, opts.jobId, logger);
    if (!meta.conversation_url) {
      throw new McpToolError(
        "INVALID_INPUT",
        `Job "${opts.jobId}" does not have a conversation_url to continue.`,
        { hint: "Pass an explicit conversation_url or choose a job that opened a Gemini thread." }
      );
    }
    return { job_id: meta.job_id, conversation_url: meta.conversation_url };
  }

  const recent = await listRecentJobs(runsDir, 20, logger);
  const withUrl = recent.find((item) => Boolean(item.conversation_url));
  if (!withUrl || !withUrl.conversation_url) {
    throw new McpToolError(
      "INVALID_INPUT",
      "No recent job with a recorded conversation_url was found for continue_last.",
      { hint: "Start a conversation first or pass an explicit conversation_url." }
    );
  }
  return { job_id: withUrl.job_id, conversation_url: withUrl.conversation_url };
}
