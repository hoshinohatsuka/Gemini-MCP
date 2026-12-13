import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  boundSnapshot,
  buildRecoveryHint,
  excerpt,
  JobProgressTracker,
  jsonByteLength,
  MAX_LATEST_TEXT_BYTES,
  MAX_PROGRESS_WARNINGS,
  MAX_RECENT_ACTIVITIES,
  SNAPSHOT_MAX_BYTES,
} from "../src/observation.js";
import { JobProgressSnapshot } from "../src/types.js";

describe("observation & recovery", () => {
  it("excerpts multi-byte UTF-8 CJK and emoji without splitting surrogate pairs", () => {
    const sample = "🚀你好世界🌟测试代码🎉".repeat(30);
    for (const tail of [false, true]) {
      const res = excerpt(sample, 45, tail);
      assert.equal(res.truncated, true);
      assert.ok(jsonByteLength(res.text) <= 45);
      // Well-formed UTF-16 check: round-trip through UTF-8 Buffer must not emit U+FFFD replacement chars.
      assert.equal(Buffer.from(res.text, "utf8").toString("utf8"), res.text);
      assert.equal(res.text.includes("\uFFFD"), false);
    }

    const emptyLimit = excerpt("abc", 0);
    assert.deepEqual(emptyLimit, { text: "", truncated: true });
  });

  it("bounds arbitrary oversized snapshots strictly within 8 KiB across fallback stages", () => {
    const huge: JobProgressSnapshot = {
      job_id: "job-" + "x".repeat(6000),
      phase: "streaming",
      elapsed_ms: 12345,
      last_event_at: new Date().toISOString(),
      recent_activities: Array.from({ length: 5 }, (_, i) => ({
        step: `step-${i}`,
        status: "done",
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        detail: "d".repeat(1200),
      })),
      latest_text: {
        text: "m".repeat(5000),
        truncated: false,
        updated_at: new Date().toISOString(),
        incomplete: true,
        total_chars: 5000,
      },
      warnings: Array.from({ length: 10 }, () => "w".repeat(1000)),
    };

    const bounded = boundSnapshot(huge);
    assert.ok(jsonByteLength(bounded) <= SNAPSHOT_MAX_BYTES);
    assert.equal(bounded.truncated, true);

    // Stage 3 shrinks an individual oversized warning before dropping it when budget permits.
    const longWarnOnly: JobProgressSnapshot = {
      job_id: "20261213-101112-abcdef",
      phase: "streaming",
      elapsed_ms: 100,
      last_event_at: new Date().toISOString(),
      recent_activities: [],
      latest_text: null,
      warnings: ["W".repeat(SNAPSHOT_MAX_BYTES + 500)],
    };
    const shrunkWarn = boundSnapshot(longWarnOnly);
    assert.ok(jsonByteLength(shrunkWarn) <= SNAPSHOT_MAX_BYTES);
    assert.equal(shrunkWarn.truncated, true);
    assert.equal(shrunkWarn.warnings.length, 1);
    assert.ok(jsonByteLength(shrunkWarn.warnings[0]) <= 256);
  });

  it("tracks phases cleanly, deduplicates warnings, and caps activities and latest_text lazily", () => {
    const tracker = new JobProgressTracker("20261213-101112-abcdef", "queued", 1000);
    tracker.setPhase("connecting", "Opening tab");
    tracker.setPhase("verifying_mode", "mode=chat");
    tracker.setPhase("uploading", "2 files");
    tracker.setPhase("submitting", "prompt_chars=500");
    tracker.setPhase("streaming", "Started");
    tracker.setPhase("extracting", "done");

    const hugeMarkdown = "A".repeat(4000) + "-tail-marker";
    tracker.updateLatestText(hugeMarkdown, false);

    for (let i = 0; i < MAX_PROGRESS_WARNINGS + 3; i++) {
      tracker.warn(`Warning-${i}`);
      tracker.warn(`Warning-${i}`);
    }

    const snap = tracker.snapshot(5500);
    assert.equal(snap.phase, "extracting");
    assert.ok(jsonByteLength(snap) <= SNAPSHOT_MAX_BYTES);
    assert.equal(snap.elapsed_ms, 4500);
    assert.equal(snap.recent_activities.length, MAX_RECENT_ACTIVITIES);
    assert.equal(snap.warnings.length, MAX_PROGRESS_WARNINGS);
    assert.ok(snap.latest_text);
    assert.equal(snap.latest_text.truncated, true);
    assert.ok(jsonByteLength(snap.latest_text.text) <= MAX_LATEST_TEXT_BYTES);
    assert.ok(snap.latest_text.text.endsWith("-tail-marker"));
    assert.equal(snap.latest_text.total_chars, hugeMarkdown.length);
  });

  it("produces accurate structured recovery hints across user-gated, pending, and clean states", () => {
    const pendingHint = buildRecoveryHint({ status: "pending" });
    assert.equal(pendingHint?.action_required, "poll_result");
    assert.equal(pendingHint?.requires_user_action, false);
    assert.equal(pendingHint?.next_tool, "gemini_result");

    const loginHint = buildRecoveryHint({
      status: "failed",
      error: { code: "LOGIN_REQUIRED", message: "Sign in needed" },
    });
    assert.equal(loginHint?.action_required, "user_login");
    assert.equal(loginHint?.requires_user_action, true);
    assert.equal(loginHint?.next_tool, "gemini_status");

    const captchaHint = buildRecoveryHint({
      status: "failed",
      error: { code: "HUMAN_VERIFICATION_REQUIRED", message: "CAPTCHA detected" },
    });
    assert.equal(captchaHint?.action_required, "user_human_verification");
    assert.equal(captchaHint?.requires_user_action, true);

    const incompleteHint = buildRecoveryHint({
      status: "incomplete",
      conversationUrl: "https://gemini.google.com/app/abc",
    });
    assert.equal(incompleteHint?.action_required, "inspect_partial_or_retry");
    assert.equal(incompleteHint?.next_tool, "gemini_result");

    const cdpHint = buildRecoveryHint({
      status: "failed",
      error: { code: "CDP_UNREACHABLE", message: "CDP closed" },
    });
    assert.equal(cdpHint?.action_required, "open_browser");
    assert.equal(cdpHint?.next_tool, "gemini_open");

    const modeHint = buildRecoveryHint({
      status: "failed",
      error: { code: "MODE_GUARD_BLOCKED", message: "Locked to chat" },
    });
    assert.equal(modeHint?.action_required, "fix_input");

    assert.equal(buildRecoveryHint({ status: "done" }), undefined);
    assert.equal(buildRecoveryHint({ status: "canceled" }), undefined);
  });
});
