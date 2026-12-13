import {
  JOB_ID_PATTERN,
  listRecentJobs,
  readJobFromDisk,
  readProgressFromDisk,
  resolveNeedsUserAction,
} from "../job-store.js";
import { buildRecoveryHint, excerpt } from "../observation.js";
import {
  JobError,
  JobPhase,
  JobRecoveryHint,
  JobStatus,
  JobSummary,
  Logger,
  McpToolError,
} from "../types.js";

export const MAX_PREVIEW_BYTES = 16 * 1024;

export interface BoardJobItem extends JobSummary {
  phase: JobPhase;
  elapsed_ms: number;
  latest_text_excerpt?: string;
  needs_user_action?: "login_required" | "human_verification_required";
}

export interface BoardSnapshot {
  ok: true;
  generated_at: string;
  counts: {
    total: number;
    active: number;
    attention: number;
    done: number;
    failed: number;
    canceled: number;
    incomplete: number;
  };
  jobs: BoardJobItem[];
}

export interface BoardJobDetail {
  ok: true;
  job_id: string;
  status: JobStatus;
  phase: JobPhase;
  intent: string;
  mode_requested: string;
  mode_verified?: string;
  model_label?: string;
  artifact_dir: string;
  conversation_url?: string;
  needs_user_action?: "login_required" | "human_verification_required";
  response_preview?: string;
  response_preview_truncated: boolean;
  response_bytes: number;
  warnings: string[];
  error?: JobError;
  recovery?: JobRecoveryHint;
  created_at: string;
  updated_at: string;
  finished_at?: string;
  progress: Awaited<ReturnType<typeof readProgressFromDisk>>;
}

function summarizeStatusCounts(jobs: BoardJobItem[]): BoardSnapshot["counts"] {
  const counts: BoardSnapshot["counts"] = {
    total: jobs.length,
    active: 0,
    attention: 0,
    done: 0,
    failed: 0,
    canceled: 0,
    incomplete: 0,
  };
  for (const job of jobs) {
    if (job.status === "queued" || job.status === "pending" || job.status === "running") {
      counts.active += 1;
    } else if (job.status === "attention") {
      counts.attention += 1;
    } else if (job.status === "done") {
      counts.done += 1;
    } else if (job.status === "failed") {
      counts.failed += 1;
    } else if (job.status === "canceled") {
      counts.canceled += 1;
    } else if (job.status === "incomplete") {
      counts.incomplete += 1;
    }
  }
  return counts;
}

export async function readBoardSnapshot(
  runsDir: string,
  limit = 25,
  logger?: Logger
): Promise<BoardSnapshot> {
  const summaries = await listRecentJobs(runsDir, limit, logger);
  const items: BoardJobItem[] = [];

  for (const summary of summaries) {
    try {
      const { artifactDir, meta, responseMarkdown } = await readJobFromDisk(
        runsDir,
        summary.job_id,
        logger
      );
      const needsUserAction = resolveNeedsUserAction(meta.error);
      const progress = await readProgressFromDisk(
        artifactDir,
        meta,
        needsUserAction,
        responseMarkdown
      );
      const latestText = progress.latest_text?.text;
      const latestExcerpt = latestText ? excerpt(latestText, 240).text : undefined;
      items.push({
        ...summary,
        phase: progress.phase,
        elapsed_ms: progress.elapsed_ms,
        ...(latestExcerpt ? { latest_text_excerpt: latestExcerpt } : {}),
        ...(needsUserAction ? { needs_user_action: needsUserAction } : {}),
      });
    } catch {
      items.push({
        ...summary,
        phase: summary.status === "running" || summary.status === "pending" ? "streaming" : summary.status,
        elapsed_ms: 0,
      });
    }
  }

  return {
    ok: true,
    generated_at: new Date().toISOString(),
    counts: summarizeStatusCounts(items),
    jobs: items,
  };
}

export async function readBoardJobDetail(
  runsDir: string,
  jobId: string,
  logger?: Logger
): Promise<BoardJobDetail> {
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new McpToolError("INVALID_INPUT", `Invalid job id format: ${jobId}`);
  }
  const { artifactDir, meta, responseMarkdown } = await readJobFromDisk(runsDir, jobId, logger);
  const publicStatus: JobStatus = meta.status === "running" ? "pending" : meta.status;
  const needsUserAction = resolveNeedsUserAction(meta.error);
  const progress = await readProgressFromDisk(artifactDir, meta, needsUserAction, responseMarkdown);
  const recovery = buildRecoveryHint({
    status: publicStatus,
    error: meta.error,
    conversationUrl: meta.conversation_url,
  });

  const fullText = responseMarkdown ?? "";
  const fullBytes = Buffer.byteLength(fullText, "utf8");
  const capped = fullText ? excerpt(fullText, MAX_PREVIEW_BYTES) : undefined;

  return {
    ok: true,
    job_id: meta.job_id,
    status: publicStatus,
    phase: progress.phase,
    intent: meta.intent,
    mode_requested: meta.mode_requested,
    ...(meta.mode_verified ? { mode_verified: meta.mode_verified } : {}),
    ...(meta.model_label ? { model_label: meta.model_label } : {}),
    artifact_dir: artifactDir,
    ...(meta.conversation_url ? { conversation_url: meta.conversation_url } : {}),
    ...(needsUserAction ? { needs_user_action: needsUserAction } : {}),
    ...(capped ? { response_preview: capped.text } : {}),
    response_preview_truncated: capped?.truncated ?? false,
    response_bytes: fullBytes,
    warnings: meta.warnings,
    ...(meta.error ? { error: meta.error } : {}),
    ...(recovery ? { recovery } : {}),
    created_at: meta.created_at,
    updated_at: meta.updated_at,
    ...(meta.finished_at ? { finished_at: meta.finished_at } : {}),
    progress,
  };
}
