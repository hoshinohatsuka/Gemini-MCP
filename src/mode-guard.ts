import { Intent, McpToolError, Mode, SelectorsConfig, ThinkingLevel } from "./types.js";

export const LOCKED_CHAT_INTENTS = new Set<Intent>(["qa", "image"]);
export const TASK_DEFAULT_INTENTS = new Set<Intent>([
  "plan",
  "architecture",
  "review",
  "light_edit",
]);

export function getDefaultModeForIntent(intent: Intent): Mode {
  return LOCKED_CHAT_INTENTS.has(intent) ? "chat" : "task";
}

export function normalizeThinkingLevel(raw: unknown): ThinkingLevel | undefined {
  if (raw === undefined || raw === null) return undefined;
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "default" || normalized === "keep" || normalized === "auto") {
    return "default";
  }
  if (normalized === "low" || normalized === "低") {
    return "low";
  }
  if (normalized === "medium" || normalized === "med" || normalized === "中") {
    return "medium";
  }
  if (normalized === "high" || normalized === "高") {
    return "high";
  }
  throw new McpToolError(
    "INVALID_INPUT",
    `Unsupported thinking_level "${String(raw)}". Expected default, low (低), medium (中), or high (高).`,
    { hint: 'Pass one of: "high", "medium", "low", or "default".' }
  );
}

export function validateRequestedMode(params: {
  intent: Intent;
  mode?: Mode;
  taskReason?: string;
  allowTaskMode: boolean;
}): Mode {
  const mode: Mode = params.mode ?? getDefaultModeForIntent(params.intent);

  if (mode === "task") {
    if (LOCKED_CHAT_INTENTS.has(params.intent)) {
      throw new McpToolError(
        "MODE_GUARD_BLOCKED",
        `Intent "${params.intent}" is hard-locked to mode="chat" (qa for quick Q&A; image generation requires Nano Banana 制作图片 inside Chat mode).`,
        {
          hint: 'Keep mode="chat" for qa and image. Only intent="plan", "architecture", "review", or "light_edit" may use mode="task".',
        }
      );
    }

    if (!params.allowTaskMode) {
      throw new McpToolError(
        "TASK_MODE_DISABLED",
        "Task mode is globally disabled by configuration (allowTaskMode=false).",
        {
          hint: 'Use mode="chat" or enable allowTaskMode in config/default.json.',
        }
      );
    }
  }

  return mode;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPureAscii(value: string): boolean {
  return /^[\x20-\x7e]+$/.test(value);
}

export function matchesAnyLabel(observedText: string, labels: string[]): boolean {
  const normObserved = normalizeText(observedText);
  if (!normObserved) return false;

  for (const rawLabel of labels) {
    const normLabel = normalizeText(rawLabel);
    if (!normLabel) continue;
    if (normObserved === normLabel) return true;

    if (isPureAscii(normLabel)) {
      const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(normLabel)}([^a-z0-9]|$)`, "i");
      if (pattern.test(normObserved)) {
        return true;
      }
    } else if (normObserved.includes(normLabel)) {
      return true;
    }
  }

  return false;
}

export function verifyObservedMode(
  requested: Mode,
  observedActiveLabels: string[] | null,
  selectors: Pick<SelectorsConfig, "chatForbiddenActiveLabels" | "taskModeLabels">
): { ok: true; mode: Mode } | { ok: false; reason: string } {
  if (observedActiveLabels === null) {
    return {
      ok: false,
      reason: "Could not read active mode chips from the Gemini composer DOM.",
    };
  }

  if (requested === "chat") {
    const forbiddenHits = observedActiveLabels.filter(
      (label) =>
        matchesAnyLabel(label, selectors.chatForbiddenActiveLabels) ||
        matchesAnyLabel(label, selectors.taskModeLabels)
    );
    if (forbiddenHits.length > 0) {
      return {
        ok: false,
        reason: `Expected chat mode, but forbidden task/agent chips remain active: ${forbiddenHits.join(", ")}`,
      };
    }
    return { ok: true, mode: "chat" };
  }

  const taskHits = observedActiveLabels.filter((label) =>
    matchesAnyLabel(label, selectors.taskModeLabels)
  );
  if (taskHits.length === 0) {
    return {
      ok: false,
      reason: `Expected task mode chip to be active, but observed chips were: [${observedActiveLabels.join(", ")}]`,
    };
  }

  return { ok: true, mode: "task" };
}

export interface ObservedChipCandidate {
  label: string;
  inHeaderOrNav: boolean;
}

/**
 * Filter active chip candidates collected from the DOM while retaining any
 * mode- or forbidden-related chips even if rendered inside header/nav containers.
 */
export function filterObservedChips(
  candidates: ObservedChipCandidate[],
  selectors: Pick<SelectorsConfig, "chatModeLabels" | "taskModeLabels" | "chatForbiddenActiveLabels">
): string[] {
  const modeRelevantLabels = [
    ...(selectors.chatModeLabels ?? ["对话", "Chat"]),
    ...selectors.taskModeLabels,
    ...selectors.chatForbiddenActiveLabels,
  ];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const cand of candidates) {
    const label = cand.label.trim().replace(/\s+/g, " ");
    if (!label || seen.has(label)) continue;
    if (cand.inHeaderOrNav && !matchesAnyLabel(label, modeRelevantLabels)) {
      continue;
    }
    seen.add(label);
    kept.push(label);
  }
  return kept;
}
