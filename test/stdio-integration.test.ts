import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function createLineRpcClient(serverEntry: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  const stderrChunks: string[] = [];
  const pending = new Map<number, (msg: JsonRpcResponse) => void>();

  child.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Strict check: every stdout line must be valid JSON-RPC.
      const parsed = JSON.parse(trimmed) as JsonRpcResponse;
      assert.equal(parsed.jsonrpc, "2.0");
      if (parsed.id !== undefined) {
        const resolver = pending.get(Number(parsed.id));
        if (resolver) {
          pending.delete(Number(parsed.id));
          resolver(parsed);
        }
      }
    }
  });

  const request = (id: number, method: string, params: unknown): Promise<JsonRpcResponse> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for response to ${method} (id=${id}). Stderr: ${stderrChunks.join("")}`));
      }, 8000);

      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });

      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const notify = (method: string, params?: unknown) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  };

  const close = async () => {
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { request, notify, close };
}

describe("stdio MCP integration", () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-stdio-test-"));
  });

  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it("completes initialize -> tools/list -> gemini_status -> gemini_send -> gemini_result over pure JSON-RPC stdout", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.resolve(here, "..", "src", "index.js");

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({ limits: { minIntervalSeconds: 0 } }),
      "utf8"
    );

    const client = createLineRpcClient(entry, {
      GEMINI_DRIVER: "fake",
      GEMINI_MCP_HOME: homeDir,
      GEMINI_FAKE_SCENARIO: JSON.stringify({
        behavior: "fast",
        delayMs: 30,
        replyMarkdown: "## 结论\n\nStdio roundtrip verified.",
      }),
    });

    try {
      const initRes = await client.request(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "0.0.1" },
      });
      assert.ok(initRes.result);
      assert.equal(typeof initRes.result.instructions, "string");
      assert.ok((initRes.result.instructions as string).includes("gemini_result"));
      assert.ok((initRes.result.instructions as string).includes("chat"));

      client.notify("notifications/initialized");

      const listRes = await client.request(2, "tools/list", {});
      const tools = (listRes.result?.tools as Array<{ name: string }>) ?? [];
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [
          "gemini_cancel",
          "gemini_inspect_ui",
          "gemini_open",
          "gemini_prepare_context",
          "gemini_result",
          "gemini_send",
          "gemini_status",
        ]
      );

      const statusRes = await client.request(3, "tools/call", {
        name: "gemini_status",
        arguments: {},
      });
      const statusText = ((statusRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const statusJson = JSON.parse(statusText) as { ok: boolean; logged_in: boolean };
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.logged_in, true);

      const sendRes = await client.request(4, "tools/call", {
        name: "gemini_send",
        arguments: {
          prompt: "Draft a plan",
          intent: "plan",
          wait_seconds: 10,
        },
      });
      const sendText = ((sendRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const sendJson = JSON.parse(sendText) as {
        status: string;
        job_id: string;
        mode_requested: string;
        mode_verified?: string;
        model_label?: string;
        thinking_level_requested?: string;
        thinking_level_verified?: string;
        response_markdown: string;
      };
      assert.equal(sendJson.status, "done");
      assert.equal(sendJson.mode_requested, "task");
      assert.equal(sendJson.mode_verified, "task");
      assert.equal(sendJson.model_label, "Neon");
      assert.equal(sendJson.thinking_level_requested, "high");
      assert.equal(sendJson.thinking_level_verified, "high");
      assert.equal(sendJson.response_markdown, "## 结论\n\nStdio roundtrip verified.");

      const fetchRes = await client.request(5, "tools/call", {
        name: "gemini_result",
        arguments: { job_id: sendJson.job_id, wait_seconds: 0 },
      });
      const fetchText = ((fetchRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const fetchJson = JSON.parse(fetchText) as {
        status: string;
        job_id: string;
        conversation_url?: string;
      };
      assert.equal(fetchJson.status, "done");
      assert.equal(fetchJson.job_id, sendJson.job_id);
      assert.ok(fetchJson.conversation_url);

      const contRes = await client.request(6, "tools/call", {
        name: "gemini_send",
        arguments: {
          prompt: "Follow-up review in same thread",
          intent: "review",
          continue_last: true,
          wait_seconds: 5,
        },
      });
      const contText = ((contRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const contJson = JSON.parse(contText) as {
        status: string;
        job_id: string;
        conversation_url?: string;
      };
      assert.equal(contJson.status, "done");
      assert.equal(contJson.conversation_url, fetchJson.conversation_url);

      const latestRes = await client.request(7, "tools/call", {
        name: "gemini_result",
        arguments: {},
      });
      const latestText = ((latestRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const latestJson = JSON.parse(latestText) as { status: string; job_id: string };
      assert.equal(latestJson.status, "done");
      assert.equal(latestJson.job_id, contJson.job_id);

      const statusAfterRes = await client.request(8, "tools/call", {
        name: "gemini_status",
        arguments: {},
      });
      const statusAfterText = (
        (statusAfterRes.result?.content as Array<{ text: string }>)[0] ?? {}
      ).text;
      const statusAfterJson = JSON.parse(statusAfterText) as {
        recent_jobs?: Array<{ job_id: string }>;
        config_layers?: Array<{ name: string }>;
        config_provenance?: Array<{ key: string }>;
      };
      assert.ok((statusAfterJson.recent_jobs?.length ?? 0) >= 2);
      assert.equal(statusAfterJson.recent_jobs?.[0].job_id, contJson.job_id);
      assert.ok((statusAfterJson.config_layers?.length ?? 0) >= 4);
      assert.ok((statusAfterJson.config_provenance?.length ?? 0) >= 3);

      const defaultTaskRes = await client.request(9, "tools/call", {
        name: "gemini_send",
        arguments: {
          prompt: "Run default task mode without explicit intent/mode/task_reason",
          task_reason: "Check optional task_reason passthrough",
          wait_seconds: 10,
        },
      });
      const defaultTaskText = (
        (defaultTaskRes.result?.content as Array<{ text: string }>)[0] ?? {}
      ).text;
      const defaultTaskJson = JSON.parse(defaultTaskText) as {
        status: string;
        intent: string;
        mode_requested: string;
        mode_verified?: string;
        task_reason?: string;
      };
      assert.equal(defaultTaskJson.status, "done");
      assert.equal(defaultTaskJson.intent, "light_edit");
      assert.equal(defaultTaskJson.mode_requested, "task");
      assert.equal(defaultTaskJson.mode_verified, "task");
      assert.equal(defaultTaskJson.task_reason, "Check optional task_reason passthrough");

      const blockedQaRes = await client.request(10, "tools/call", {
        name: "gemini_send",
        arguments: {
          prompt: "Should reject qa with mode=task",
          intent: "qa",
          mode: "task",
        },
      });
      assert.equal(blockedQaRes.result?.isError, true);
      const blockedQaText = ((blockedQaRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      assert.equal(
        (JSON.parse(blockedQaText) as { error?: { code?: string } }).error?.code,
        "MODE_GUARD_BLOCKED"
      );

      const prepHome = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-stdio-prep-"));
      try {
        fs.writeFileSync(path.join(prepHome, "core.ts"), "export const core = 1;\n", "utf8");
        const stageDir = path.join(prepHome, "staged");

        const prepInlineRes = await client.request(11, "tools/call", {
          name: "gemini_prepare_context",
          arguments: {
            prompt: "Plan core module upgrade (default inline_text=true)",
            intent: "plan",
            base_dir: prepHome,
            files: ["core.ts"],
            stage_uploads_dir: stageDir,
          },
        });
        assert.notEqual(prepInlineRes.result?.isError, true);
        const prepInlineText = (
          (prepInlineRes.result?.content as Array<{ text: string }>)[0] ?? {}
        ).text;
        const prepInlineJson = JSON.parse(prepInlineText) as {
          ok: boolean;
          mode_recommended: string;
          model_recommended?: string;
          recommended_track: string;
          inlined_text: boolean;
          requires_cdp_upload: boolean;
          final_prompt: string;
          staged_uploads: Array<{ filename: string; staged_path: string }>;
        };
        assert.equal(prepInlineJson.ok, true);
        assert.equal(prepInlineJson.mode_recommended, "task");
        assert.equal(prepInlineJson.model_recommended, "Neon");
        assert.equal(prepInlineJson.inlined_text, true);
        assert.equal(prepInlineJson.requires_cdp_upload, false);
        assert.equal(prepInlineJson.recommended_track, "built_in_browser");
        assert.equal(prepInlineJson.staged_uploads.length, 0);
        assert.ok(prepInlineJson.final_prompt.includes("export const core = 1;"));

        const prepStageRes = await client.request(12, "tools/call", {
          name: "gemini_prepare_context",
          arguments: {
            prompt: "Plan core module upgrade (inline_text=false)",
            intent: "plan",
            base_dir: prepHome,
            files: ["core.ts"],
            stage_uploads_dir: stageDir,
            inline_text: false,
          },
        });
        assert.notEqual(prepStageRes.result?.isError, true);
        const prepStageText = (
          (prepStageRes.result?.content as Array<{ text: string }>)[0] ?? {}
        ).text;
        const prepStageJson = JSON.parse(prepStageText) as {
          ok: boolean;
          recommended_track: string;
          inlined_text: boolean;
          requires_cdp_upload: boolean;
          staged_uploads: Array<{ filename: string; staged_path: string }>;
        };
        assert.equal(prepStageJson.ok, true);
        assert.equal(prepStageJson.inlined_text, false);
        assert.equal(prepStageJson.requires_cdp_upload, true);
        assert.equal(prepStageJson.recommended_track, "cdp");
        assert.equal(prepStageJson.staged_uploads[0].filename, "core.ts");
        assert.equal(fs.existsSync(prepStageJson.staged_uploads[0].staged_path), true);
      } finally {
        fs.rmSync(prepHome, { recursive: true, force: true });
      }
    } finally {
      await client.close();
    }
  });

  it("streams <=8 KiB progress snapshots on pending and observe_only calls and completes cleanly", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.resolve(here, "..", "src", "index.js");

    const slowHome = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-stdio-slow-"));
    const client = createLineRpcClient(entry, {
      GEMINI_DRIVER: "fake",
      GEMINI_MCP_HOME: slowHome,
      GEMINI_FAKE_SCENARIO: JSON.stringify({
        behavior: "slow",
        delayMs: 300,
        partialMarkdown: "## Working\n\nStreaming partial chunk",
        replyMarkdown: "## 结论\n\nSlow stdio job finished cleanly.",
      }),
    });

    try {
      await client.request(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "0.0.1" },
      });
      client.notify("notifications/initialized");

      const sendRes = await client.request(2, "tools/call", {
        name: "gemini_send",
        arguments: {
          prompt: "Draft a slow plan",
          intent: "plan",
          mode: "chat",
          wait_seconds: 0,
        },
      });
      const sendText = ((sendRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const sendJson = JSON.parse(sendText) as {
        status: string;
        job_id: string;
        progress?: Record<string, unknown>;
        recovery?: { action_required: string };
      };
      assert.ok(sendJson.status === "queued" || sendJson.status === "pending");
      assert.ok(sendJson.progress);
      assert.ok(Buffer.byteLength(JSON.stringify(sendJson.progress), "utf8") <= 8192);
      assert.equal(sendJson.recovery?.action_required, "poll_result");

      await new Promise((resolve) => setTimeout(resolve, 60));

      const obsRes = await client.request(3, "tools/call", {
        name: "gemini_result",
        arguments: { job_id: sendJson.job_id, observe_only: true },
      });
      const obsText = ((obsRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const obsJson = JSON.parse(obsText) as {
        status: string;
        response_markdown?: string;
        progress?: Record<string, unknown>;
      };
      assert.equal(obsJson.response_markdown, undefined);
      assert.ok(obsJson.progress);
      assert.ok(Buffer.byteLength(JSON.stringify(obsJson.progress), "utf8") <= 8192);

      const finalRes = await client.request(4, "tools/call", {
        name: "gemini_result",
        arguments: { job_id: sendJson.job_id, wait_seconds: 5 },
      });
      const finalText = ((finalRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const finalJson = JSON.parse(finalText) as {
        status: string;
        response_markdown?: string;
      };
      assert.equal(finalJson.status, "done");
      assert.equal(finalJson.response_markdown, "## 结论\n\nSlow stdio job finished cleanly.");
    } finally {
      await client.close();
      fs.rmSync(slowHome, { recursive: true, force: true });
    }
  });

  it("surfaces needs_user_action and structured recovery when login is required", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const entry = path.resolve(here, "..", "src", "index.js");

    const loginHome = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-stdio-login-"));
    const client = createLineRpcClient(entry, {
      GEMINI_DRIVER: "fake",
      GEMINI_MCP_HOME: loginHome,
      GEMINI_FAKE_SCENARIO: JSON.stringify({
        behavior: "login_required",
      }),
    });

    try {
      await client.request(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "0.0.1" },
      });
      client.notify("notifications/initialized");

      const sendRes = await client.request(2, "tools/call", {
        name: "gemini_send",
        arguments: {
          prompt: "Draft a plan",
          intent: "plan",
          mode: "chat",
          wait_seconds: 5,
        },
      });
      assert.notEqual(sendRes.result?.isError, true);
      const sendText = ((sendRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const sendJson = JSON.parse(sendText) as {
        status: string;
        needs_user_action?: string;
        error?: { code: string };
        recovery?: { action_required: string; requires_user_action: boolean; next_tool: string };
      };
      assert.equal(sendJson.status, "attention");
      assert.equal(sendJson.error?.code, "LOGIN_REQUIRED");
      assert.equal(sendJson.needs_user_action, "login_required");
      assert.equal(sendJson.recovery?.action_required, "user_login");
      assert.equal(sendJson.recovery?.requires_user_action, true);
      assert.equal(sendJson.recovery?.next_tool, "gemini_status");
    } finally {
      await client.close();
      fs.rmSync(loginHome, { recursive: true, force: true });
    }
  });
});
