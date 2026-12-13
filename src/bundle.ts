import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  addLineNumbers,
  assertAllowedByRoots,
  BINARY_SKIP_EXTENSIONS,
  containsNullBytes,
  inferLanguage,
  isInsideAllowedRoots,
  isPathInside,
  isSensitiveFile,
  normalizePathForCompare,
  resolveAllowedRoots,
  safeFence,
  toPosixRelative,
  truncateUtf8ToBytes,
} from "./file-safety.js";
import {
  AppConfig,
  FileManifestEntry,
  McpToolError,
  PreparedUpload,
  SkippedFileEntry,
  UploadStrategy,
} from "./types.js";

export { isSensitiveFile } from "./file-safety.js";

interface TreeNode {
  children: Map<string, TreeNode>;
  isFile: boolean;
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

interface ScanContext {
  baseDir: string;
  baseRealPath: string;
  hasExplicitBaseDir: boolean;
  resolvedAllowedRoots: string[];
  skipDirSet: Set<string>;
  extraSensitivePatterns: string[];
  candidates: CandidateFile[];
  seenRealPaths: Set<string>;
  skippedFiles: SkippedFileEntry[];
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

function resolveInputPath(rawPath: string, ctx: ScanContext): { abs: string; real: string } {
  if (rawPath.includes("\0")) {
    throw new McpToolError("INVALID_INPUT", `Path contains null byte: ${rawPath}`);
  }
  const isRel = !path.isAbsolute(rawPath);
  const resolved = path.resolve(ctx.baseDir, rawPath);
  if (ctx.hasExplicitBaseDir && isRel && !isPathInside(resolved, ctx.baseDir)) {
    throw new McpToolError(
      "PATH_OUT_OF_BOUNDS",
      `Relative path "${rawPath}" escapes base_dir "${ctx.baseDir}".`
    );
  }
  if (!fs.existsSync(resolved)) {
    throw new McpToolError("INVALID_INPUT", `Path does not exist: ${resolved}`);
  }
  const real = fs.realpathSync(resolved);
  assertAllowedByRoots(real, ctx.resolvedAllowedRoots);
  return { abs: resolved, real };
}

function canEnterDirectory(entryAbs: string, entryReal: string, ctx: ScanContext): boolean {
  if (!isInsideAllowedRoots(entryReal, ctx.resolvedAllowedRoots)) {
    ctx.skippedFiles.push({
      path: toPosixRelative(entryAbs, ctx.baseDir),
      reason: "skipped_out_of_bounds",
    });
    return false;
  }
  if (ctx.hasExplicitBaseDir && !isPathInside(entryReal, ctx.baseRealPath)) {
    ctx.skippedFiles.push({
      path: toPosixRelative(entryAbs, ctx.baseDir),
      reason: "skipped_out_of_bounds",
    });
    return false;
  }
  return true;
}

function handleDirectoryEntry(
  entry: fs.Dirent,
  currentAbs: string,
  visitedDirs: Set<string>,
  ctx: ScanContext
): void {
  const entryAbs = path.join(currentAbs, entry.name);
  if (entry.isDirectory()) {
    if (ctx.skipDirSet.has(entry.name.toLowerCase())) return;
    let entryReal: string;
    try {
      entryReal = fs.realpathSync(entryAbs);
    } catch {
      ctx.skippedFiles.push({
        path: toPosixRelative(entryAbs, ctx.baseDir),
        reason: "skipped_unreadable",
      });
      return;
    }
    if (canEnterDirectory(entryAbs, entryReal, ctx)) {
      walkDirectory(entryAbs, entryReal, visitedDirs, ctx);
    }
    return;
  }

  let entryReal: string;
  let entryStat: fs.Stats;
  try {
    entryReal = fs.realpathSync(entryAbs);
    entryStat = fs.statSync(entryReal);
  } catch {
    ctx.skippedFiles.push({
      path: toPosixRelative(entryAbs, ctx.baseDir),
      reason: "skipped_unreadable",
    });
    return;
  }

  if (entryStat.isDirectory()) {
    if (ctx.skipDirSet.has(entry.name.toLowerCase())) return;
    if (canEnterDirectory(entryAbs, entryReal, ctx)) {
      walkDirectory(entryAbs, entryReal, visitedDirs, ctx);
    }
    return;
  }
  if (!entryStat.isFile()) return;

  const display = toPosixRelative(entryAbs, ctx.baseDir);
  if (!isInsideAllowedRoots(entryReal, ctx.resolvedAllowedRoots)) {
    ctx.skippedFiles.push({ path: display, reason: "skipped_out_of_bounds" });
    return;
  }
  if (isSensitiveFile(entryAbs, ctx.extraSensitivePatterns)) {
    ctx.skippedFiles.push({ path: display, reason: "skipped_sensitive" });
    return;
  }

  const normReal = normalizePathForCompare(entryReal);
  if (ctx.seenRealPaths.has(normReal)) return;
  ctx.seenRealPaths.add(normReal);
  ctx.candidates.push({
    absPath: entryAbs,
    realPath: entryReal,
    displayPath: display,
    source: "directory",
  });
}

function walkDirectory(
  currentAbs: string,
  currentReal: string,
  visitedDirs: Set<string>,
  ctx: ScanContext
): void {
  const normDir = normalizePathForCompare(currentReal);
  if (visitedDirs.has(normDir)) return;
  visitedDirs.add(normDir);

  let entries: fs.Dirent[];
  try {
    entries = fs
      .readdirSync(currentAbs, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    ctx.skippedFiles.push({
      path: toPosixRelative(currentAbs, ctx.baseDir),
      reason: "skipped_unreadable",
    });
    return;
  }

  for (const entry of entries) {
    handleDirectoryEntry(entry, currentAbs, visitedDirs, ctx);
  }
}

function collectCandidateFiles(
  rawFiles: string[],
  rawDirs: string[],
  ctx: ScanContext
): void {
  for (const rawFile of rawFiles) {
    const { abs, real } = resolveInputPath(rawFile, ctx);
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      throw new McpToolError("INVALID_INPUT", `Expected regular file, got non-file: ${abs}`);
    }
    if (isSensitiveFile(abs, ctx.extraSensitivePatterns)) {
      throw new McpToolError(
        "SENSITIVE_FILE_BLOCKED",
        `Refusing to upload sensitive file: ${abs}`,
        { hint: "Remove sensitive credential/key/.env files from the files list." }
      );
    }
    const normReal = normalizePathForCompare(real);
    if (ctx.seenRealPaths.has(normReal)) continue;
    ctx.seenRealPaths.add(normReal);
    ctx.candidates.push({
      absPath: abs,
      realPath: real,
      displayPath: toPosixRelative(abs, ctx.baseDir),
      source: "explicit",
    });
  }

  for (const rawDir of rawDirs) {
    const { abs, real } = resolveInputPath(rawDir, ctx);
    const dirStat = fs.statSync(real);
    if (!dirStat.isDirectory()) {
      throw new McpToolError("INVALID_INPUT", `Expected directory, got non-directory: ${abs}`);
    }
    walkDirectory(abs, real, new Set<string>(), ctx);
  }
}

function processCandidateFiles(params: {
  candidates: CandidateFile[];
  mediaExtSet: Set<string>;
  truncateLargeFiles: boolean;
  maxSingleTextFileBytes: number;
  skippedFiles: SkippedFileEntry[];
  warnings: string[];
}): { processed: ProcessedFile[]; deduplicatedCount: number } {
  const processed: ProcessedFile[] = [];
  const seenHashes = new Map<string, string>();
  let deduplicatedCount = 0;

  for (const cand of params.candidates) {
    const ext = path.extname(cand.absPath).toLowerCase();
    const rawBuffer = fs.readFileSync(cand.realPath);
    const sha256 = crypto.createHash("sha256").update(rawBuffer).digest("hex");

    const existingPath = seenHashes.get(sha256);
    if (existingPath) {
      deduplicatedCount += 1;
      params.skippedFiles.push({
        path: cand.displayPath,
        reason: `duplicate_of:${existingPath}`,
      });
      continue;
    }

    if (params.mediaExtSet.has(ext)) {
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
      params.skippedFiles.push({ path: cand.displayPath, reason: "skipped_binary" });
      continue;
    }

    seenHashes.set(sha256, cand.displayPath);
    let textContent = rawBuffer.toString("utf8");
    let effectiveBytes = rawBuffer.length;
    let truncated = false;

    if (params.truncateLargeFiles && effectiveBytes > params.maxSingleTextFileBytes) {
      const cut = truncateUtf8ToBytes(textContent, params.maxSingleTextFileBytes);
      textContent = cut.text;
      effectiveBytes = Buffer.byteLength(textContent, "utf8");
      truncated = true;
      params.warnings.push(
        `Truncated oversized file "${cand.displayPath}" from ${rawBuffer.length} to ${effectiveBytes} bytes.`
      );
    }

    const lines =
      textContent.length === 0 ? 0 : textContent.replace(/\r\n/g, "\n").split("\n").length;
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

  return { processed, deduplicatedCount };
}

function assertUploadBudgets(
  processed: ProcessedFile[],
  config: AppConfig,
  extraBudgetBytes: number
): number {
  const limits = config.limits;
  if (processed.length > limits.maxTotalFiles) {
    throw new McpToolError(
      "FILES_TOO_LARGE",
      `Selected ${processed.length} files, exceeding maxTotalFiles limit (${limits.maxTotalFiles}).`,
      { hint: "Narrow down files/directories to the most relevant subset." }
    );
  }

  const oversizedSingle = processed
    .filter((f) => f.kind === "text" && f.manifest.bytes > limits.maxSingleTextFileBytes)
    .sort((a, b) => b.manifest.bytes - a.manifest.bytes);

  const totalFileBytes = processed.reduce((sum, f) => sum + f.manifest.bytes, 0);
  const totalBytesWithExtra = totalFileBytes + extraBudgetBytes;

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

  return totalFileBytes;
}

function shouldUseBundle(
  strategy: UploadStrategy,
  processedCount: number,
  textFiles: ProcessedFile[],
  config: AppConfig
): boolean {
  const friendlyTextExtSet = new Set(
    config.upload.nativeFriendlyTextExtensions.map((e) => e.toLowerCase())
  );
  const allTextFriendly = textFiles.every((f) =>
    friendlyTextExtSet.has(path.extname(f.manifest.path).toLowerCase())
  );

  if (strategy === "bundle") {
    return textFiles.length > 0;
  }
  if (strategy === "attach") {
    if (processedCount > config.limits.maxNativeFiles) {
      throw new McpToolError(
        "FILES_TOO_LARGE",
        `upload_strategy="attach" cannot attach ${processedCount} files natively (maxNativeFiles=${config.limits.maxNativeFiles}).`,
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
    return false;
  }
  return (
    textFiles.length > 0 &&
    (processedCount > config.limits.maxNativeFiles || !allTextFriendly)
  );
}

function writeContextBundles(
  textFiles: ProcessedFile[],
  artifactDir: string,
  includeLineNumbers: boolean,
  maxBundleBytes: number
): string[] {
  fs.mkdirSync(artifactDir, { recursive: true });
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
    `- Line numbers included: ${includeLineNumbers ? "yes" : "no"}\n\n` +
    `## Directory Tree\n\n\`\`\`text\n${treeText}\n\`\`\`\n\n` +
    `## File Manifest\n\n| Path | Lines | Bytes | SHA-256 (12) |\n| :--- | ---: | ---: | :--- |\n${manifestRows.join("\n")}\n\n` +
    `## File Contents\n\n`;

  const fileBlocks = textFiles.map((t) => {
    const rawBody = t.textContent ?? "";
    const formatted = includeLineNumbers ? addLineNumbers(rawBody) : rawBody;
    const fence = safeFence(formatted);
    const lang = inferLanguage(t.manifest.path);
    return (
      `### \`${t.manifest.path}\` (${t.manifest.lines ?? 0} lines, ${t.manifest.bytes} bytes, sha256:${t.manifest.sha256.slice(0, 12)})\n\n` +
      `${fence}${lang}\n${formatted.replace(/\n$/, "")}\n${fence}\n\n`
    );
  });

  const maxChunkBytes = Math.max(65536, maxBundleBytes);
  const chunks: string[] = [];
  let currentChunk = headerSection;

  for (const block of fileBlocks) {
    const nextSize = Buffer.byteLength(currentChunk, "utf8") + Buffer.byteLength(block, "utf8");
    if (
      nextSize > maxChunkBytes &&
      currentChunk !== headerSection &&
      currentChunk.trim().length > 0
    ) {
      chunks.push(currentChunk);
      currentChunk = `# Context Bundle (Continued)\n\n${block}`;
    } else {
      currentChunk += block;
    }
  }
  if (currentChunk.trim().length > 0) {
    chunks.push(currentChunk);
  }

  return chunks.map((chunkText, idx) => {
    const filename = chunks.length === 1 ? "context-bundle.md" : `context-bundle-${idx + 1}.md`;
    const outPath = path.join(artifactDir, filename);
    fs.writeFileSync(outPath, chunkText, "utf8");
    return outPath;
  });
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
  const baseDir = path.resolve(options.baseDir ?? process.cwd());
  const ctx: ScanContext = {
    baseDir,
    baseRealPath: fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir,
    hasExplicitBaseDir: Boolean(options.baseDir),
    resolvedAllowedRoots: resolveAllowedRoots(options.config.allowedRoots),
    skipDirSet: new Set(options.config.upload.skipDirectories.map((d) => d.toLowerCase())),
    extraSensitivePatterns: options.config.upload.extraSensitivePatterns,
    candidates: [],
    seenRealPaths: new Set<string>(),
    skippedFiles: [],
  };
  const warnings: string[] = [];

  collectCandidateFiles(options.files ?? [], options.directories ?? [], ctx);
  if (ctx.candidates.length === 0) {
    return {
      files: [],
      skipped_files: ctx.skippedFiles,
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

  const mediaExtSet = new Set(
    options.config.upload.nativeMediaExtensions.map((e) => e.toLowerCase())
  );
  const { processed, deduplicatedCount } = processCandidateFiles({
    candidates: ctx.candidates,
    mediaExtSet,
    truncateLargeFiles: options.truncateLargeFiles,
    maxSingleTextFileBytes: options.config.limits.maxSingleTextFileBytes,
    skippedFiles: ctx.skippedFiles,
    warnings,
  });

  const totalFileBytes = assertUploadBudgets(
    processed,
    options.config,
    options.extraBudgetBytes ?? 0
  );
  const mediaFiles = processed.filter((f) => f.kind === "media");
  const textFiles = processed.filter((f) => f.kind === "text");
  const mediaPaths = mediaFiles.map((m) => m.manifest.absolute_path);

  if (!shouldUseBundle(options.strategy, processed.length, textFiles, options.config)) {
    const attached = [...mediaPaths, ...textFiles.map((t) => t.manifest.absolute_path)];
    return {
      files: processed.map((p) => p.manifest),
      skipped_files: ctx.skippedFiles,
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

  const bundlePaths = writeContextBundles(
    textFiles,
    options.artifactDir,
    options.includeLineNumbers,
    options.config.limits.maxBundleBytes
  );
  const attached = [...mediaPaths, ...bundlePaths];
  if (attached.length > options.config.limits.maxNativeFiles) {
    throw new McpToolError(
      "FILES_TOO_LARGE",
      `Combined media (${mediaPaths.length}) + context bundles (${bundlePaths.length}) exceeds maxNativeFiles (${options.config.limits.maxNativeFiles}).`,
      { hint: "Reduce number of images/PDFs or text volume." }
    );
  }

  return {
    files: processed.map((p) => p.manifest),
    skipped_files: ctx.skippedFiles,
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
