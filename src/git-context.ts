import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { prepareUploads } from "./bundle.js";
import { buildPromptEnvelope } from "./envelope.js";
import {
  BINARY_SKIP_EXTENSIONS,
  containsNullBytes,
  isInsideAllowedRoots,
  isPathInside,
  isSensitiveFile,
  normalizePathForCompare,
  resolveAllowedRoots,
  toPosixRelative,
  truncateUtf8ToBytes,
} from "./file-safety.js";
import { normalizeThinkingLevel } from "./mode-guard.js";
import {
  AppConfig,
  McpToolError,
  PreparedUpload,
  SendInput,
  SkippedFileEntry,
  ThinkingLevel,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface GitReviewContextResult {
  changedFiles: string[];
  diff?: string;
  skippedFiles: SkippedFileEntry[];
  warnings: string[];
}

export interface PreparedSubmission {
  prepared: PreparedUpload;
  finalPrompt: string;
  taskReason?: string;
  effectiveModel?: string;
  modelExplicit: boolean;
  effectiveThinkingLevel?: ThinkingLevel;
  thinkingLevelExplicit: boolean;
}

async function execGitBuffer(baseDir: string, args: string[]): Promise<Buffer> {
  const result = await execFileAsync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: baseDir,
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    encoding: "buffer",
  });
  return result.stdout as unknown as Buffer;
}

async function resolveGitRepoContext(
  baseDir: string,
  gitBase?: string
): Promise<{ repoRoot: string; validatedBase?: string }> {
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
    throw new McpToolError(
      "INVALID_INPUT",
      `base_dir does not exist or is not a directory: ${baseDir}`,
      { hint: "Pass the project workspace root as base_dir." }
    );
  }

  let topLevelRaw: string;
  try {
    topLevelRaw = (await execGitBuffer(baseDir, ["rev-parse", "--show-toplevel"])).toString("utf8").trim();
  } catch (err) {
    throw new McpToolError(
      "INVALID_INPUT",
      `include_changed_files/include_git_diff requires a Git repository under base_dir (${baseDir}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      { hint: "Pass a Git workspace path as base_dir, or supply files/diff explicitly." }
    );
  }

  const repoRoot = fs.existsSync(topLevelRaw) ? fs.realpathSync(topLevelRaw) : path.resolve(topLevelRaw);
  const trimmedBase = gitBase?.trim();
  if (!trimmedBase) {
    return { repoRoot };
  }
  if (trimmedBase.startsWith("-") || /[\0\r\n]/.test(trimmedBase)) {
    throw new McpToolError("INVALID_INPUT", `Invalid git_base ref "${gitBase}".`);
  }

  try {
    await execGitBuffer(baseDir, ["rev-parse", "--verify", `${trimmedBase}^{commit}`]);
  } catch {
    throw new McpToolError(
      "INVALID_INPUT",
      `git_base commit/ref "${trimmedBase}" was not found in repository ${repoRoot}.`,
      { hint: "Pass a valid branch, tag, or commit ref such as HEAD~1 or main." }
    );
  }
  return { repoRoot, validatedBase: trimmedBase };
}

function parsePorcelainZPaths(stdout: Buffer): string[] {
  const tokens = stdout.toString("utf8").split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const relPath = token.slice(3);
    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";
    const isDeleted = (x === "D" && y !== "M" && y !== "A") || y === "D";
    if (!isDeleted && relPath) {
      paths.push(relPath);
    }
    if (isRenameOrCopy) {
      i += 1;
    }
  }
  return paths;
}

function entersSkipDirectory(relPosixPath: string, skipDirSet: Set<string>): boolean {
  const parts = relPosixPath.split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (skipDirSet.has(parts[i].toLowerCase())) {
      return true;
    }
  }
  return false;
}

function hasBinaryProbeBytes(filePath: string): boolean {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return containsNullBytes(buf.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
}

interface FilterDeps {
  baseDir: string;
  baseReal: string;
  resolvedAllowedRoots: string[];
  skipDirSet: Set<string>;
  extraSensitivePatterns: string[];
  mediaExtSet: Set<string>;
  seenRealPaths: Set<string>;
  skippedFiles: SkippedFileEntry[];
  warnings: string[];
}

function evaluateCandidatePath(absPath: string, deps: FilterDeps): string | null {
  if (!fs.existsSync(absPath)) return null;
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync(absPath);
    stat = fs.statSync(realPath);
  } catch {
    deps.skippedFiles.push({ path: toPosixRelative(absPath, deps.baseDir), reason: "skipped_unreadable" });
    return null;
  }
  if (!stat.isFile()) return null;

  const normReal = normalizePathForCompare(realPath);
  if (deps.seenRealPaths.has(normReal)) return null;
  deps.seenRealPaths.add(normReal);

  if (!isPathInside(realPath, deps.baseReal)) return null;
  const display = toPosixRelative(absPath, deps.baseDir);

  if (!isInsideAllowedRoots(realPath, deps.resolvedAllowedRoots)) {
    deps.skippedFiles.push({ path: display, reason: "skipped_out_of_bounds" });
    return null;
  }
  if (entersSkipDirectory(display, deps.skipDirSet)) {
    deps.skippedFiles.push({ path: display, reason: "skipped_ignored_dir" });
    return null;
  }
  if (isSensitiveFile(absPath, deps.extraSensitivePatterns)) {
    deps.skippedFiles.push({ path: display, reason: "skipped_sensitive" });
    deps.warnings.push(`Skipped sensitive changed file: ${display}`);
    return null;
  }

  const ext = path.extname(absPath).toLowerCase();
  if (!deps.mediaExtSet.has(ext) && (BINARY_SKIP_EXTENSIONS.has(ext) || hasBinaryProbeBytes(realPath))) {
    deps.skippedFiles.push({ path: display, reason: "skipped_binary" });
    return null;
  }
  return absPath;
}

async function discoverChangedFiles(params: {
  baseDir: string;
  repoRoot: string;
  validatedBase?: string;
  config: AppConfig;
  skippedFiles: SkippedFileEntry[];
  warnings: string[];
}): Promise<string[]> {
  const { baseDir, repoRoot, validatedBase, config, skippedFiles, warnings } = params;
  const statusBuf = await execGitBuffer(baseDir, ["status", "--porcelain=v1", "-z", "-uall", "--", "."]);
  const repoRelPaths = parsePorcelainZPaths(statusBuf);

  if (validatedBase) {
    const diffNamesBuf = await execGitBuffer(baseDir, [
      "diff",
      "--name-only",
      "--diff-filter=ACMRT",
      "-z",
      validatedBase,
      "--",
      ".",
    ]);
    for (const rel of diffNamesBuf.toString("utf8").split("\0")) {
      if (rel) repoRelPaths.push(rel);
    }
  }

  const deps: FilterDeps = {
    baseDir,
    baseReal: fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir,
    resolvedAllowedRoots: resolveAllowedRoots(config.allowedRoots),
    skipDirSet: new Set(config.upload.skipDirectories.map((d) => d.toLowerCase())),
    extraSensitivePatterns: config.upload.extraSensitivePatterns,
    mediaExtSet: new Set(config.upload.nativeMediaExtensions.map((e) => e.toLowerCase())),
    seenRealPaths: new Set<string>(),
    skippedFiles,
    warnings,
  };

  const kept: string[] = [];
  for (const rel of repoRelPaths) {
    const candidateAbs = path.resolve(repoRoot, rel);
    const verified = evaluateCandidatePath(candidateAbs, deps);
    if (verified) kept.push(verified);
  }
  kept.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (kept.length === 0) {
    warnings.push("No modified or untracked non-sensitive project files were found by git.");
  }
  return kept;
}

function extractSectionPaths(section: string): string[] {
  const paths: string[] = [];
  const lines = section.split(/\r?\n/, 10);
  const first = lines[0] ?? "";
  const headerMatch = first.match(/^a\/(.+?) b\/(.+)$/);
  if (headerMatch) {
    paths.push(headerMatch[1], headerMatch[2]);
  }
  for (const line of lines.slice(1)) {
    if (line.startsWith("--- a/") || line.startsWith("+++ b/")) {
      paths.push(line.slice(6));
    }
  }
  return paths;
}

function sanitizeGitDiffSections(
  rawDiff: string,
  config: AppConfig,
  warnings: string[]
): string | undefined {
  const trimmed = rawDiff.trim();
  if (!trimmed) return undefined;

  const skipDirSet = new Set(config.upload.skipDirectories.map((d) => d.toLowerCase()));
  const rawSections = rawDiff.split(/^diff --git /m).filter(Boolean);
  const keptSections: string[] = [];
  let droppedSensitive = 0;

  for (const body of rawSections) {
    const candidatePaths = extractSectionPaths(body);
    const isSensitive = candidatePaths.some((p) =>
      isSensitiveFile(p, config.upload.extraSensitivePatterns)
    );
    const inSkippedDir = candidatePaths.some((p) => entersSkipDirectory(p.replace(/\\/g, "/"), skipDirSet));
    if (isSensitive) {
      droppedSensitive += 1;
      continue;
    }
    if (!inSkippedDir) {
      keptSections.push(`diff --git ${body.trimEnd()}`);
    }
  }

  if (droppedSensitive > 0) {
    warnings.push(`Omitted ${droppedSensitive} sensitive file section(s) from generated git diff.`);
  }
  if (keptSections.length === 0) return undefined;

  const joined = keptSections.join("\n\n");
  const maxDiffBytes = Math.min(262144, Math.floor(config.limits.maxTotalBytes * 0.4));
  const capped = truncateUtf8ToBytes(joined, maxDiffBytes);
  if (capped.truncated) {
    warnings.push(`Truncated auto-collected git diff to ${maxDiffBytes} bytes to fit upload budget.`);
  }
  return capped.text;
}

async function extractSanitizedGitDiff(params: {
  baseDir: string;
  validatedBase?: string;
  config: AppConfig;
  warnings: string[];
}): Promise<string | undefined> {
  const { baseDir, validatedBase, config, warnings } = params;
  let diffArgs: string[];
  if (validatedBase) {
    diffArgs = ["diff", "--no-color", validatedBase, "--", "."];
  } else {
    const hasHead = await execGitBuffer(baseDir, ["rev-parse", "--verify", "HEAD^{commit}"])
      .then(() => true)
      .catch(() => false);
    diffArgs = hasHead
      ? ["diff", "--no-color", "HEAD", "--", "."]
      : ["diff", "--no-color", "--cached", "--", "."];
  }
  const rawDiff = (await execGitBuffer(baseDir, diffArgs)).toString("utf8");
  const sanitized = sanitizeGitDiffSections(rawDiff, config, warnings);
  if (!sanitized) {
    warnings.push("No non-sensitive tracked git diff hunks were found.");
  }
  return sanitized;
}

export async function collectGitReviewContext(params: {
  baseDir: string;
  includeChangedFiles: boolean;
  includeGitDiff: boolean;
  gitBase?: string;
  config: AppConfig;
}): Promise<GitReviewContextResult> {
  const skippedFiles: SkippedFileEntry[] = [];
  const warnings: string[] = [];
  if (!params.includeChangedFiles && !params.includeGitDiff) {
    return { changedFiles: [], skippedFiles, warnings };
  }

  const { repoRoot, validatedBase } = await resolveGitRepoContext(params.baseDir, params.gitBase);
  const changedFiles = params.includeChangedFiles
    ? await discoverChangedFiles({
        baseDir: params.baseDir,
        repoRoot,
        validatedBase,
        config: params.config,
        skippedFiles,
        warnings,
      })
    : [];

  const diff = params.includeGitDiff
    ? await extractSanitizedGitDiff({
        baseDir: params.baseDir,
        validatedBase,
        config: params.config,
        warnings,
      })
    : undefined;

  return { changedFiles, diff, skippedFiles, warnings };
}

function resolveModelAndThinking(input: SendInput, config: AppConfig): {
  effectiveModel?: string;
  modelExplicit: boolean;
  effectiveThinkingLevel?: ThinkingLevel;
  thinkingLevelExplicit: boolean;
} {
  const isImageIntent = input.intent === "image";
  let effectiveModel: string | undefined;
  let modelExplicit = false;
  if (input.model !== undefined) {
    const trimmed = input.model.trim();
    if (trimmed && trimmed.toLowerCase() !== "default" && trimmed.toLowerCase() !== "keep") {
      effectiveModel = trimmed;
      modelExplicit = true;
    }
  } else if (!isImageIntent && config.defaultModel) {
    effectiveModel = config.defaultModel;
  }

  let effectiveThinkingLevel: ThinkingLevel | undefined;
  let thinkingLevelExplicit = false;
  if (input.thinking_level !== undefined) {
    const normalized = normalizeThinkingLevel(input.thinking_level);
    if (normalized && normalized !== "default") {
      effectiveThinkingLevel = normalized;
      thinkingLevelExplicit = true;
    } else if (normalized === "default") {
      effectiveThinkingLevel = "default";
    }
  } else if (!isImageIntent) {
    effectiveThinkingLevel = config.defaultThinkingLevel ?? "high";
  }

  return {
    effectiveModel,
    modelExplicit,
    effectiveThinkingLevel,
    thinkingLevelExplicit,
  };
}

export async function prepareSendSubmission(params: {
  input: SendInput;
  artifactDir: string;
  config: AppConfig;
}): Promise<PreparedSubmission> {
  const { input, artifactDir, config } = params;
  const resolvedBaseDir = path.resolve(input.base_dir ?? process.cwd());
  const gitCtx = await collectGitReviewContext({
    baseDir: resolvedBaseDir,
    includeChangedFiles: Boolean(input.include_changed_files),
    includeGitDiff: Boolean(input.include_git_diff),
    gitBase: input.git_base,
    config,
  });

  const combinedFiles = [...(input.files ?? []), ...gitCtx.changedFiles];
  const effectiveDiff = input.diff?.trim() ? input.diff : gitCtx.diff;
  if (input.diff?.trim() && input.include_git_diff) {
    gitCtx.warnings.push("Explicit diff was supplied alongside include_git_diff=true; using explicit diff.");
  }

  const extraBudgetBytes = effectiveDiff ? Buffer.byteLength(effectiveDiff, "utf8") : 0;
  const includeLineNumbers = input.include_line_numbers ?? input.intent === "review";
  const prepared = prepareUploads({
    files: combinedFiles.length > 0 ? combinedFiles : undefined,
    directories: input.directories,
    baseDir: input.base_dir,
    strategy: input.upload_strategy,
    includeLineNumbers,
    truncateLargeFiles: input.truncate_large_files,
    artifactDir,
    config,
    extraBudgetBytes,
  });

  const skippedKeys = new Set(prepared.skipped_files.map((s) => `${s.path}::${s.reason}`));
  for (const s of gitCtx.skippedFiles) {
    const key = `${s.path}::${s.reason}`;
    if (!skippedKeys.has(key)) {
      skippedKeys.add(key);
      prepared.skipped_files.push(s);
    }
  }
  prepared.warnings.unshift(...gitCtx.warnings);

  const taskReason = input.task_reason?.trim() || undefined;
  const finalPrompt = buildPromptEnvelope({
    prompt: input.prompt,
    intent: input.intent,
    taskReason,
    diff: effectiveDiff,
    language: input.language,
    files: prepared.files,
    strategyUsed: prepared.upload_summary.strategy_used,
    rawPrompt: input.raw_prompt,
  });

  return {
    prepared,
    finalPrompt,
    taskReason,
    ...resolveModelAndThinking(input, config),
  };
}
