import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import {
  ensureChromeRunning,
  getChannelUserDataDir,
  isBrowserChannel,
  probeChannelActivePort,
} from "../src/launcher.js";
import { AppConfig, McpToolError } from "../src/types.js";

function listenEphemeral(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Unexpected address"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe("launcher channel mode", () => {
  let tmpDir: string;
  let config: AppConfig;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-launcher-test-"));
    config = loadConfig({});
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("identifies browser channels vs http CDP endpoints", () => {
    assert.equal(isBrowserChannel("chrome"), true);
    assert.equal(isBrowserChannel(" Chrome "), true);
    assert.equal(isBrowserChannel("msedge"), true);
    assert.equal(isBrowserChannel("http://127.0.0.1:9222"), false);
  });

  it("computes standard Windows User Data directory for chrome and msedge", () => {
    const env = { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" } as NodeJS.ProcessEnv;
    assert.equal(
      getChannelUserDataDir("chrome", env),
      path.join("C:\\Users\\test\\AppData\\Local", "Google", "Chrome", "User Data")
    );
    assert.equal(
      getChannelUserDataDir("msedge", env),
      path.join("C:\\Users\\test\\AppData\\Local", "Microsoft", "Edge", "User Data")
    );
  });

  it("probes DevToolsActivePort accurately across missing, closed, and listening sockets", async () => {
    const missing = await probeChannelActivePort("chrome", 300, tmpDir);
    assert.equal(missing.reachable, false);
    assert.equal(missing.mode, "channel");

    const { server, port } = await listenEphemeral();
    try {
      fs.writeFileSync(
        path.join(tmpDir, "DevToolsActivePort"),
        `${port}\n/devtools/browser/test-id\n`,
        "utf8"
      );

      const live = await probeChannelActivePort("chrome", 500, tmpDir);
      assert.equal(live.reachable, true);
      assert.equal(live.mode, "channel");
      assert.equal(live.browser, "chrome");
      assert.equal(live.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/devtools/browser/test-id`);
    } finally {
      await closeServer(server);
    }

    // Port is now closed; probe must report unreachable.
    const closed = await probeChannelActivePort("chrome", 300, tmpDir);
    assert.equal(closed.reachable, false);
  });

  it("throws CDP_UNREACHABLE with chrome://inspect hint when channel debugging is disabled", async () => {
    const channelConfig: AppConfig = { ...config, cdpUrl: "chrome" };
    await assert.rejects(
      () =>
        ensureChromeRunning(channelConfig, {
          startIfNeeded: true,
          waitSeconds: 5,
          browser: "chrome",
          userDataDirOverride: tmpDir,
        }),
      (err: unknown) =>
        err instanceof McpToolError &&
        err.code === "CDP_UNREACHABLE" &&
        Boolean(err.hint?.includes("chrome://inspect/#remote-debugging"))
    );
  });

  it("throws CDP_UNREACHABLE with port-collision message when http port is held by non-CDP HTTP server", async () => {
    const httpServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = httpServer.address();
      assert.ok(addr && typeof addr !== "string");
      const httpConfig: AppConfig = { ...config, cdpUrl: `http://127.0.0.1:${addr.port}` };
      await assert.rejects(
        () =>
          ensureChromeRunning(httpConfig, {
            startIfNeeded: true,
            waitSeconds: 3,
            browser: "chrome",
          }),
        (err: unknown) =>
          err instanceof McpToolError &&
          err.code === "CDP_UNREACHABLE" &&
          err.message.includes("already in use")
      );
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
