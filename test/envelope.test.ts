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
    assert.ok(out.includes("随附的项目核心文件内容"));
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

  it("bypasses template for rawPrompt and image intent", () => {
    const out = buildPromptEnvelope({
      prompt: "Just answer concisely.",
      intent: "qa",
      taskReason: "Should not wrap raw prompts",
      language: "zh",
      files: SAMPLE_FILES,
      strategyUsed: "attach",
      rawPrompt: true,
    });
    assert.equal(out, "Just answer concisely.");

    const imgOut = buildPromptEnvelope({
      prompt: "画一只极简小白猫",
      intent: "image",
      language: "zh",
      files: [],
      strategyUsed: "none",
      rawPrompt: false,
    });
    assert.equal(imgOut, "画一只极简小白猫");
  });

  it("passes through optional taskReason into structured envelope when provided", () => {
    const outZh = buildPromptEnvelope({
      prompt: "检查并发队列",
      intent: "architecture",
      taskReason: "需要深度分析锁竞态",
      language: "zh",
      files: SAMPLE_FILES,
      strategyUsed: "attach",
      rawPrompt: false,
    });
    assert.ok(outZh.includes("## Task 原因说明\n需要深度分析锁竞态"));

    const outEn = buildPromptEnvelope({
      prompt: "Review diff",
      intent: "review",
      taskReason: "Check error paths",
      language: "en",
      files: SAMPLE_FILES,
      strategyUsed: "attach",
      rawPrompt: false,
    });
    assert.ok(outEn.includes("## Task Reason\nCheck error paths"));
  });
});
