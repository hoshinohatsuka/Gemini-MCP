import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeThinkingLevel } from "./mode-guard.js";
import {
  AppConfig,
  ConfigLayerInfo,
  ConfigProvenanceEntry,
  Logger,
  ThinkingLevel,
} from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T extends Record<string, unknown>>(
  base: T,
  override: Record<string, unknown>
): T {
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

function readJsonObjectFile(filePath: string, layerLabel: string): Record<string, unknown> {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read ${layerLabel} config at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Malformed JSON in ${layerLabel} config (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid ${layerLabel} config (${filePath}): top-level value must be a JSON object.`);
  }
  return parsed;
}

const TRACKED_LIMIT_KEYS = [
  "maxQueueSize",
  "defaultWaitSeconds",
  "responseTimeoutSeconds",
  "stableSeconds",
  "minIntervalSeconds",
  "maxJobsPerHour",
  "maxRetainedRuns",
  "maxInlineResponseBytes",
];

function recordObjectProvenance(
  provenance: Map<string, ConfigProvenanceEntry>,
  layer: Record<string, unknown>,
  source: ConfigProvenanceEntry["source"],
  filePath?: string
): void {
  const meta = filePath ? { path: filePath } : {};
  for (const key of [
    "cdpUrl",
    "baseUrl",
    "allowTaskMode",
    "defaultModel",
    "defaultThinkingLevel",
  ]) {
    if (layer[key] !== undefined) {
      provenance.set(key, { key, value: layer[key], source, ...meta });
    }
  }
  if (isPlainObject(layer.limits)) {
    for (const key of TRACKED_LIMIT_KEYS) {
      if (layer.limits[key] !== undefined) {
        const fullKey = `limits.${key}`;
        provenance.set(fullKey, { key: fullKey, value: layer.limits[key], source, ...meta });
      }
    }
  }
  for (const section of ["upload", "selectors"]) {
    if (layer[section] !== undefined) {
      provenance.set(section, { key: section, value: source, source, ...meta });
    }
  }
}

function mergeFileLayerIfPresent(params: {
  name: "user" | "explicit";
  filePath?: string;
  mustExist: boolean;
  merged: Record<string, unknown>;
  configSource: string;
  layers: ConfigLayerInfo[];
  provenance: Map<string, ConfigProvenanceEntry>;
}): { merged: Record<string, unknown>; configSource: string } {
  const { name, filePath, mustExist, merged, configSource, layers, provenance } = params;
  if (!filePath) {
    layers.push({ name, loaded: false });
    return { merged, configSource };
  }
  if (!fs.existsSync(filePath)) {
    if (mustExist) {
      throw new Error(`GEMINI_CONFIG_PATH does not exist: ${filePath}`);
    }
    layers.push({ name, path: filePath, loaded: false });
    return { merged, configSource };
  }
  const raw = readJsonObjectFile(filePath, name);
  recordObjectProvenance(provenance, raw, name, filePath);
  layers.push({ name, path: filePath, loaded: true, keys: Object.keys(raw) });
  return { merged: deepMerge(merged, raw), configSource: filePath };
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

function resolveEnvKeys(overrideEnv: NodeJS.ProcessEnv): string[] {
  return [
    "GEMINI_CONFIG_PATH",
    "GEMINI_MCP_HOME",
    "GEMINI_CHROME_PROFILE",
    "GEMINI_CDP_URL",
    "GEMINI_BASE_URL",
    "GEMINI_ALLOW_TASK_MODE",
    "GEMINI_DEFAULT_MODEL",
    "GEMINI_DEFAULT_THINKING_LEVEL",
    "GEMINI_ALLOWED_ROOTS",
  ].filter((k) => Boolean(overrideEnv[k]?.trim()));
}

function resolveDefaultModelSetting(
  mergedValue: unknown,
  overrideEnv: NodeJS.ProcessEnv
): string | undefined {
  const envModel = overrideEnv.GEMINI_DEFAULT_MODEL?.trim();
  const rawModel =
    envModel !== undefined
      ? envModel
      : typeof mergedValue === "string"
        ? mergedValue.trim()
        : "Neon";
  return !rawModel || rawModel.toLowerCase() === "default" ? undefined : rawModel;
}

function applyEnvSettings(
  overrideEnv: NodeJS.ProcessEnv,
  merged: Record<string, unknown>,
  provenance: Map<string, ConfigProvenanceEntry>
): {
  homeDir: string;
  chromeProfileDir: string;
  cdpUrl: string;
  baseUrl: string;
  allowTaskMode: boolean;
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  allowedRoots: string[];
} {
  const homeDir = path.resolve(
    overrideEnv.GEMINI_MCP_HOME?.trim() || path.join(os.homedir(), ".gemini-mcp")
  );
  const chromeProfileDir = path.resolve(
    overrideEnv.GEMINI_CHROME_PROFILE?.trim() ||
      path.join(overrideEnv.LOCALAPPDATA ?? os.homedir(), "Gemini-MCP", "chrome-profile")
  );
  const cdpUrl = overrideEnv.GEMINI_CDP_URL?.trim() || String(merged.cdpUrl ?? "http://127.0.0.1:9222");
  const baseUrl =
    overrideEnv.GEMINI_BASE_URL?.trim() || String(merged.baseUrl ?? "https://gemini.google.com/app");
  const allowTaskMode = parseAllowTaskMode(merged.allowTaskMode, overrideEnv);
  const defaultModel = resolveDefaultModelSetting(merged.defaultModel, overrideEnv);
  const rawThinking =
    overrideEnv.GEMINI_DEFAULT_THINKING_LEVEL?.trim() || merged.defaultThinkingLevel || "high";
  const defaultThinkingLevel = normalizeThinkingLevel(rawThinking) ?? "high";
  const allowedRoots = parseAllowedRoots(overrideEnv.GEMINI_ALLOWED_ROOTS);

  const envEntries: Array<[string, unknown, string, "builtin"?]> = [
    ["cdpUrl", cdpUrl, "GEMINI_CDP_URL"],
    ["baseUrl", baseUrl, "GEMINI_BASE_URL"],
    ["allowTaskMode", allowTaskMode, "GEMINI_ALLOW_TASK_MODE"],
    ["defaultModel", defaultModel, "GEMINI_DEFAULT_MODEL"],
    ["defaultThinkingLevel", defaultThinkingLevel, "GEMINI_DEFAULT_THINKING_LEVEL"],
    ["homeDir", homeDir, "GEMINI_MCP_HOME", "builtin"],
    ["chromeProfileDir", chromeProfileDir, "GEMINI_CHROME_PROFILE", "builtin"],
    ["allowedRoots", allowedRoots, "GEMINI_ALLOWED_ROOTS"],
  ];
  for (const [key, value, envName, fallbackSource] of envEntries) {
    if (overrideEnv[envName]?.trim()) {
      provenance.set(key, { key, value, source: "env", path: envName });
    } else if (fallbackSource) {
      provenance.set(key, { key, value, source: fallbackSource });
    }
  }

  return {
    homeDir,
    chromeProfileDir,
    cdpUrl,
    baseUrl,
    allowTaskMode,
    defaultModel,
    defaultThinkingLevel,
    allowedRoots,
  };
}

export function loadConfig(overrideEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  const envHome = overrideEnv.GEMINI_MCP_HOME?.trim();
  const homeDir = path.resolve(envHome || path.join(os.homedir(), ".gemini-mcp"));
  const provenance = new Map<string, ConfigProvenanceEntry>();
  const defaultConfigPath = resolveDefaultConfigPath();
  const rawDefault = readJsonObjectFile(defaultConfigPath, "builtin");
  recordObjectProvenance(provenance, rawDefault, "builtin", defaultConfigPath);

  const layers: ConfigLayerInfo[] = [
    { name: "builtin", path: defaultConfigPath, loaded: true, keys: Object.keys(rawDefault) },
  ];

  const afterUser = mergeFileLayerIfPresent({
    name: "user",
    filePath: path.join(homeDir, "config.json"),
    mustExist: false,
    merged: rawDefault,
    configSource: defaultConfigPath,
    layers,
    provenance,
  });

  const customPath = overrideEnv.GEMINI_CONFIG_PATH?.trim();
  const afterExplicit = mergeFileLayerIfPresent({
    name: "explicit",
    filePath: customPath ? path.resolve(customPath) : undefined,
    mustExist: Boolean(customPath),
    merged: afterUser.merged,
    configSource: afterUser.configSource,
    layers,
    provenance,
  });

  const envKeys = resolveEnvKeys(overrideEnv);
  layers.push({ name: "env", loaded: envKeys.length > 0, keys: envKeys });
  const effective = applyEnvSettings(overrideEnv, afterExplicit.merged, provenance);

  return {
    ...effective,
    configSource: afterExplicit.configSource,
    configLayers: layers,
    configProvenance: Array.from(provenance.values()),
    limits: afterExplicit.merged.limits as AppConfig["limits"],
    upload: afterExplicit.merged.upload as AppConfig["upload"],
    selectors: afterExplicit.merged.selectors as AppConfig["selectors"],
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

  const write = (
    level: "INFO" | "WARN" | "ERROR",
    message: string,
    meta?: Record<string, unknown>
  ) => {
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
