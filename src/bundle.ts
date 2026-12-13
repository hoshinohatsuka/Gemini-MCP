import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AppConfig,
  FileManifestEntry,
  McpToolError,
  PreparedUpload,
  SkippedFileEntry,
  UploadStrategy,
} from "./types.js";

const BINARY_SKIP_EXTENSIONS = new Set([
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

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const child = normalizePathForCompare(childPath);
  const parent = normalizePathForCompare(parentPath);
  if (child === parent) return true;
  const parentWithSep = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(parentWithSep);
}

function resolveAllowedRoots(allowedRoots: string[]): string[] {
  return allowedRoots.map((root) =>
    fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root)
  );
}

function isInsideAllowedRoots(realPath: string, resolvedAllowedRoots: string[]): boolean {
  if (resolvedAllowedRoots.length === 0) return true;
  return resolvedAllowedRoots.some((resolvedRoot) => isPathInside(realPath, resolvedRoot));
}

function assertAllowedByRoots(realPath: string, resolvedAllowedRoots: string[]): void {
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
  if (base === ".npmrc" || base === ".pypirc") {
    return true;
  }
  if (SENSITIVE_BINARY_EXTENSIONS.has(ext)) {
    return true;
  }
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i.test(base)) {
    return true;
  }
  if (/^(?:.*)?credentials(?:.*)?\.json$/i.test(base)) {
    return true;
  }
  if (/^(?:.*)?secrets?\.json$/i.test(base)) {
    return true;
  }

  for (const rawPattern of extraPatterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    const regex = globToRegExp(pattern);
    if (regex.test(base) || regex.test(posixPath)) {
      return true;
    }
  }

  return false;
}

function containsNullBytes(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function toPosixRelative(absPath: string, baseDir: string): string {
  const rel = path.relative(baseDir, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return absPath.replace(/\\/g, "/");
  }
  return rel.replace(/\\/g, "/");
}

function safeFence(content: string): string {
  const matches = content.match(/`{3,}/g) ?? [];
  const maxLen = matches.reduce((max, m) => Math.max(max, m.length), 2);
  return "`".repeat(maxLen + 1);
}

function inferLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile") return "makefile";
  return EXT_TO_LANG[path.extname(base)] ?? "";
}

function addLineNumbers(content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const width = String(lines.length).length;
  return lines.map((line, idx) => `${String(idx + 1).padStart(width, " ")} | ${line}`).join("\n");
}

function truncateUtf8ToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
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

interface TreeNode {
  children: Map<string, TreeNode>;
  isFile: boolean;
}

function renderAsciiTree(paths: string[]): string {
  const root: TreeNode = { children: new Map(), isFile: false };
  for (const p of paths) {
    const parts = p.split("/").filter(Boolean);
    let curr = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let next = curr.children.get(part);
      if (!next) {
        next = { children: new Map(), isFile: i === parts.length - 1 };
        curr.children.set(part, next);
      }
      curr = next;
    }
  }

  const lines: string[] = ["."];
  const walk = (node: TreeNode, prefix: string) => {
    const entries = Array.from(node.children.entries()).sort(([a], [b]) => a.localeCompare(b));
    entries.forEach(([name, child], idx) => {
      const isLast = idx === entries.length - 1;
      lines.push(`${prefix}${isLast ? "└── " : "├── "}${name}`);
      if (child.children.size > 0) {
        walk(child, `${prefix}${isLast ? "    " : "│   "}`);
      }
    });
  };
  walk(root, "");
  return lines.join("\n");
}

interface CandidateFile {
  absPath: string;
  realPath: string;
  displayPath: string;
  source: "explicit" | "directory";
}

interface ProcessedFile {
  kind: "media" | "text";
  manifest: FileManifestEntry;
  textContent?: string;
}

export function prepareUploads(options: {
  files?: string[];
  directories?: string[];
  baseDir?: string;
  strategy: UploadStrategy;
  includeLineNumbers: boolean;
  truncateLargeFiles: boolean;
  artifactDir: string;
  config: AppConfig;
  extraBudgetBytes?: number;
}): PreparedUpload {
  const rawFiles = options.files ?? [];
  const rawDirs = options.directories ?? [];
  const baseDir = path.resolve(options.baseDir ?? process.cwd());
  const hasExplicitBaseDir = Boolean(options.baseDir);
  const baseRealPath = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir;
  const resolvedAllowedRoots = resolveAllowedRoots(options.config.allowedRoots);
  const skipDirSet = new Set(options.config.upload.skipDirectories.map((d) => d.toLowerCase()));
  const mediaExtSet = new Set(options.config.upload.nativeMediaExtensions.map((e) => e.toLowerCase()));
  const friendlyTextExtSet = new Set(
    options.config.upload.nativeFriendlyTextExtensions.map((e) => e.toLowerCase())
  );

  const candidates: CandidateFile[] = [];
  const seenRealPaths = new Set<string>();
  const skippedFiles: SkippedFileEntry[] = [];
  const warnings: string[] = [];

  const resolveInputPath = (rawPath: string): { abs: string; real: string } => {
    if (rawPath.includes("\0")) {
      throw new McpToolError("INVALID_INPUT", `Path contains null byte: ${rawPath}`);
    }
    const isRel = !path.isAbsolute(rawPath);
    const resolved = path.resolve(baseDir, rawPath);
    if (hasExplicitBaseDir && isRel && !isPathInside(resolved, baseDir)) {
      throw new McpToolError(
        "PATH_OUT_OF_BOUNDS",
        `Relative path "${rawPath}" escapes base_dir "${baseDir}".`
      );
    }
    if (!fs.existsSync(resolved)) {
      throw new McpToolError("INVALID_INPUT", `Path does not exist: ${resolved}`);
    }
    const real = fs.realpathSync(resolved);
    assertAllowedByRoots(real, resolvedAllowedRoots);
    return { abs: resolved, real };
  };

  for (const rawFile of rawFiles) {
    const { abs, real } = resolveInputPath(rawFile);
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      throw new McpToolError("INVALID_INPUT", `Expected regular file, got non-file: ${abs}`);
    }
    if (isSensitiveFile(abs, options.config.upload.extraSensitivePatterns)) {
      throw new McpToolError(
        "SENSITIVE_FILE_BLOCKED",
        `Refusing to upload sensitive file: ${abs}`,
        {
          hint: "Remove sensitive credential/key/.env files from the files list.",
        }
      );
    }
    const normReal = normalizePathForCompare(real);
    if (seenRealPaths.has(normReal)) continue;
    seenRealPaths.add(normReal);
    candidates.push({
      absPath: abs,
      realPath: real,
      displayPath: toPosixRelative(abs, baseDir),
      source: "explicit",
    });
  }

  for (const rawDir of rawDirs) {
    const { abs, real } = resolveInputPath(rawDir);
    const dirStat = fs.statSync(real);
    if (!dirStat.isDirectory()) {
      throw new McpToolError("INVALID_INPUT", `Expected directory, got non-directory: ${abs}`);
    }

    const visitedDirs = new Set<string>();
    const walkDir = (currentAbs: string, currentReal: string) => {
      const normDir = normalizePathForCompare(currentReal);
      if (visitedDirs.has(normDir)) return;
      visitedDirs.add(normDir);

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentAbs, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name)
        );
      } catch {
        skippedFiles.push({ path: toPosixRelative(currentAbs, baseDir), reason: "skipped_unreadable" });
        return;
      }

      for (const entry of entries) {
        const entryAbs = path.join(currentAbs, entry.name);
        if (entry.isDirectory()) {
          if (skipDirSet.has(entry.name.toLowerCase())) continue;
          let entryReal: string;
          try {
            entryReal = fs.realpathSync(entryAbs);
          } catch {
            skippedFiles.push({ path: toPosixRelative(entryAbs, baseDir), reason: "skipped_unreadable" });
            continue;
          }
          if (!isInsideAllowedRoots(entryReal, resolvedAllowedRoots)) {
            skippedFiles.push({ path: toPosixRelative(entryAbs, baseDir), reason: "skipped_out_of_bounds" });
            continue;
          }
          if (hasExplicitBaseDir && !isPathInside(entryReal, baseRealPath)) {
            skippedFiles.push({ path: toPosixRelative(entryAbs, baseDir), reason: "skipped_out_of_bounds" });
            continue;
          }
          walkDir(entryAbs, entryReal);
          continue;
        }

        let entryReal: string;
        let entryStat: fs.Stats;
        try {
          entryReal = fs.realpathSync(entryAbs);
          entryStat = fs.statSync(entryReal);
        } catch {
          skippedFiles.push({ path: toPosixRelative(entryAbs, baseDir), reason: "skipped_unreadable" });
          continue;
        }

        if (entryStat.isDirectory()) {
          if (skipDirSet.has(entry.name.toLowerCase())) continue;
          if (!isInsideAllowedRoots(entryReal, resolvedAllowedRoots)) {
            skippedFiles.push({ path: toPosixRelative(entryAbs, baseDir), reason: "skipped_out_of_bounds" });
            continue;
          }
          if (hasExplicitBaseDir && !isPathInside(entryReal, baseRealPath)) {
            skippedFiles.push({ path: toPosixRelative(entryAbs, baseDir), reason: "skipped_out_of_bounds" });
            continue;
          }
          walkDir(entryAbs, entryReal);
          continue;
        }

        if (!entryStat.isFile()) continue;

        const display = toPosixRelative(entryAbs, baseDir);
        if (!isInsideAllowedRoots(entryReal, resolvedAllowedRoots)) {
          skippedFiles.push({ path: display, reason: "skipped_out_of_bounds" });
          continue;
        }

        if (isSensitiveFile(entryAbs, options.config.upload.extraSensitivePatterns)) {
          skippedFiles.push({ path: display, reason: "skipped_sensitive" });
          continue;
        }

        const normReal = normalizePathForCompare(entryReal);
        if (seenRealPaths.has(normReal)) continue;
        seenRealPaths.add(normReal);
        candidates.push({
          absPath: entryAbs,
          realPath: entryReal,
          displayPath: display,
          source: "directory",
        });
      }
    };

    walkDir(abs, real);
  }

  if (candidates.length === 0) {
    return {
      files: [],
      skipped_files: skippedFiles,
      warnings,
      upload_summary: {
        strategy_used: "none",
        attached_paths: [],
        source_file_count: 0,
        total_bytes: 0,
        deduplicated_count: 0,
      },
      attached_paths: [],
    };
  }

  const processed: ProcessedFile[] = [];
  const seenHashes = new Map<string, string>();
  let deduplicatedCount = 0;

  for (const cand of candidates) {
    const ext = path.extname(cand.absPath).toLowerCase();
    const rawBuffer = fs.readFileSync(cand.realPath);
    const sha256 = crypto.createHash("sha256").update(rawBuffer).digest("hex");

    const existingPath = seenHashes.get(sha256);
    if (existingPath) {
      deduplicatedCount += 1;
      skippedFiles.push({
        path: cand.displayPath,
        reason: `duplicate_of:${existingPath}`,
      });
      continue;
    }

    if (mediaExtSet.has(ext)) {
      seenHashes.set(sha256, cand.displayPath);
      processed.push({
        kind: "media",
        manifest: {
          path: cand.displayPath,
          absolute_path: cand.realPath,
          bytes: rawBuffer.length,
          sha256,
          delivery: "native",
        },
      });
      continue;
    }

    if (BINARY_SKIP_EXTENSIONS.has(ext) || containsNullBytes(rawBuffer)) {
      if (cand.source === "explicit") {
        throw new McpToolError(
          "INVALID_INPUT",
          `Unsupported binary file cannot be sent as text context: ${cand.absPath}`,
          {
            hint: "Only UTF-8 text/code files and configured media extensions (.png/.jpg/.jpeg/.webp/.gif/.pdf) are supported.",
          }
        );
      }
      skippedFiles.push({ path: cand.displayPath, reason: "skipped_binary" });
      continue;
    }

    seenHashes.set(sha256, cand.displayPath);
    let textContent = rawBuffer.toString("utf8");
    let effectiveBytes = rawBuffer.length;
    let truncated = false;

    if (
      options.truncateLargeFiles &&
      effectiveBytes > options.config.limits.maxSingleTextFileBytes
    ) {
      const cut = truncateUtf8ToBytes(
        textContent,
        options.config.limits.maxSingleTextFileBytes
      );
      textContent = cut.text;
      effectiveBytes = Buffer.byteLength(textContent, "utf8");
      truncated = true;
      warnings.push(
        `Truncated oversized file "${cand.displayPath}" from ${rawBuffer.length} to ${effectiveBytes} bytes.`
      );
    }

    const lines = textContent.length === 0 ? 0 : textContent.replace(/\r\n/g, "\n").split("\n").length;
    processed.push({
      kind: "text",
      textContent,
      manifest: {
        path: cand.displayPath,
        absolute_path: cand.realPath,
        bytes: effectiveBytes,
        lines,
        sha256,
        delivery: "native",
        ...(truncated ? { truncated: true } : {}),
      },
    });
  }

  const limits = options.config.limits;
  if (processed.length > limits.maxTotalFiles) {
    throw new McpToolError(
      "FILES_TOO_LARGE",
      `Selected ${processed.length} files, exceeding maxTotalFiles limit (${limits.maxTotalFiles}).`,
      {
        hint: "Narrow down files/directories to the most relevant subset.",
      }
    );
  }

  const oversizedSingle = processed
    .filter((f) => f.kind === "text" && f.manifest.bytes > limits.maxSingleTextFileBytes)
    .sort((a, b) => b.manifest.bytes - a.manifest.bytes);

  const totalFileBytes = processed.reduce((sum, f) => sum + f.manifest.bytes, 0);
  const totalBytesWithExtra = totalFileBytes + (options.extraBudgetBytes ?? 0);

  if (oversizedSingle.length > 0 || totalBytesWithExtra > limits.maxTotalBytes) {
    const largest = processed
      .slice()
      .sort((a, b) => b.manifest.bytes - a.manifest.bytes)
      .slice(0, 10)
      .map((f) => `${f.manifest.path} (${f.manifest.bytes} bytes)`);

    const reasonParts: string[] = [];
    if (oversizedSingle.length > 0) {
      reasonParts.push(
        `${oversizedSingle.length} text file(s) exceed maxSingleTextFileBytes (${limits.maxSingleTextFileBytes})`
      );
    }
    if (totalBytesWithExtra > limits.maxTotalBytes) {
      reasonParts.push(
        `total size ${totalBytesWithExtra} bytes exceeds maxTotalBytes (${limits.maxTotalBytes})`
      );
    }

    throw new McpToolError("FILES_TOO_LARGE", `${reasonParts.join("; ")}.`, {
      hint: `Top files by size: ${largest.join(", ")}. Narrow selection or pass truncate_large_files=true for single-file caps.`,
      details: { largest },
    });
  }

  const mediaFiles = processed.filter((f) => f.kind === "media");
  const textFiles = processed.filter((f) => f.kind === "text");
  const allTextFriendly = textFiles.every((f) =>
    friendlyTextExtSet.has(path.extname(f.manifest.path).toLowerCase())
  );

  let shouldBundle = false;
  if (options.strategy === "bundle") {
    shouldBundle = textFiles.length > 0;
  } else if (options.strategy === "attach") {
    if (processed.length > limits.maxNativeFiles) {
      throw new McpToolError(
        "FILES_TOO_LARGE",
        `upload_strategy="attach" cannot attach ${processed.length} files natively (maxNativeFiles=${limits.maxNativeFiles}).`,
        { hint: 'Use upload_strategy="auto" or "bundle".' }
      );
    }
    if (!allTextFriendly) {
      const bad = textFiles
        .filter((f) => !friendlyTextExtSet.has(path.extname(f.manifest.path).toLowerCase()))
        .map((f) => f.manifest.path);
      throw new McpToolError(
        "INVALID_INPUT",
        `upload_strategy="attach" found extensions outside nativeFriendlyTextExtensions: ${bad.join(", ")}`,
        { hint: 'Use upload_strategy="auto" or "bundle".' }
      );
    }
    shouldBundle = false;
  } else {
    shouldBundle =
      textFiles.length > 0 &&
      (processed.length > limits.maxNativeFiles || !allTextFriendly);
  }

  const mediaPaths = mediaFiles.map((m) => m.manifest.absolute_path);

  if (!shouldBundle) {
    const attached = [...mediaPaths, ...textFiles.map((t) => t.manifest.absolute_path)];
    return {
      files: processed.map((p) => p.manifest),
      skipped_files: skippedFiles,
      warnings,
      upload_summary: {
        strategy_used: attached.length === 0 ? "none" : "attach",
        attached_paths: attached,
        source_file_count: processed.length,
        total_bytes: totalFileBytes,
        deduplicated_count: deduplicatedCount,
      },
      attached_paths: attached,
    };
  }

  // Build structured Markdown context bundle(s) inside artifactDir.
  fs.mkdirSync(options.artifactDir, { recursive: true });
  for (const t of textFiles) {
    t.manifest.delivery = "bundled";
  }

  const treeText = renderAsciiTree(textFiles.map((t) => t.manifest.path));
  const manifestRows = textFiles.map(
    (t) =>
      `| \`${t.manifest.path}\` | ${t.manifest.lines ?? 0} | ${t.manifest.bytes} | \`${t.manifest.sha256.slice(0, 12)}\` |`
  );
  const headerSection =
    `# Context Bundle\n\n` +
    `- Files bundled: ${textFiles.length}\n` +
    `- Line numbers included: ${options.includeLineNumbers ? "yes" : "no"}\n\n` +
    `## Directory Tree\n\n\`\`\`text\n${treeText}\n\`\`\`\n\n` +
    `## File Manifest\n\n| Path | Lines | Bytes | SHA-256 (12) |\n| :--- | ---: | ---: | :--- |\n${manifestRows.join("\n")}\n\n` +
    `## File Contents\n\n`;

  const fileBlocks = textFiles.map((t) => {
    const rawBody = t.textContent ?? "";
    const formatted = options.includeLineNumbers ? addLineNumbers(rawBody) : rawBody;
    const fence = safeFence(formatted);
    const lang = inferLanguage(t.manifest.path);
    return (
      `### \`${t.manifest.path}\` (${t.manifest.lines ?? 0} lines, ${t.manifest.bytes} bytes, sha256:${t.manifest.sha256.slice(0, 12)})\n\n` +
      `${fence}${lang}\n${formatted.replace(/\n$/, "")}\n${fence}\n\n`
    );
  });

  const maxChunkBytes = Math.max(65536, limits.maxBundleBytes);
  const chunks: string[] = [];
  let currentChunk = headerSection;

  for (const block of fileBlocks) {
    const nextSize = Buffer.byteLength(currentChunk, "utf8") + Buffer.byteLength(block, "utf8");
    if (nextSize > maxChunkBytes && currentChunk !== headerSection && currentChunk.trim().length > 0) {
      chunks.push(currentChunk);
      currentChunk = `# Context Bundle (Continued)\n\n${block}`;
    } else {
      currentChunk += block;
    }
  }
  if (currentChunk.trim().length > 0) {
    chunks.push(currentChunk);
  }

  const bundlePaths: string[] = [];
  chunks.forEach((chunkText, idx) => {
    const filename = chunks.length === 1 ? "context-bundle.md" : `context-bundle-${idx + 1}.md`;
    const outPath = path.join(options.artifactDir, filename);
    fs.writeFileSync(outPath, chunkText, "utf8");
    bundlePaths.push(outPath);
  });

  const attached = [...mediaPaths, ...bundlePaths];
  if (attached.length > limits.maxNativeFiles) {
    throw new McpToolError(
      "FILES_TOO_LARGE",
      `Combined media (${mediaPaths.length}) + context bundles (${bundlePaths.length}) exceeds maxNativeFiles (${limits.maxNativeFiles}).`,
      { hint: "Reduce number of images/PDFs or text volume." }
    );
  }

  return {
    files: processed.map((p) => p.manifest),
    skipped_files: skippedFiles,
    warnings,
    upload_summary: {
      strategy_used: mediaPaths.length > 0 ? "mixed" : "bundle",
      attached_paths: attached,
      source_file_count: processed.length,
      total_bytes: totalFileBytes,
      deduplicated_count: deduplicatedCount,
    },
    attached_paths: attached,
  };
}
