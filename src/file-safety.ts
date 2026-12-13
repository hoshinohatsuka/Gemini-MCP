import fs from "node:fs";
import path from "node:path";
import { McpToolError } from "./types.js";

export const BINARY_SKIP_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".obj",
  ".o",
  ".a",
  ".lib",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".ico",
  ".mp3",
  ".wav",
  ".ogg",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".pyc",
  ".pyo",
  ".class",
  ".jar",
  ".war",
  ".asar",
  ".node",
]);

const SENSITIVE_ENV_ALLOWLIST = new Set([".env.example", ".env.sample", ".env.template"]);

const SENSITIVE_BINARY_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".sqlite",
  ".sqlite3",
  ".db",
]);

const EXT_TO_LANG: Record<string, string> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
  ".py": "python",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".cmd": "bat",
  ".bat": "bat",
  ".sh": "bash",
  ".zsh": "bash",
  ".json": "json",
  ".jsonc": "jsonc",
  ".md": "markdown",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".xml": "xml",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".sql": "sql",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".c": "c",
  ".h": "c",
  ".hpp": "cpp",
  ".rb": "ruby",
  ".php": "php",
  ".vue": "vue",
  ".svelte": "svelte",
};

export function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(childPath: string, parentPath: string): boolean {
  const child = normalizePathForCompare(childPath);
  const parent = normalizePathForCompare(parentPath);
  if (child === parent) return true;
  const parentWithSep = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(parentWithSep);
}

export function resolveAllowedRoots(allowedRoots: string[]): string[] {
  return allowedRoots.map((root) =>
    fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root)
  );
}

export function isInsideAllowedRoots(realPath: string, resolvedAllowedRoots: string[]): boolean {
  if (resolvedAllowedRoots.length === 0) return true;
  return resolvedAllowedRoots.some((resolvedRoot) => isPathInside(realPath, resolvedRoot));
}

export function assertAllowedByRoots(realPath: string, resolvedAllowedRoots: string[]): void {
  if (!isInsideAllowedRoots(realPath, resolvedAllowedRoots)) {
    throw new McpToolError(
      "PATH_OUT_OF_BOUNDS",
      `Path "${realPath}" is outside configured GEMINI_ALLOWED_ROOTS.`,
      {
        hint: "Add the workspace root to GEMINI_ALLOWED_ROOTS or pass files within allowed directories.",
      }
    );
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

export function isSensitiveFile(filePath: string, extraPatterns: string[] = []): boolean {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(base);
  const posixPath = filePath.replace(/\\/g, "/").toLowerCase();

  if ((base === ".env" || base.startsWith(".env.")) && !SENSITIVE_ENV_ALLOWLIST.has(base)) {
    return true;
  }
  if (base === ".npmrc" || base === ".pypirc") return true;
  if (SENSITIVE_BINARY_EXTENSIONS.has(ext)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i.test(base)) return true;
  if (/^(?:.*)?credentials(?:.*)?\.json$/i.test(base)) return true;
  if (/^(?:.*)?secrets?\.json$/i.test(base)) return true;

  for (const rawPattern of extraPatterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    const regex = globToRegExp(pattern);
    if (regex.test(base) || regex.test(posixPath)) return true;
  }

  return false;
}

export function containsNullBytes(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export function toPosixRelative(absPath: string, baseDir: string): string {
  const rel = path.relative(baseDir, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return absPath.replace(/\\/g, "/");
  }
  return rel.replace(/\\/g, "/");
}

export function safeFence(content: string): string {
  const matches = content.match(/`{3,}/g) ?? [];
  const maxLen = matches.reduce((max, m) => Math.max(max, m.length), 2);
  return "`".repeat(maxLen + 1);
}

export function inferLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile") return "makefile";
  return EXT_TO_LANG[path.extname(base)] ?? "";
}

export function addLineNumbers(content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const width = String(lines.length).length;
  return lines.map((line, idx) => `${String(idx + 1).padStart(width, " ")} | ${line}`).join("\n");
}

export function truncateUtf8ToBytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) {
    return { text, truncated: false };
  }
  const notice = `\n\n[TRUNCATED by Gemini-MCP: original size ${raw.length} bytes exceeded limit ${maxBytes} bytes]\n`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  let end = Math.max(0, maxBytes - noticeBytes);
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (end > 0 && (raw[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end === 0 && maxBytes < noticeBytes) {
    let fallbackEnd = maxBytes;
    while (fallbackEnd > 0 && (raw[fallbackEnd] & 0xc0) === 0x80) {
      fallbackEnd -= 1;
    }
    return {
      text: raw.subarray(0, fallbackEnd).toString("utf8"),
      truncated: true,
    };
  }
  const sliced = raw.subarray(0, end).toString("utf8");
  return {
    text: `${sliced}${notice}`,
    truncated: true,
  };
}
