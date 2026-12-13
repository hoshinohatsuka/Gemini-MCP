import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_RECOVERED_WARNINGS, StreamOutcome } from "../src/stream-outcome.js";

describe("StreamOutcome", () => {
  it("completes as done after non-streaming markdown remains stable for stableRequiredMs", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 300 });

    assert.deepEqual(
      outcome.observeSample({ markdown: "Part 1", isStreaming: true, nowMs: 1000 }),
      { changed: true, completed: false }
    );
    assert.deepEqual(
      outcome.observeSample({ markdown: "Part 1\nPart 2", isStreaming: false, nowMs: 2000 }),
      { changed: true, completed: false }
    );
    assert.deepEqual(
      outcome.observeSample({ markdown: "Part 1\nPart 2", isStreaming: false, nowMs: 3000 }),
      { changed: false, completed: false }
    );
    assert.deepEqual(
      outcome.observeSample({ markdown: "Part 1\nPart 2", isStreaming: false, nowMs: 4499 }),
      { changed: false, completed: false }
    );
    assert.deepEqual(
      outcome.observeSample({ markdown: "Part 1\nPart 2", isStreaming: false, nowMs: 5500 }),
      { changed: false, completed: true }
    );
    assert.equal(outcome.isCompleted(), true);

    const verdict = outcome.finalize("completed");
    assert.equal(verdict.kind, "done");
    if (verdict.kind === "done") {
      assert.equal(verdict.responseMarkdown, "Part 1\nPart 2");
      assert.deepEqual(verdict.warnings, []);
    }
  });

  it("resets stability timer when streaming flips back true or text changes after confirmation", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2000, responseTimeoutSeconds: 300 });

    outcome.observeSample({ markdown: "Hello", isStreaming: false, nowMs: 1000 });
    outcome.observeSample({ markdown: "Hello", isStreaming: false, nowMs: 1500 });
    // Streaming indicator resumes -> timer must reset.
    outcome.observeSample({ markdown: "Hello", isStreaming: true, nowMs: 2500 });
    outcome.observeSample({ markdown: "Hello", isStreaming: false, nowMs: 3000 });
    assert.equal(
      outcome.observeSample({ markdown: "Hello", isStreaming: false, nowMs: 4000 }).completed,
      false
    );
    assert.equal(
      outcome.observeSample({ markdown: "Hello", isStreaming: false, nowMs: 5000 }).completed,
      true
    );
    assert.equal(outcome.isCompleted(), true);

    // Late text growth clears prior confirmedComplete state.
    const changed = outcome.observeSample({
      markdown: "Hello world!",
      isStreaming: false,
      nowMs: 5500,
    });
    assert.deepEqual(changed, { changed: true, completed: false });
    assert.equal(outcome.isCompleted(), false);
  });

  it("rescues an already-confirmed completed response on hard_timeout", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 60 });

    outcome.observeSample({ markdown: "Done text", isStreaming: false, nowMs: 1000 });
    outcome.observeSample({ markdown: "Done text", isStreaming: false, nowMs: 1500 });
    outcome.observeSample({ markdown: "Done text", isStreaming: false, nowMs: 4100 });
    assert.equal(outcome.isCompleted(), true);

    const verdict = outcome.finalize("hard_timeout");
    assert.equal(verdict.kind, "done");
    if (verdict.kind === "done") {
      assert.equal(verdict.responseMarkdown, "Done text");
      assert.ok(verdict.warnings.some((w) => w.includes("rescued")));
    }
  });

  it("rescues a response whose stability window finishes right on the final hard_timeout sample", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 60 });

    outcome.observeSample({ markdown: "Final reply", isStreaming: false, nowMs: 1000 });
    outcome.observeSample({ markdown: "Final reply", isStreaming: false, nowMs: 2000 });

    const verdict = outcome.finalize("hard_timeout", {
      markdown: "Final reply",
      isStreaming: false,
      nowMs: 4500,
    });
    assert.equal(verdict.kind, "done");
    if (verdict.kind === "done") {
      assert.equal(verdict.responseMarkdown, "Final reply");
      assert.ok(verdict.warnings.some((w) => w.includes("rescued")));
    }
  });

  it("returns incomplete with partial markdown on hard_timeout when response is still streaming", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 120 });

    outcome.observeSample({ markdown: "## Partial\n\nHalfway", isStreaming: true, nowMs: 1000 });
    const verdict = outcome.finalize("hard_timeout", {
      markdown: "## Partial\n\nHalfway more",
      isStreaming: true,
      nowMs: 120000,
    });
    assert.equal(verdict.kind, "incomplete");
    if (verdict.kind === "incomplete") {
      assert.equal(verdict.responseMarkdown, "## Partial\n\nHalfway more");
      assert.ok(verdict.warnings.some((w) => w.includes("120s")));
    }
  });

  it("returns EXTRACTION_FAILED on hard_timeout when no markdown was captured", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 90 });

    const verdict = outcome.finalize("hard_timeout", {
      markdown: "",
      isStreaming: false,
      nowMs: 90000,
    });
    assert.equal(verdict.kind, "error");
    if (verdict.kind === "error") {
      assert.equal(verdict.code, "EXTRACTION_FAILED");
      assert.equal(verdict.artifactLabel, "extraction-empty");
    }
  });

  it("enforces deterministic failure precedence: canceled > auth_gate > banner_error > timeout", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 60 });
    outcome.markBannerError({ kind: "rate_limit", text: "usage limit reached" });
    outcome.markAuthGate("login_required");
    outcome.markCanceled("Partial before cancel");

    const canceledVerdict = outcome.finalize("hard_timeout");
    assert.equal(canceledVerdict.kind, "canceled");
    if (canceledVerdict.kind === "canceled") {
      assert.equal(canceledVerdict.responseMarkdown, "Partial before cancel");
    }

    const authVsBanner = new StreamOutcome({ stableRequiredMs: 2500, responseTimeoutSeconds: 60 });
    authVsBanner.markBannerError({ kind: "error", text: "Something went wrong" });
    authVsBanner.markAuthGate("human_verification_required");
    const authVerdict = authVsBanner.finalize("hard_timeout");
    assert.equal(authVerdict.kind, "error");
    if (authVerdict.kind === "error") {
      assert.equal(authVerdict.code, "HUMAN_VERIFICATION_REQUIRED");
    }

    const bannerVsTimeout = new StreamOutcome({
      stableRequiredMs: 2500,
      responseTimeoutSeconds: 60,
    });
    bannerVsTimeout.observeSample({ markdown: "Partial", isStreaming: true, nowMs: 1000 });
    bannerVsTimeout.markBannerError({ kind: "rate_limit", text: "too many requests" });
    const bannerVerdict = bannerVsTimeout.finalize("hard_timeout");
    assert.equal(bannerVerdict.kind, "error");
    if (bannerVerdict.kind === "error") {
      assert.equal(bannerVerdict.code, "RATE_LIMITED_REMOTE");
      assert.equal(bannerVerdict.artifactLabel, "banner-error");
    }
  });

  it("deduplicates and caps recoverable warnings while preserving them on done", () => {
    const outcome = new StreamOutcome({ stableRequiredMs: 1000, responseTimeoutSeconds: 60 });
    for (let i = 0; i < MAX_RECOVERED_WARNINGS + 3; i++) {
      outcome.recordWarning(`Transient warning #${i}`);
      outcome.recordWarning(`Transient warning #${i}`);
    }
    outcome.observeSample({ markdown: "Recovered reply", isStreaming: false, nowMs: 1000 });
    outcome.observeSample({ markdown: "Recovered reply", isStreaming: false, nowMs: 1500 });
    outcome.observeSample({ markdown: "Recovered reply", isStreaming: false, nowMs: 2600 });

    const verdict = outcome.finalize("completed");
    assert.equal(verdict.kind, "done");
    if (verdict.kind === "done") {
      assert.equal(verdict.warnings.length, MAX_RECOVERED_WARNINGS);
      assert.equal(verdict.warnings[0], "Transient warning #0");
      assert.equal(verdict.warnings[4], "Transient warning #4");
    }
  });
});
