import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  filterObservedChips,
  matchesAnyLabel,
  normalizeThinkingLevel,
  validateRequestedMode,
  verifyObservedMode,
} from "../src/mode-guard.js";
import { McpToolError } from "../src/types.js";

const SELECTORS = {
  taskModeLabels: ["任务", "任务模式", "Agent", "Gemini Agent", "Task", "Tasks"],
  chatForbiddenActiveLabels: [
    "任务",
    "任务模式",
    "Agent",
    "Gemini Agent",
    "Task",
    "Tasks",
    "Deep Research",
    "深度研究",
  ],
};

describe("mode-guard", () => {
  it("defaults plan, architecture, review, and light_edit to task mode and locks qa to chat mode", () => {
    for (const intent of ["plan", "architecture", "review", "light_edit"] as const) {
      assert.equal(
        validateRequestedMode({ intent, allowTaskMode: true }),
        "task",
        `Expected ${intent} to default to task`
      );
      assert.equal(
        validateRequestedMode({ intent, mode: "chat", allowTaskMode: true }),
        "chat",
        `Expected ${intent} to allow explicit chat override`
      );
    }

    for (const intent of ["qa", "image"] as const) {
      assert.equal(
        validateRequestedMode({ intent, allowTaskMode: true }),
        "chat",
        `Expected ${intent} to default to chat`
      );
    }
  });

  it("hard-blocks task mode for qa and image intents", () => {
    for (const intent of ["qa", "image"] as const) {
      assert.throws(
        () =>
          validateRequestedMode({
            intent,
            mode: "task",
            taskReason: "Try letting web agent act autonomously",
            allowTaskMode: true,
          }),
        (err: unknown) => err instanceof McpToolError && err.code === "MODE_GUARD_BLOCKED"
      );
    }
  });

  it("normalizes Chinese and English thinking levels cleanly", () => {
    assert.equal(normalizeThinkingLevel(undefined), undefined);
    assert.equal(normalizeThinkingLevel("high"), "high");
    assert.equal(normalizeThinkingLevel("高"), "high");
    assert.equal(normalizeThinkingLevel("中"), "medium");
    assert.equal(normalizeThinkingLevel("低"), "low");
    assert.equal(normalizeThinkingLevel("default"), "default");
    assert.throws(
      () => normalizeThinkingLevel("ultra-invalid"),
      (err: unknown) => err instanceof McpToolError && err.code === "INVALID_INPUT"
    );
  });

  it("rejects task mode when allowTaskMode kill-switch is false", () => {
    assert.throws(
      () =>
        validateRequestedMode({
          intent: "light_edit",
          mode: "task",
          taskReason: "Generate a lightweight CSS prototype",
          allowTaskMode: false,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "TASK_MODE_DISABLED"
    );

    assert.throws(
      () =>
        validateRequestedMode({
          intent: "architecture",
          allowTaskMode: false,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "TASK_MODE_DISABLED"
    );
  });

  it("allows mode=task without task_reason or with optional task_reason", () => {
    assert.equal(
      validateRequestedMode({
        intent: "light_edit",
        mode: "task",
        allowTaskMode: true,
      }),
      "task"
    );
    assert.equal(
      validateRequestedMode({
        intent: "architecture",
        mode: "task",
        taskReason: "short",
        allowTaskMode: true,
      }),
      "task"
    );
    assert.equal(
      validateRequestedMode({
        intent: "review",
        mode: "task",
        taskReason: "Draft a thorough diff review",
        allowTaskMode: true,
      }),
      "task"
    );
  });

  it("matches ASCII words safely without false positives like multitasking", () => {
    assert.equal(matchesAnyLabel("Task", SELECTORS.taskModeLabels), true);
    assert.equal(matchesAnyLabel("任务模式", SELECTORS.taskModeLabels), true);
    assert.equal(matchesAnyLabel("Multitasking", SELECTORS.taskModeLabels), false);
  });

  it("verifies observed DOM chips fail-closed", () => {
    assert.equal(verifyObservedMode("chat", null, SELECTORS).ok, false);
    assert.equal(verifyObservedMode("chat", [], SELECTORS).ok, true);
    assert.equal(verifyObservedMode("chat", ["Canvas"], SELECTORS).ok, true);
    assert.equal(verifyObservedMode("chat", ["任务"], SELECTORS).ok, false);
    assert.equal(verifyObservedMode("chat", ["Deep Research"], SELECTORS).ok, false);

    assert.equal(verifyObservedMode("task", [], SELECTORS).ok, false);
    assert.equal(verifyObservedMode("task", ["Canvas"], SELECTORS).ok, false);
    assert.equal(verifyObservedMode("task", ["任务模式"], SELECTORS).ok, true);
  });

  it("retains mode/forbidden chips inside header/nav while dropping unrelated header/nav buttons", () => {
    const filtered = filterObservedChips(
      [
        { label: "主菜单", inHeaderOrNav: true },
        { label: "关闭边栏", inHeaderOrNav: true },
        { label: "对话", inHeaderOrNav: true },
        { label: "任务", inHeaderOrNav: true },
        { label: "Deep Research", inHeaderOrNav: true },
        { label: "Canvas", inHeaderOrNav: false },
      ],
      {
        chatModeLabels: ["对话", "Chat"],
        ...SELECTORS,
      }
    );

    assert.deepEqual(filtered, ["对话", "任务", "Deep Research", "Canvas"]);
    assert.equal(verifyObservedMode("chat", filtered, SELECTORS).ok, false);
  });
});
