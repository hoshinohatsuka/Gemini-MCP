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

      client.notify("notifications/initialized");

      const listRes = await client.request(2, "tools/list", {});
      const tools = (listRes.result?.tools as Array<{ name: string }>) ?? [];
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [
          "gemini_cancel",
          "gemini_inspect_ui",
          "gemini_open",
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
          mode: "chat",
          wait_seconds: 10,
        },
      });
      const sendText = ((sendRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const sendJson = JSON.parse(sendText) as {
        status: string;
        job_id: string;
        response_markdown: string;
      };
      assert.equal(sendJson.status, "done");
      assert.equal(sendJson.response_markdown, "## 结论\n\nStdio roundtrip verified.");

      const fetchRes = await client.request(5, "tools/call", {
        name: "gemini_result",
        arguments: { job_id: sendJson.job_id, wait_seconds: 0 },
      });
      const fetchText = ((fetchRes.result?.content as Array<{ text: string }>)[0] ?? {}).text;
      const fetchJson = JSON.parse(fetchText) as { status: string; job_id: string };
      assert.equal(fetchJson.status, "done");
      assert.equal(fetchJson.job_id, sendJson.job_id);
    } finally {
      await client.close();
    }
  });
});
