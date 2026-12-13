// Bounded <= 8 KiB progressive observation & recovery hints adapted from keli-wen/cospan@2b8b89c
// (src/runtime/observation.mjs & src/runtime/jobs/diagnostics.mjs, MIT, Copyright (c) 2026 Keli Wen),
// with lazy excerpt computation on snapshot read to avoid hot-loop overhead.

import {
  JobActivityItem,
  JobError,
  JobLatestText,
  JobPhase,
  JobProgressSnapshot,
  JobRecoveryHint,
  JobStatus,
} from "./types.js";

export const SNAPSHOT_MAX_BYTES = 8192;
export const MAX_RECENT_ACTIVITIES = 5;
export const MAX_LATEST_TEXT_BYTES = 1700;
export const MAX_PROGRESS_WARNINGS = 5;

const TERMINAL_PHASES = new Set<JobPhase>([
  "done",
  "attention",
  "failed",
  "canceled",
  "incomplete",
]);

export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Truncate text to a JSON-encoded byte budget without splitting UTF-16 surrogate pairs.
 */
export function excerpt(
  value: unknown,
  maxBytes: number,
  tail = false
): { text: string; truncated: boolean } {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (jsonByteLength(text) <= maxBytes) {
    return { text, truncated: false };
  }

  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const part = tail ? chars.slice(-mid).join("") : chars.slice(0, mid).join("");
    if (jsonByteLength(part) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const slice = lo > 0 ? (tail ? chars.slice(-lo) : chars.slice(0, lo)) : [];
  return { text: slice.join(""), truncated: true };
}

function phaseToActivityStatus(phase: JobPhase): JobActivityItem["status"] {
  if (phase === "failed" || phase === "attention") return "error";
  if (phase === "done" || phase === "canceled" || phase === "incomplete") return "done";
  return "running";
}

export function boundSnapshot(
  snapshot: JobProgressSnapshot,
  maxBytes = SNAPSHOT_MAX_BYTES
): JobProgressSnapshot {
  const out = structuredClone(snapshot);

  // Stage 1: drop oldest activity items while over budget.
  while (jsonByteLength(out) > maxBytes && out.recent_activities.length > 0) {
    out.recent_activities.shift();
    out.truncated = true;
  }

  // Stage 2: drop latest_text preview if still over budget.
  if (jsonByteLength(out) > maxBytes && out.latest_text !== null) {
    out.latest_text = null;
    out.truncated = true;
  }

  // Stage 3: shrink individual warnings first, then drop oldest if still over budget.
  if (jsonByteLength(out) > maxBytes && out.warnings.length > 0) {
    out.warnings = out.warnings.map((w) => excerpt(w, 256).text);
    out.truncated = true;
  }
  while (jsonByteLength(out) > maxBytes && out.warnings.length > 0) {
    out.warnings.shift();
    out.truncated = true;
  }
  if (jsonByteLength(out) > maxBytes) {
    out.job_id = excerpt(out.job_id, 256).text;
    out.truncated = true;
  }

  // Stage 4: guaranteed minimal bounded fallback.
  if (jsonByteLength(out) > maxBytes) {
    return {
      job_id: excerpt(out.job_id, Math.max(16, Math.min(256, maxBytes - 160))).text,
      phase: out.phase,
      elapsed_ms: out.elapsed_ms,
      last_event_at: out.last_event_at,
      recent_activities: [],
      latest_text: null,
      warnings: [],
      truncated: true,
    };
  }

  return out;
}

export class JobProgressTracker {
  private readonly jobId: string;
  private readonly startedAtMs: number;
  private phase: JobPhase;
  private lastEventAt: string | null = null;
  private readonly recentActivities: JobActivityItem[] = [];
  private readonly warnings: string[] = [];
  private rawLatestText: string | null = null;
  private latestTextUpdatedAt: string | null = null;
  private latestTextIncomplete = true;

  constructor(
    jobId: string,
    initialPhase: JobPhase = "queued",
    startedAtMs = Date.now()
  ) {
    this.jobId = jobId;
    this.startedAtMs = startedAtMs;
    this.phase = initialPhase;
    this.setPhase(initialPhase);
  }

  setPhase(phase: JobPhase, detail?: string): void {
    const now = new Date().toISOString();
    this.phase = phase;
    this.lastEventAt = now;

    const boundedStep = excerpt(phase, 100).text;
    const boundedDetail = detail !== undefined ? excerpt(detail, 240).text : undefined;
    const targetStatus = phaseToActivityStatus(phase);

    const last = this.recentActivities.at(-1);
    if (last && last.step === boundedStep && last.status === "running" && targetStatus === "running") {
      last.updated_at = now;
      if (boundedDetail !== undefined) {
        last.detail = boundedDetail;
      }
      return;
    }

    if (last && last.status === "running") {
      last.status = "done";
      last.updated_at = now;
    }

    const item: JobActivityItem = {
      step: boundedStep,
      status: targetStatus,
      started_at: now,
      updated_at: now,
      ...(boundedDetail ? { detail: boundedDetail } : {}),
    };
    this.recentActivities.push(item);
    while (this.recentActivities.length > MAX_RECENT_ACTIVITIES) {
      this.recentActivities.shift();
    }
  }

  updateLatestText(markdown: string, incomplete = true): void {
    const now = new Date().toISOString();
    this.rawLatestText = markdown;
    this.latestTextUpdatedAt = now;
    this.latestTextIncomplete = incomplete;
    this.lastEventAt = now;
    if (!TERMINAL_PHASES.has(this.phase) && this.phase !== "extracting") {
      this.setPhase("streaming");
    }
  }

  warn(message: string): void {
    const trimmed = excerpt(message.trim(), 256).text;
    if (!trimmed) return;
    if (!this.warnings.includes(trimmed) && this.warnings.length < MAX_PROGRESS_WARNINGS) {
      this.warnings.push(trimmed);
    }
  }

  snapshot(nowMs = Date.now()): JobProgressSnapshot {
    const latestText: JobLatestText | null =
      this.rawLatestText !== null && this.rawLatestText.length > 0
        ? (() => {
            const bounded = excerpt(this.rawLatestText, MAX_LATEST_TEXT_BYTES, true);
            return {
              text: bounded.text,
              truncated: bounded.truncated,
              updated_at: this.latestTextUpdatedAt ?? new Date(nowMs).toISOString(),
              incomplete: this.latestTextIncomplete,
              total_chars: this.rawLatestText.length,
            };
          })()
        : null;

    return boundSnapshot({
      job_id: this.jobId,
      phase: this.phase,
      elapsed_ms: Math.max(0, nowMs - this.startedAtMs),
      last_event_at: this.lastEventAt,
      recent_activities: this.recentActivities.map((item) => ({ ...item })),
      latest_text: latestText,
      warnings: [...this.warnings],
    });
  }
}

const STATIC_ERROR_HINTS: Record<string, JobRecoveryHint> = {
  LOGIN_REQUIRED: {
    action_required: "user_login",
    requires_user_action: true,
    next_tool: "gemini_status",
    note: "Ask the user to sign in manually in the visible Chrome window, then call gemini_status or gemini_result(job_id).",
  },
  HUMAN_VERIFICATION_REQUIRED: {
    action_required: "user_human_verification",
    requires_user_action: true,
    next_tool: "gemini_status",
    note: "Ask the user to complete human verification / CAPTCHA manually in the visible Chrome window (never bypass it), then call gemini_status.",
  },
  CDP_UNREACHABLE: {
    action_required: "open_browser",
    requires_user_action: false,
    next_tool: "gemini_open",
    note: "Call gemini_open(start_if_needed=true) or verify Chrome CDP connectivity before retrying.",
  },
  CHROME_NOT_FOUND: {
    action_required: "open_browser",
    requires_user_action: false,
    next_tool: "gemini_open",
    note: "Call gemini_open(start_if_needed=true) or verify Chrome CDP connectivity before retrying.",
  },
  RATE_LIMITED_LOCAL: {
    action_required: "wait_and_retry",
    requires_user_action: false,
    suggested_wait_seconds: 15,
    next_tool: "gemini_send",
    note: "Rate limit active; wait at least 15s before retrying gemini_send.",
  },
  RATE_LIMITED_REMOTE: {
    action_required: "wait_and_retry",
    requires_user_action: false,
    suggested_wait_seconds: 15,
    next_tool: "gemini_send",
    note: "Rate limit active; wait at least 15s before retrying gemini_send.",
  },
  QUEUE_FULL: {
    action_required: "wait_and_retry",
    requires_user_action: false,
    suggested_wait_seconds: 15,
    next_tool: "gemini_result",
    note: "Queue is full; wait for in-flight jobs via gemini_result or cancel one with gemini_cancel.",
  },
  MODE_VERIFICATION_FAILED: {
    action_required: "inspect_ui",
    requires_user_action: false,
    next_tool: "gemini_inspect_ui",
    note: "Call gemini_inspect_ui and inspect failure artifacts to diagnose Gemini Web UI state before retrying.",
  },
  SEND_FAILED: {
    action_required: "inspect_ui",
    requires_user_action: false,
    next_tool: "gemini_inspect_ui",
    note: "Call gemini_inspect_ui and inspect failure artifacts to diagnose Gemini Web UI state before retrying.",
  },
  UPLOAD_FAILED: {
    action_required: "inspect_ui",
    requires_user_action: false,
    next_tool: "gemini_inspect_ui",
    note: "Call gemini_inspect_ui and inspect failure artifacts to diagnose Gemini Web UI state before retrying.",
  },
  EXTRACTION_FAILED: {
    action_required: "inspect_ui",
    requires_user_action: false,
    next_tool: "gemini_inspect_ui",
    note: "Call gemini_inspect_ui and inspect failure artifacts to diagnose Gemini Web UI state before retrying.",
  },
  MODEL_SWITCH_FAILED: {
    action_required: "inspect_ui",
    requires_user_action: false,
    next_tool: "gemini_inspect_ui",
    note: "Call gemini_inspect_ui and inspect failure artifacts to diagnose Gemini Web UI state before retrying.",
  },
};

export function buildRecoveryHint(params: {
  status: JobStatus;
  error?: JobError;
  conversationUrl?: string;
}): JobRecoveryHint | undefined {
  const { status, error, conversationUrl } = params;

  if (error) {
    if (error.code === "GENERATION_ERROR") {
      return {
        action_required: "inspect_partial_or_retry",
        requires_user_action: false,
        next_tool: conversationUrl ? "gemini_result" : "gemini_send",
        note: conversationUrl
          ? "Gemini Web reported a generation error; inspect failure artifacts or check conversation_url before retrying."
          : "Gemini Web reported a generation error; inspect artifacts before retrying gemini_send.",
      };
    }
    return (
      STATIC_ERROR_HINTS[error.code] ?? {
        action_required: "fix_input",
        requires_user_action: false,
        next_tool: "gemini_send",
        note: "Adjust invalid or blocked parameters according to error.message and error.hint before retrying gemini_send.",
      }
    );
  }

  if (status === "queued" || status === "pending" || status === "running") {
    return {
      action_required: "poll_result",
      requires_user_action: false,
      suggested_wait_seconds: 30,
      next_tool: "gemini_result",
      note: "Do NOT resubmit gemini_send; wait with gemini_result(job_id, wait_seconds=30) or check progress with observe_only=true.",
    };
  }

  if (status === "attention") {
    return STATIC_ERROR_HINTS.LOGIN_REQUIRED;
  }

  if (status === "incomplete") {
    return {
      action_required: "inspect_partial_or_retry",
      requires_user_action: false,
      next_tool: conversationUrl ? "gemini_result" : "gemini_send",
      note: conversationUrl
        ? "Partial response captured before timeout; call gemini_result(job_id) later or continue in conversation_url."
        : "Partial response captured before timeout; review partial output before retrying.",
    };
  }

  return undefined;
}
