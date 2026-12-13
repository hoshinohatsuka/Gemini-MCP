// Streaming outcome verdict state machine adapted from keli-wen/cospan@2b8b89c
// (src/runtime/drivers/stream-outcome.mjs, MIT, Copyright (c) 2026 Keli Wen).

export const MAX_RECOVERED_WARNINGS = 5;
const MAX_WARNING_CHARS = 256;

export type StreamAuthGate = "login_required" | "human_verification_required";

export interface StreamBannerError {
  kind: "rate_limit" | "error";
  text: string;
}

export interface StreamOutcomeConfig {
  stableRequiredMs: number;
  responseTimeoutSeconds: number;
}

export interface StreamSample {
  markdown: string;
  isStreaming: boolean;
  nowMs: number;
}

export type StreamFinalizeReason =
  | "completed"
  | "canceled"
  | "auth_gate"
  | "banner_error"
  | "hard_timeout";

export type StreamVerdict =
  | {
      kind: "done";
      responseMarkdown: string;
      warnings: string[];
    }
  | {
      kind: "incomplete";
      responseMarkdown: string;
      warnings: string[];
    }
  | {
      kind: "canceled";
      responseMarkdown?: string;
      warnings: string[];
    }
  | {
      kind: "error";
      code:
        | "LOGIN_REQUIRED"
        | "HUMAN_VERIFICATION_REQUIRED"
        | "RATE_LIMITED_REMOTE"
        | "GENERATION_ERROR"
        | "EXTRACTION_FAILED";
      message: string;
      hint?: string;
      artifactLabel?: string;
      warnings: string[];
    };

function trimWarning(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return "";
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= MAX_WARNING_CHARS) return collapsed;
  return `${codePoints.slice(0, MAX_WARNING_CHARS - 3).join("")}...`;
}

export class StreamOutcome {
  private readonly config: StreamOutcomeConfig;
  private lastMarkdown = "";
  private stableSinceMs: number | null = null;
  private confirmedComplete = false;
  private finalMarkdown: string | null = null;
  private canceled = false;
  private authGate: StreamAuthGate | null = null;
  private bannerError: StreamBannerError | null = null;
  private readonly warnings: string[] = [];

  constructor(config: StreamOutcomeConfig) {
    this.config = config;
  }

  recordWarning(rawMessage: string): void {
    const normalized = trimWarning(rawMessage);
    if (!normalized) return;
    if (!this.warnings.includes(normalized) && this.warnings.length < MAX_RECOVERED_WARNINGS) {
      this.warnings.push(normalized);
    }
  }

  observeSample(sample: StreamSample): { changed: boolean; completed: boolean } {
    if (sample.markdown !== this.lastMarkdown) {
      this.lastMarkdown = sample.markdown;
      this.stableSinceMs = null;
      this.confirmedComplete = false;
      this.finalMarkdown = null;
      return { changed: true, completed: false };
    }

    if (!sample.isStreaming && sample.markdown.length > 0) {
      if (this.stableSinceMs === null) {
        this.stableSinceMs = sample.nowMs;
        return { changed: false, completed: false };
      }
      if (sample.nowMs - this.stableSinceMs >= this.config.stableRequiredMs) {
        this.confirmedComplete = true;
        this.finalMarkdown = sample.markdown;
        return { changed: false, completed: true };
      }
      return { changed: false, completed: false };
    }

    this.stableSinceMs = null;
    return { changed: false, completed: false };
  }

  markCanceled(partialMarkdown?: string): void {
    this.canceled = true;
    if (partialMarkdown && partialMarkdown.trim()) {
      this.lastMarkdown = partialMarkdown;
    }
    this.recordWarning("Generation stopped by gemini_cancel.");
  }

  markAuthGate(gate: StreamAuthGate): void {
    this.authGate = gate;
  }

  markBannerError(banner: StreamBannerError): void {
    this.bannerError = banner;
  }

  getLatestMarkdown(): string {
    return this.finalMarkdown ?? this.lastMarkdown;
  }

  isCompleted(): boolean {
    return this.confirmedComplete;
  }

  private finalizeCanceled(finalSample?: { markdown?: string }): StreamVerdict {
    this.recordWarning("Generation stopped by gemini_cancel.");
    const sampleMd = finalSample?.markdown?.trim() ? finalSample.markdown : "";
    const best = sampleMd || this.getLatestMarkdown();
    return {
      kind: "canceled",
      ...(best ? { responseMarkdown: best } : {}),
      warnings: [...this.warnings],
    };
  }

  private finalizeAuthOrBanner(): StreamVerdict | null {
    if (this.authGate === "human_verification_required") {
      return {
        kind: "error",
        code: "HUMAN_VERIFICATION_REQUIRED",
        message: "Human verification interrupted response generation.",
        hint: "Complete verification manually in the visible Chrome window, then check gemini_status.",
        warnings: [...this.warnings],
      };
    }
    if (this.authGate === "login_required") {
      return {
        kind: "error",
        code: "LOGIN_REQUIRED",
        message: "Google sign-in expired or redirected to login during response generation.",
        hint: "Sign in manually in the visible Chrome window, then retry or check conversation_url via gemini_result.",
        warnings: [...this.warnings],
      };
    }
    if (this.bannerError) {
      return {
        kind: "error",
        code:
          this.bannerError.kind === "rate_limit" ? "RATE_LIMITED_REMOTE" : "GENERATION_ERROR",
        message: `Gemini Web reported an error: ${this.bannerError.text}`,
        artifactLabel: "banner-error",
        warnings: [...this.warnings],
      };
    }
    return null;
  }

  private finalizeHardTimeout(finalSample?: { markdown?: string }): StreamVerdict {
    if (this.confirmedComplete && this.finalMarkdown?.trim()) {
      return {
        kind: "done",
        responseMarkdown: this.finalMarkdown,
        warnings: [
          ...this.warnings,
          "Completed response rescued at responseTimeoutSeconds boundary.",
        ],
      };
    }
    const sampleMd = finalSample?.markdown?.trim() ? finalSample.markdown : "";
    const best = sampleMd || this.lastMarkdown;
    if (best.trim()) {
      return {
        kind: "incomplete",
        responseMarkdown: best,
        warnings: [
          ...this.warnings,
          `Response did not finish within ${this.config.responseTimeoutSeconds}s; returning partial text.`,
        ],
      };
    }
    return {
      kind: "error",
      code: "EXTRACTION_FAILED",
      message: `Timed out after ${this.config.responseTimeoutSeconds}s with no extractable response.`,
      artifactLabel: "extraction-empty",
      warnings: [...this.warnings],
    };
  }

  finalize(
    reason: StreamFinalizeReason,
    finalSample?: { markdown?: string; isStreaming?: boolean; nowMs?: number }
  ): StreamVerdict {
    if (
      finalSample?.markdown !== undefined &&
      finalSample.isStreaming !== undefined &&
      finalSample.nowMs !== undefined &&
      !this.canceled &&
      !this.authGate &&
      !this.bannerError
    ) {
      this.observeSample({
        markdown: finalSample.markdown,
        isStreaming: finalSample.isStreaming,
        nowMs: finalSample.nowMs,
      });
    }

    if (this.canceled || reason === "canceled") {
      return this.finalizeCanceled(finalSample);
    }

    const interrupted = this.finalizeAuthOrBanner();
    if (interrupted) return interrupted;

    if (reason === "hard_timeout") {
      return this.finalizeHardTimeout(finalSample);
    }

    if (this.confirmedComplete && this.finalMarkdown?.trim()) {
      return {
        kind: "done",
        responseMarkdown: this.finalMarkdown,
        warnings: [...this.warnings],
      };
    }

    if (this.lastMarkdown.trim()) {
      return {
        kind: "incomplete",
        responseMarkdown: this.lastMarkdown,
        warnings: [
          ...this.warnings,
          "Stream ended before stability window completed; returning partial text.",
        ],
      };
    }

    return {
      kind: "error",
      code: "EXTRACTION_FAILED",
      message: "Completed polling with no extractable response.",
      artifactLabel: "extraction-empty",
      warnings: [...this.warnings],
    };
  }
}
