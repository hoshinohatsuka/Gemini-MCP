import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppConfig, Logger } from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
  const result: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(val)) {
      result[key] = deepMerge(existing, val);
    } else {
      result[key] = val;
    }
  }
  return result as T;
}

function resolveDefaultConfigPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "config", "default.json"),
    path.resolve(here, "..", "config", "default.json"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not locate config/default.json in: ${candidates.join(", ")}`);
}

export function ensureRuntimeDirs(homeDir: string): {
  runsDir: string;
  logsDir: string;
  probeDir: string;
} {
  const runsDir = path.join(homeDir, "runs");
  const logsDir = path.join(homeDir, "logs");
  const probeDir = path.join(homeDir, "probe");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(probeDir, { recursive: true });
  return { runsDir, logsDir, probeDir };
}

function parseAllowTaskMode(
  mergedValue: unknown,
  overrideEnv: NodeJS.ProcessEnv
): boolean {
  const envAllowTask = overrideEnv.GEMINI_ALLOW_TASK_MODE?.trim().toLowerCase();
  if (envAllowTask === "false" || envAllowTask === "0") return false;
  if (envAllowTask === "true" || envAllowTask === "1") return true;
  return Boolean(mergedValue ?? true);
}

function parseAllowedRoots(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return [];
  return trimmed
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
}

export function loadConfig(overrideEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  const defaultConfigPath = resolveDefaultConfigPath();
  const rawDefault = JSON.parse(fs.readFileSync(defaultConfigPath, "utf8")) as Record<string, unknown>;

  let configSource = defaultConfigPath;
  let merged = rawDefault;

  const customPath = overrideEnv.GEMINI_CONFIG_PATH?.trim();
  if (customPath) {
    const resolvedCustom = path.resolve(customPath);
    if (!fs.existsSync(resolvedCustom)) {
      throw new Error(`GEMINI_CONFIG_PATH does not exist: ${resolvedCustom}`);
    }
    const rawCustom = JSON.parse(fs.readFileSync(resolvedCustom, "utf8")) as Record<string, unknown>;
    merged = deepMerge(merged, rawCustom);
    configSource = resolvedCustom;
  }

  const homeDir = path.resolve(
    overrideEnv.GEMINI_MCP_HOME?.trim() || path.join(os.homedir(), ".gemini-mcp")
  );
  const chromeProfileDir = path.resolve(
    overrideEnv.GEMINI_CHROME_PROFILE?.trim() ||
      path.join(overrideEnv.LOCALAPPDATA ?? os.homedir(), "Gemini-MCP", "chrome-profile")
  );

  return {
    cdpUrl: overrideEnv.GEMINI_CDP_URL?.trim() || String(merged.cdpUrl ?? "http://127.0.0.1:9222"),
    baseUrl:
      overrideEnv.GEMINI_BASE_URL?.trim() || String(merged.baseUrl ?? "https://gemini.google.com/app"),
    allowTaskMode: parseAllowTaskMode(merged.allowTaskMode, overrideEnv),
    homeDir,
    chromeProfileDir,
    allowedRoots: parseAllowedRoots(overrideEnv.GEMINI_ALLOWED_ROOTS),
    configSource,
    limits: merged.limits as AppConfig["limits"],
    upload: merged.upload as AppConfig["upload"],
    selectors: merged.selectors as AppConfig["selectors"],
  };
}

export function createLogger(homeDir: string): Logger {
  const logsDir = path.join(homeDir, "logs");
  try {
    fs.mkdirSync(logsDir, { recursive: true });
  } catch {
    // Best-effort only; stderr remains primary.
  }
  const logFile = path.join(logsDir, "server.log");

  const write = (level: "INFO" | "WARN" | "ERROR", message: string, meta?: Record<string, unknown>) => {
    const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    const line = `[${new Date().toISOString()}] [${level}] ${message}${suffix}\n`;
    process.stderr.write(line);
    try {
      fs.appendFileSync(logFile, line, "utf8");
    } catch {
      // Never throw on log file errors.
    }
  };

  return {
    info: (message, meta) => write("INFO", message, meta),
    warn: (message, meta) => write("WARN", message, meta),
    error: (message, meta) => write("ERROR", message, meta),
  };
}
