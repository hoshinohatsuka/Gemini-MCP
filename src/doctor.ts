// Diagnostic doctor CLI adapted in part from keli-wen/cospan@2b8b89c:src/cli/admin.mjs (MIT, Copyright (c) 2026 Keli Wen).
// Defaults to zero-token offline/lightweight checks (--check); --ping explicitly performs a live CdpDriver readiness check.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpDriver } from "./cdp-driver.js";
import { createLogger, ensureRuntimeDirs, loadConfig } from "./config.js";
import { listRecentJobs } from "./job-store.js";
import {
  buildChannelDebuggingHint,
  findBrowserExecutable,
  isBrowserChannel,
  probeCdp,
  probeChannelActivePort,
} from "./launcher.js";
import { AppConfig, ConfigLayerInfo, ConfigProvenanceEntry, JobSummary } from "./types.js";

export interface DoctorOptions {
  check: boolean;
  ping: boolean;
  json: boolean;
  help: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface DoctorReport {
  ok: boolean;
  mode: "check" | "ping";
  config: {
    ok: boolean;
    source?: string;
    cdp_url?: string;
    base_url?: string;
    allow_task_mode?: boolean;
    default_model?: string;
    default_thinking_level?: string;
    home_dir?: string;
    layers?: ConfigLayerInfo[];
    provenance?: ConfigProvenanceEntry[];
    error?: string;
  };
  runtime_dirs: {
    ok: boolean;
    writable: boolean;
    runs_dir?: string;
    logs_dir?: string;
    probe_dir?: string;
    error?: string;
  };
  browsers: {
    chrome: string | null;
    edge: string | null;
  };
  cdp: {
    probed: boolean;
    reachable: boolean;
    mode: "channel" | "http" | "unknown";
    detail: string;
    hint?: string;
  };
  jobs: {
    recent_count: number;
    recent: JobSummary[];
  };
  live_ping?: {
    ok: boolean;
    cdp_reachable: boolean;
    gemini_tab_found: boolean;
    logged_in: boolean;
    needs_user_action?: string;
    url?: string;
    error?: string;
  };
}

export function parseDoctorArgs(argv: string[]): DoctorOptions {
  const opts: DoctorOptions = {
    check: true,
    ping: false,
    json: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--ping") {
      opts.ping = true;
      opts.check = false;
    } else if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    }
  }
  return opts;
}

function checkDirWritable(dirPath: string): void {
  const probeFile = path.join(dirPath, `.doctor-write-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(probeFile, "ok", "utf8");
  fs.rmSync(probeFile, { force: true });
}

function checkRuntimeDirs(config: AppConfig): DoctorReport["runtime_dirs"] {
  try {
    const dirs = ensureRuntimeDirs(config.homeDir);
    checkDirWritable(dirs.runsDir);
    checkDirWritable(dirs.logsDir);
    return {
      ok: true,
      writable: true,
      runs_dir: dirs.runsDir,
      logs_dir: dirs.logsDir,
      probe_dir: dirs.probeDir,
    };
  } catch (err) {
    return {
      ok: false,
      writable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function probeCdpLightweight(config: AppConfig): Promise<DoctorReport["cdp"]> {
  if (isBrowserChannel(config.cdpUrl)) {
    const active = await probeChannelActivePort(config.cdpUrl);
    return active.reachable
      ? {
          probed: true,
          reachable: true,
          mode: "channel",
          detail: `DevToolsActivePort listening (${active.webSocketDebuggerUrl ?? "ws"})`,
        }
      : {
          probed: true,
          reachable: false,
          mode: "channel",
          detail: `DevToolsActivePort unreachable for channel "${config.cdpUrl}"`,
          hint: buildChannelDebuggingHint(config.cdpUrl),
        };
  }

  const probe = await probeCdp(config.cdpUrl);
  if (probe.reachable) {
    return {
      probed: true,
      reachable: true,
      mode: "http",
      detail: `CDP HTTP ready (${probe.browser ?? "Chromium"})`,
    };
  }
  return {
    probed: true,
    reachable: false,
    mode: "http",
    detail: `CDP endpoint ${config.cdpUrl} is not listening`,
    hint: "Run gemini_open(start_if_needed=true) or scripts/launch-chrome.cmd to open persistent Chrome on port 9222.",
  };
}

async function runLivePing(config: AppConfig): Promise<DoctorReport["live_ping"]> {
  const logger = createLogger(config.homeDir);
  const driver = new CdpDriver(config, logger);
  try {
    const status = await driver.getStatus();
    return {
      ok: status.ok,
      cdp_reachable: status.cdp_reachable,
      gemini_tab_found: status.gemini_tab_found,
      logged_in: status.logged_in,
      ...(status.needs_user_action ? { needs_user_action: status.needs_user_action } : {}),
      ...(status.url ? { url: status.url } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      cdp_reachable: false,
      gemini_tab_found: false,
      logged_in: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await driver.close().catch(() => {});
  }
}

export async function runDoctor(options: Partial<DoctorOptions> = {}): Promise<DoctorReport> {
  const mode: "check" | "ping" = options.ping ? "ping" : "check";
  const browsers = {
    chrome: findBrowserExecutable("chrome"),
    edge: findBrowserExecutable("edge"),
  };

  let config: AppConfig;
  try {
    config = loadConfig(options.env ?? process.env);
  } catch (err) {
    return {
      ok: false,
      mode,
      config: { ok: false, error: err instanceof Error ? err.message : String(err) },
      runtime_dirs: { ok: false, writable: false },
      browsers,
      cdp: { probed: false, reachable: false, mode: "unknown", detail: "Skipped due to config error" },
      jobs: { recent_count: 0, recent: [] },
    };
  }

  const runtimeDirs = checkRuntimeDirs(config);
  const cdp = await probeCdpLightweight(config);
  const recent = runtimeDirs.runs_dir ? await listRecentJobs(runtimeDirs.runs_dir, 5) : [];

  const livePing = mode === "ping" ? await runLivePing(config) : undefined;
  const pingOk = livePing ? livePing.cdp_reachable && !livePing.error : true;

  return {
    ok: runtimeDirs.ok && pingOk,
    mode,
    config: {
      ok: true,
      source: config.configSource,
      cdp_url: config.cdpUrl,
      base_url: config.baseUrl,
      allow_task_mode: config.allowTaskMode,
      ...(config.defaultModel ? { default_model: config.defaultModel } : {}),
      ...(config.defaultThinkingLevel
        ? { default_thinking_level: config.defaultThinkingLevel }
        : {}),
      home_dir: config.homeDir,
      layers: config.configLayers,
      provenance: config.configProvenance,
    },
    runtime_dirs: runtimeDirs,
    browsers,
    cdp,
    jobs: {
      recent_count: recent.length,
      recent,
    },
    ...(livePing ? { live_ping: livePing } : {}),
  };
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = [
    `Gemini-MCP Doctor (${report.mode}) — ${report.ok ? "OK" : "FAIL"}`,
    `Config: ${report.config.ok ? report.config.source : `ERROR: ${report.config.error}`}`,
  ];
  if (report.config.cdp_url) {
    lines.push(
      `CDP URL: ${report.config.cdp_url} (allowTaskMode=${String(report.config.allow_task_mode)}, defaultModel=${report.config.default_model ?? "auto"}, defaultThinking=${report.config.default_thinking_level ?? "default"})`
    );
  }
  lines.push(
    `Runtime dirs: ${report.runtime_dirs.ok ? report.runtime_dirs.runs_dir : `ERROR: ${report.runtime_dirs.error}`}`
  );
  lines.push(
    `Browsers: chrome=${report.browsers.chrome ?? "not found"}, edge=${report.browsers.edge ?? "not found"}`
  );
  lines.push(`CDP probe: ${report.cdp.reachable ? "reachable" : "offline"} — ${report.cdp.detail}`);
  if (report.cdp.hint) lines.push(`Hint: ${report.cdp.hint}`);
  lines.push(`Recent jobs (${report.jobs.recent_count}): ${report.jobs.recent.map((j) => `${j.job_id}[${j.status}]`).join(", ") || "none"}`);
  if (report.live_ping) {
    lines.push(
      `Live ping: ok=${String(report.live_ping.ok)}, tab=${String(report.live_ping.gemini_tab_found)}, logged_in=${String(report.live_ping.logged_in)}${report.live_ping.error ? `, error=${report.live_ping.error}` : ""}`
    );
  }
  return lines.join("\n");
}

function printDoctorHelp(): void {
  process.stdout.write(
    [
      "Usage: gemini-mcp doctor [--check] [--ping] [--json]",
      "",
      "  --check   Zero-token local config, runtime, browser, and lightweight CDP check (default)",
      "  --ping    Also run live CdpDriver.getStatus() check against browser",
      "  --json    Emit machine-readable JSON",
    ].join("\n") + "\n"
  );
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const opts = parseDoctorArgs(process.argv.slice(2));
  if (opts.help) {
    printDoctorHelp();
    process.exit(0);
  }
  const report = await runDoctor(opts);
  process.stdout.write(
    opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatDoctorText(report)}\n`
  );
  process.exitCode = report.ok ? 0 : 1;
}
