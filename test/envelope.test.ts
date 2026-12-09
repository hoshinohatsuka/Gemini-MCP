import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPromptEnvelope } from "../src/envelope.js";
import { FileManifestEntry } from "../src/types.js";

const SAMPLE_FILES: FileManifestEntry[] = [
  {
    path: "src/index.ts",
    absolute_path: "h:\\repo\\src\\index.ts",
    bytes: 420,
    lines: 18,
    sha256: "abcdef1234567890",
    delivery: "native",
  },
];

describe("envelope", () => {
  it("generates Chinese structured sections and read-only boundary for plan", () => {
    const out = buildPromptEnvelope({
      prompt: "设计一个异步队列",
      intent: "plan",
      language: "zh",
      files: SAMPLE_FILES,
      strategyUsed: "attach",
      rawPrompt: false,
    });

    assert.ok(out.includes("没有本地文件系统或终端访问权限"));
    assert.ok(out.includes("## 结论"));
    assert.ok(out.includes("## 方案与架构"));
    assert.ok(out.includes("## 分步实施计划"));
    assert.ok(out.includes("src/index.ts"));
    assert.ok(out.includes("设计一个异步队列"));
  });

  it("embeds fenced diff and line-number review contract for review intent", () => {
    const out = buildPromptEnvelope({
      prompt: "Review these changes",
      intent: "review",
      diff: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new",
      language: "en",
      files: SAMPLE_FILES,
      strategyUsed: "bundle",
      rawPrompt: false,
    });

    assert.ok(out.includes("## Overall Verdict"));
    assert.ok(out.includes("## Blocking Issues"));
    assert.ok(out.includes("file:line"));
    assert.ok(out.includes("```diff"));
    assert.ok(out.includes("+new"));
  });

  it("bypasses template when rawPrompt is true", () => {
    const out = buildPromptEnvelope({
      prompt: "Just answer concisely.",
      intent: "qa",
      language: "zh",
      files: SAMPLE_FILES,
      strategyUsed: "attach",
      rawPrompt: true,
    });
    assert.equal(out, "Just answer concisely.");
  });
});
