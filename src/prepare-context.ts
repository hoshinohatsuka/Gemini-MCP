import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureRuntimeDirs } from "./config.js";
import { isPathInside } from "./file-safety.js";
import { prepareSendSubmission } from "./git-context.js";
import { validateRequestedMode } from "./mode-guard.js";
import {
  AppConfig,
  Intent,
  McpToolError,
  Mode,
  OutputLanguage,
  PrepareContextResult,
  SendInput,
  StagedUploadEntry,
  ThinkingLevel,
  UploadStrategy,
} from "./types.js";

const DEFAULT_MAX_INLINE_CONTEXT_BYTES = 120_000;

export interface PrepareContextInput {
  prompt: string;
  intent: Intent;
  mode?: Mode;
  task_reason?: string;
  diff?: string;
  include_changed_files?: boolean;
  include_git_diff?: boolean;
  git_base?: string;
  files?: string[];
  directories?: string[];
  base_dir?: string;
  upload_strategy: UploadStrategy;
  include_line_numbers?: boolean;
  truncate_large_files: boolean;
  raw_prompt: boolean;
  language: OutputLanguage;
  model?: string;
  thinking_level?: ThinkingLevel | "低" | "中" | "高";
  stage_uploads_dir?: string;
  inline_text?: boolean;
  max_inline_context_bytes?: number;
}

function makePrepId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${datePart}-${timePart}-${crypto.randomBytes(3).toString("hex")}`;
}

function makeSafeSingleSegmentName(rawBase: string, usedLowerNames: Set<string>): string {
  const cleaned = rawBase.replace(/[<>:"/\\|?*\0]/g, "_").trim();
  const baseName = cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
  const parsed = path.parse(baseName);
  let candidate = baseName;
  let suffix = 2;
  while (usedLowerNames.has(candidate.toLowerCase())) {
    candidate = `${parsed.name}-${suffix}${parsed.ext}`;
    suffix += 1;
  }
  usedLowerNames.add(candidate.toLowerCase());
  return candidate;
}

function stageAttachedFiles(
  attachedPaths: string[],
  rawStageDir?: string
): StagedUploadEntry[] {
  const trimmed = rawStageDir?.trim();
  if (!trimmed || attachedPaths.length === 0) return [];
  if (trimmed.includes("\0")) {
    throw new McpToolError("INVALID_INPUT", "stage_uploads_dir contains null bytes.");
  }

  const stageDir = path.resolve(trimmed);
  fs.mkdirSync(stageDir, { recursive: true });
  const usedLower = new Set<string>();
  const staged: StagedUploadEntry[] = [];

  for (const srcPath of attachedPaths) {
    const safeName = makeSafeSingleSegmentName(path.basename(srcPath), usedLower);
    const destPath = path.join(stageDir, safeName);
    if (!isPathInside(destPath, stageDir)) {
      throw new McpToolError(
        "PATH_OUT_OF_BOUNDS",
        `Refusing to stage upload outside stage_uploads_dir: ${destPath}`
      );
    }
    fs.copyFileSync(srcPath, destPath);
    const stat = fs.statSync(destPath);
    staged.push({
      filename: safeName,
      staged_path: destPath,
      source_path: srcPath,
      bytes: stat.size,
    });
  }
  return staged;
}

function isGeneratedBundleFile(filePath: string, artifactDir: string): boolean {
  return (
    isPathInside(filePath, artifactDir) &&
    /^context-bundle(-\d+)?\.md$/i.test(path.basename(filePath))
  );
}

interface InlineResolution {
  finalPrompt: string;
  inlinedText: boolean;
  inlinedTextBytes?: number;
  pathsToStage: string[];
  warnings: string[];
}

function resolveInlineContextDecision(params: {
  basePrompt: string;
  attachedPaths: string[];
  artifactDir: string;
  inlineTextEnabled: boolean;
  maxInlineBytes: number;
  language: OutputLanguage;
  baseWarnings: string[];
}): InlineResolution {
  const {
    basePrompt,
    attachedPaths,
    artifactDir,
    inlineTextEnabled,
    maxInlineBytes,
    language,
    baseWarnings,
  } = params;
  const warnings = [...baseWarnings];
  const bundlePaths = attachedPaths.filter((p) => isGeneratedBundleFile(p, artifactDir));
  const nonBundlePaths = attachedPaths.filter((p) => !isGeneratedBundleFile(p, artifactDir));

  let finalPrompt = basePrompt;
  let inlinedText = false;
  let inlinedTextBytes: number | undefined;
  let pathsToStage = attachedPaths;

  if (inlineTextEnabled && bundlePaths.length > 0) {
    const combinedBundle = bundlePaths.map((p) => fs.readFileSync(p, "utf8")).join("\n\n");
    const bundleBytes = Buffer.byteLength(combinedBundle, "utf8");
    if (bundleBytes <= maxInlineBytes) {
      const heading =
        language === "en"
          ? "## Inlined Context Files (Embedded Directly in Prompt)"
          : "## 内联上下文文件内容（已直接随提示词提供，无需上传附件）";
      finalPrompt = `${basePrompt}\n\n---\n\n${heading}\n\n${combinedBundle}`;
      inlinedText = true;
      inlinedTextBytes = bundleBytes;
      pathsToStage = nonBundlePaths;
    } else {
      warnings.push(
        `Bundled text context (${bundleBytes} bytes) exceeds max_inline_context_bytes (${maxInlineBytes} bytes); skipped inline embedding. Since Antigravity's built-in browser blocks setInputFiles on https://gemini.google.com, use Chrome 9222 CDP gemini_send instead (recommended_track='cdp').`
      );
    }
  }

  if (inlineTextEnabled && nonBundlePaths.length > 0) {
    warnings.push(
      `Non-text/media attachment(s) (${nonBundlePaths.length}) cannot be inlined into the prompt and Antigravity's built-in browser blocks setInputFiles on https://gemini.google.com; use Chrome 9222 CDP gemini_send for native file uploads (recommended_track='cdp').`
    );
  }

  return { finalPrompt, inlinedText, inlinedTextBytes, pathsToStage, warnings };
}

function buildBuiltInBrowserGuide(params: {
  intent: Intent;
  modeRecommended: Mode;
  modelRecommended?: string;
  thinkingRecommended?: ThinkingLevel;
  stagedUploads: StagedUploadEntry[];
  inlinedText: boolean;
  requiresCdpUpload: boolean;
}): string[] {
  const {
    intent,
    modeRecommended,
    modelRecommended,
    thinkingRecommended,
    stagedUploads,
    inlinedText,
    requiresCdpUpload,
  } = params;

  const uploadHint = requiresCdpUpload
    ? `WARNING: File upload via setInputFiles is blocked by Antigravity's built-in browser host on https://gemini.google.com (protected auth origin). Use Chrome 9222 CDP \`gemini_send\` instead for attachment(s)${
        stagedUploads.length > 0 ? `: ${stagedUploads.map((u) => u.filename).join(", ")}` : "."
      }`
    : inlinedText
      ? "All text file context has been inlined directly inside `final_prompt`. Submit via `.fill(final_prompt)` with ZERO file uploads (`setInputFiles`)."
      : "No file upload required; submit prompt directly via `.fill(final_prompt)`.";

  if (intent === "image") {
    return [
      ...(requiresCdpUpload ? [uploadHint] : []),
      "Open or reuse a dedicated Antigravity `browser` subagent (`Role=\"Gemini Web Assistant\"`, `Model=\"flash\"`) targeting `https://gemini.google.com/app` in an isolated tab so project tabs remain undisturbed.",
      "Ensure `对话` (Chat) mode is active, click `+` (`上传和工具`) -> `制作图片` (`menuitemcheckbox`), and confirm the `图片` (banana icon) chip appears.",
      ...(!requiresCdpUpload ? [uploadHint] : []),
      "Populate the image prompt via `.fill(final_prompt)` (narrow built-in browser viewports can hit `no_own_hit_point` on `.click()`), then click `发送`.",
      "Wait until `停止回答` disappears and `<generated-image> img.image.loaded` renders, then click `更多选项` (`...`) -> `下载` to save the full-resolution image (pause and ask the user if Google sign-in or download permission prompt appears).",
    ];
  }

  if (modeRecommended === "task") {
    const targetThink = thinkingRecommended && thinkingRecommended !== "default" ? thinkingRecommended : "high";
    return [
      ...(requiresCdpUpload ? [uploadHint] : []),
      "Open or reuse a dedicated Antigravity `browser` subagent (`Role=\"Gemini Web Assistant\"`, `Model=\"flash\"`) targeting `https://gemini.google.com/app` in an isolated tab so project tabs remain undisturbed.",
      `On a new thread, ensure \`对话\` view first so the thinking submenu is visible, open \`bard-mode-menu-button\`, select "${modelRecommended ?? "Neon"}" and hover \`思考等级\` -> pick "${targetThink}" (高/中/低), then click \`任务\` and re-check the model stays "${modelRecommended ?? "Neon"}".`,
      ...(!requiresCdpUpload ? [uploadHint] : []),
      "Populate the prompt via `.fill(final_prompt)`, click `发送`, wait for `停止回答` to clear, and read the full `<model-response>` Markdown carefully.",
      "Reuse this same `browser` subagent via `send_message` after local edits to run follow-up changed-file `review` in the same thread.",
    ];
  }

  return [
    ...(requiresCdpUpload ? [uploadHint] : []),
    "Open or reuse a dedicated Antigravity `browser` subagent (`Role=\"Gemini Web Assistant\"`, `Model=\"flash\"`) targeting `https://gemini.google.com/app` in an isolated tab.",
    `Verify \`对话\` (Chat) mode, select "${modelRecommended ?? "Neon"}" and thinking level "${thinkingRecommended ?? "high"}".`,
    ...(!requiresCdpUpload ? [uploadHint] : []),
    "Populate the prompt via `.fill(final_prompt)`, click `发送`, wait for completion, and read `<model-response>`.",
  ];
}

function writePreparedArtifacts(params: {
  artifactDir: string;
  prepId: string;
  intent: Intent;
  modeRecommended: Mode;
  recommendedTrack: "built_in_browser" | "cdp";
  inlineRes: InlineResolution;
  requiresCdpUpload: boolean;
  prepared: Awaited<ReturnType<typeof prepareSendSubmission>>["prepared"];
}): string {
  const {
    artifactDir,
    prepId,
    intent,
    modeRecommended,
    recommendedTrack,
    inlineRes,
    requiresCdpUpload,
    prepared,
  } = params;
  const promptFile = path.join(artifactDir, "prompt.md");
  fs.writeFileSync(promptFile, inlineRes.finalPrompt, "utf8");
  fs.writeFileSync(
    path.join(artifactDir, "manifest.json"),
    JSON.stringify(
      {
        prep_id: prepId,
        intent,
        mode_recommended: modeRecommended,
        recommended_track: recommendedTrack,
        inlined_text: inlineRes.inlinedText,
        ...(inlineRes.inlinedTextBytes !== undefined
          ? { inlined_text_bytes: inlineRes.inlinedTextBytes }
          : {}),
        requires_cdp_upload: requiresCdpUpload,
        upload_summary: prepared.upload_summary,
        files: prepared.files,
        skipped_files: prepared.skipped_files,
      },
      null,
      2
    ),
    "utf8"
  );
  return promptFile;
}

export async function prepareContextForBrowser(
  input: PrepareContextInput,
  config: AppConfig
): Promise<PrepareContextResult> {
  const modeRecommended = validateRequestedMode({
    intent: input.intent,
    mode: input.mode,
    taskReason: input.task_reason,
    allowTaskMode: config.allowTaskMode,
  });

  ensureRuntimeDirs(config.homeDir);
  const prepId = makePrepId();
  const artifactDir = path.join(config.homeDir, "prepared", prepId);
  fs.mkdirSync(artifactDir, { recursive: true });

  const inlineTextEnabled = input.inline_text ?? true;
  const maxInlineBytes = input.max_inline_context_bytes ?? DEFAULT_MAX_INLINE_CONTEXT_BYTES;

  const normalizedSendInput: SendInput = {
    prompt: input.prompt,
    intent: input.intent,
    mode: modeRecommended,
    task_reason: input.task_reason,
    diff: input.diff,
    include_changed_files: input.include_changed_files,
    include_git_diff: input.include_git_diff,
    git_base: input.git_base,
    files: input.files,
    directories: input.directories,
    base_dir: input.base_dir,
    upload_strategy: inlineTextEnabled ? "bundle" : input.upload_strategy,
    include_line_numbers: input.include_line_numbers,
    truncate_large_files: input.truncate_large_files,
    raw_prompt: input.raw_prompt,
    language: input.language,
    model: input.model,
    thinking_level: input.thinking_level,
    reuse_current: false,
    force: false,
    include_thinking: false,
  };

  let submission;
  try {
    submission = await prepareSendSubmission({
      input: normalizedSendInput,
      artifactDir,
      config,
    });
  } catch (err) {
    fs.rmSync(artifactDir, { recursive: true, force: true });
    throw err;
  }

  const inlineRes = resolveInlineContextDecision({
    basePrompt: submission.finalPrompt,
    attachedPaths: submission.prepared.attached_paths,
    artifactDir,
    inlineTextEnabled,
    maxInlineBytes,
    language: input.language,
    baseWarnings: submission.prepared.warnings,
  });

  const requiresCdpUpload = inlineRes.pathsToStage.length > 0;
  const recommendedTrack: "built_in_browser" | "cdp" = requiresCdpUpload ? "cdp" : "built_in_browser";
  const stagedUploads = stageAttachedFiles(inlineRes.pathsToStage, input.stage_uploads_dir);
  const promptFile = writePreparedArtifacts({
    artifactDir,
    prepId,
    intent: input.intent,
    modeRecommended,
    recommendedTrack,
    inlineRes,
    requiresCdpUpload,
    prepared: submission.prepared,
  });

  const modelRecommended =
    input.intent === "image" ? "Nano Banana (制作图片)" : submission.effectiveModel;
  const thinkingRecommended =
    input.intent === "image" ? undefined : submission.effectiveThinkingLevel;

  return {
    ok: true,
    prep_id: prepId,
    artifact_dir: artifactDir,
    intent: input.intent,
    mode_recommended: modeRecommended,
    ...(modelRecommended ? { model_recommended: modelRecommended } : {}),
    ...(thinkingRecommended ? { thinking_level_recommended: thinkingRecommended } : {}),
    recommended_track: recommendedTrack,
    inlined_text: inlineRes.inlinedText,
    ...(inlineRes.inlinedTextBytes !== undefined
      ? { inlined_text_bytes: inlineRes.inlinedTextBytes }
      : {}),
    requires_cdp_upload: requiresCdpUpload,
    final_prompt: inlineRes.finalPrompt,
    prompt_file: promptFile,
    staged_uploads: stagedUploads,
    upload_summary: submission.prepared.upload_summary,
    files: submission.prepared.files,
    skipped_files: submission.prepared.skipped_files,
    warnings: inlineRes.warnings,
    built_in_browser_guide: buildBuiltInBrowserGuide({
      intent: input.intent,
      modeRecommended,
      modelRecommended,
      thinkingRecommended,
      stagedUploads,
      inlinedText: inlineRes.inlinedText,
      requiresCdpUpload,
    }),
  };
}
