import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { acquireStartupGate } from "./startup-gate.js";
import { AppConfig, Logger, McpToolError } from "./types.js";

export type BrowserChannel = "chrome" | "msedge";

export interface CdpProbeResult {
  reachable: boolean;
  mode?: "channel" | "http";
  browser?: string;
  webSocketDebuggerUrl?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isBrowserChannel(value: string): value is BrowserChannel {
  const norm = value.trim().toLowerCase();
  return norm === "chrome" || norm === "msedge";
}

export function getChannelUserDataDir(
  channel: BrowserChannel,
  env: NodeJS.ProcessEnv = process.env
): string {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  if (channel === "msedge") {
    return path.join(localAppData, "Microsoft", "Edge", "User Data");
  }
  return path.join(localAppData, "Google", "Chrome", "User Data");
}

export function buildChannelDebuggingHint(channel: BrowserChannel): string {
  const inspectUrl =
    channel === "msedge" ? "edge://inspect/#remote-debugging" : "chrome://inspect/#remote-debugging";
  const label = channel === "msedge" ? "Edge" : "Chrome";
  return (
    `Open ${inspectUrl} in your regular ${label} browser, check "Allow remote debugging for this browser instance" (允许对此浏览器实例进行远程调试), then retry and click Allow on Chrome's prompt. ` +
    `(If you prefer a separate persistent profile that stays logged in after first sign-in instead of using your daily browser, set GEMINI_CDP_URL=http://127.0.0.1:9222 and run scripts/launch-chrome.cmd.)`
  );
}

function checkTcpPort(host: "127.0.0.1" | "::1", port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function probeChannelActivePort(
  channel: BrowserChannel,
  timeoutMs = 1500,
  userDataDirOverride?: string
): Promise<CdpProbeResult> {
  const userDataDir = userDataDirOverride ?? getChannelUserDataDir(channel);
  const activePortPath = path.join(userDataDir, "DevToolsActivePort");

  let contents: string;
  try {
    contents = fs.readFileSync(activePortPath, "utf8").trim();
  } catch {
    return { reachable: false, mode: "channel" };
  }

  if (!contents) {
    return { reachable: false, mode: "channel" };
  }

  const lines = contents.split(/\r?\n/);
  const port = Number.parseInt((lines[0] ?? "").trim(), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { reachable: false, mode: "channel" };
  }

  const wsPathRaw = (lines[1] ?? "").trim();
  const wsPath = wsPathRaw ? (wsPathRaw.startsWith("/") ? wsPathRaw : `/${wsPathRaw}`) : "/devtools/browser";

  let connectedHost: "127.0.0.1" | "::1" | null = null;
  if (await checkTcpPort("127.0.0.1", port, timeoutMs)) {
    connectedHost = "127.0.0.1";
  } else if (await checkTcpPort("::1", port, timeoutMs)) {
    connectedHost = "::1";
  }

  if (!connectedHost) {
    return { reachable: false, mode: "channel" };
  }

  const hostPart = connectedHost === "::1" ? "[::1]" : "127.0.0.1";
  return {
    reachable: true,
    mode: "channel",
    browser: channel,
    webSocketDebuggerUrl: `ws://${hostPart}:${port}${wsPath}`,
  };
}

export async function probeCdp(cdpUrl: string, timeoutMs = 1500): Promise<CdpProbeResult> {
  const trimmed = cdpUrl.trim();
  if (isBrowserChannel(trimmed)) {
    return probeChannelActivePort(trimmed.toLowerCase() as BrowserChannel, timeoutMs);
  }

  let versionUrl: string;
  try {
    const parsed = new URL(trimmed);
    versionUrl = new URL("/json/version", parsed.origin).toString();
  } catch {
    return { reachable: false, mode: "http" };
  }

  try {
    const res = await fetch(versionUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      return { reachable: false, mode: "http" };
    }
    const payload = (await res.json()) as {
      Browser?: string;
      webSocketDebuggerUrl?: string;
    };
    return {
      reachable: true,
      mode: "http",
      browser: payload.Browser,
      webSocketDebuggerUrl: payload.webSocketDebuggerUrl,
    };
  } catch {
    return { reachable: false, mode: "http" };
  }
}

export function findBrowserExecutable(browser: "chrome" | "edge" = "chrome"): string {
  const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const localAppData = process.env.LocalAppData ?? "";

  const candidates =
    browser === "edge"
      ? [
          path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
          localAppData ? path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") : "",
        ]
      : [
          path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
          localAppData ? path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
        ];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new McpToolError("CHROME_NOT_FOUND", `Could not find ${browser} executable in standard paths.`, {
    hint: `Install Google Chrome or run scripts/launch-chrome.cmd manually.`,
  });
}

export function openDailyBrowserWindow(browser: "chrome" | "edge", url: string): void {
  const exe = findBrowserExecutable(browser);
  const child = spawn(exe, ["--new-window", url], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
}

async function ensureChannelBrowserRunning(
  channel: BrowserChannel,
  userDataDirOverride?: string
): Promise<{ alreadyRunning: boolean; cdpUrl: string; browser?: string; mode: "channel" }> {
  const probe = await probeChannelActivePort(channel, 1500, userDataDirOverride);
  if (probe.reachable) {
    return {
      alreadyRunning: true,
      cdpUrl: channel,
      browser: probe.browser,
      mode: "channel",
    };
  }
  throw new McpToolError(
    "CDP_UNREACHABLE",
    `Daily ${channel} browser does not have remote debugging enabled yet.`,
    { hint: buildChannelDebuggingHint(channel) }
  );
}

async function launchHttpChromeLocked(
  config: AppConfig,
  effectiveEndpoint: string,
  port: string,
  options: { waitSeconds: number; browser?: "chrome" | "edge" }
): Promise<{ alreadyRunning: boolean; cdpUrl: string; browser?: string; mode: "http" }> {
  const recheck = await probeCdp(effectiveEndpoint, 1200);
  if (recheck.reachable) {
    return {
      alreadyRunning: true,
      cdpUrl: effectiveEndpoint,
      browser: recheck.browser,
      mode: "http",
    };
  }

  if (await checkTcpPort("127.0.0.1", Number(port), 500)) {
    throw new McpToolError(
      "CDP_UNREACHABLE",
      `Port ${port} on 127.0.0.1 is already in use by another process that does not serve HTTP CDP /json/version (for example, daily Chrome's chrome://inspect/#remote-debugging toggle).`,
      {
        hint: `Uncheck "Allow remote debugging for this browser instance" in daily Chrome to free port ${port}, or set GEMINI_CDP_URL to another port (such as http://127.0.0.1:9223), then retry.`,
      }
    );
  }
  const exe = findBrowserExecutable(options.browser ?? "chrome");
  fs.mkdirSync(config.chromeProfileDir, { recursive: true });

  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${config.chromeProfileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      config.baseUrl,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    }
  );
  child.unref();

  const deadline = Date.now() + Math.max(3, options.waitSeconds) * 1000;
  while (Date.now() < deadline) {
    const check = await probeCdp(effectiveEndpoint, 1200);
    if (check.reachable) {
      return {
        alreadyRunning: false,
        cdpUrl: effectiveEndpoint,
        browser: check.browser,
        mode: "http",
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  throw new McpToolError(
    "CDP_UNREACHABLE",
    `Launched ${options.browser ?? "chrome"} but CDP did not respond at ${effectiveEndpoint} within ${options.waitSeconds}s.`,
    {
      hint: "Check whether another process owns the port or run scripts/launch-chrome.cmd interactively.",
    }
  );
}

export async function ensureChromeRunning(
  config: AppConfig,
  options: {
    startIfNeeded: boolean;
    waitSeconds: number;
    browser?: "chrome" | "edge";
    userDataDirOverride?: string;
    logger?: Logger;
  }
): Promise<{ alreadyRunning: boolean; cdpUrl: string; browser?: string; mode: "channel" | "http" }> {
  const trimmed = config.cdpUrl.trim();
  const effectiveEndpoint: string = isBrowserChannel(trimmed)
    ? options.browser === "edge"
      ? "msedge"
      : trimmed.toLowerCase()
    : trimmed;

  if (isBrowserChannel(effectiveEndpoint)) {
    return ensureChannelBrowserRunning(
      effectiveEndpoint as BrowserChannel,
      options.userDataDirOverride
    );
  }

  const initial = await probeCdp(effectiveEndpoint);
  if (initial.reachable) {
    return {
      alreadyRunning: true,
      cdpUrl: effectiveEndpoint,
      browser: initial.browser,
      mode: "http",
    };
  }

  if (!options.startIfNeeded) {
    throw new McpToolError("CDP_UNREACHABLE", `Browser CDP endpoint is not reachable at ${effectiveEndpoint}.`, {
      hint: "Call gemini_open(start_if_needed=true) or launch scripts/launch-chrome.cmd.",
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(effectiveEndpoint);
  } catch {
    throw new McpToolError("INVALID_INPUT", `Invalid cdpUrl: ${effectiveEndpoint}`);
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new McpToolError(
      "INVALID_INPUT",
      `Cannot spawn a local browser for non-loopback CDP host: ${parsed.hostname}`
    );
  }

  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "9222");
  const gate = await acquireStartupGate({
    lockRoot: path.join(config.homeDir, "locks"),
    key: `port-${port}`,
    holdTimeoutMs: 15_000,
    waitTimeoutMs: Math.max(5_000, options.waitSeconds * 1000),
    onWarn: (message) => options.logger?.warn(message),
  });

  try {
    return await launchHttpChromeLocked(config, effectiveEndpoint, port, options);
  } finally {
    await gate.release();
  }
}
