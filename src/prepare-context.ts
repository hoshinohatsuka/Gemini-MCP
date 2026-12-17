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

function buildBuiltInBrowserGuide(params: {
  intent: Intent;
  modeRecommended: Mode;
  modelRecommended?: string;
  thinkingRecommended?: ThinkingLevel;
  stagedUploads: StagedUploadEntry[];
}): string[] {
  const { intent, modeRecommended, modelRecommended, thinkingRecommended, stagedUploads } = params;
  const uploadHint =
    stagedUploads.length > 0
      ? `Upload staged file(s) via '+' -> '上传文件' (pass bare single-segment names: ${stagedUploads.map((u) => u.filename).join(", ")}).`
      : "No file upload required unless adding visual references.";

  if (intent === "image") {
    return [
      "Open or reuse a dedicated Antigravity `browser` subagent (`Role=\"Gemini Web Assistant\"`, `Model=\"flash\"`) targeting `https://gemini.google.com/app` in an isolated tab so project tabs remain undisturbed.",
      "Ensure `对话` (Chat) mode is active, click `+` (`上传和工具`) -> `制作图片` (`menuitemcheckbox`), and confirm the `图片` (banana icon) chip appears.",
      uploadHint,
      "Populate the image prompt via `.fill(final_prompt)` (narrow built-in browser viewports can hit `no_own_hit_point` on `.click()`), then click `发送`.",
      "Wait until `停止回答` disappears and `<generated-image> img.image.loaded` renders, then click `更多选项` (`...`) -> `下载` to save the full-resolution image (pause and ask the user if Google sign-in or download permission prompt appears).",
    ];
  }

  if (modeRecommended === "task") {
    const targetThink = thinkingRecommended && thinkingRecommended !== "default" ? thinkingRecommended : "high";
    return [
      "Open or reuse a dedicated Antigravity `browser` subagent (`Role=\"Gemini Web Assistant\"`, `Model=\"flash\"`) targeting `https://gemini.google.com/app` in an isolated tab so project tabs remain undisturbed.",
      `On a new thread, ensure \`对话\` view first so the thinking submenu is visible, open \`bard-mode-menu-button\`, select "${modelRecommended ?? "Neon"}" and hover \`思考等级\` -> pick "${targetThink}" (高/中/低), then click \`任务\` and re-check the model stays "${modelRecommended ?? "Neon"}".`,
      uploadHint,
      "Populate the prompt via `.fill(final_prompt)`, click `发送`, wait for `停止回答` to clear, and read the full `<model-response>` Markdown carefully.",
      "Reuse this same `browser` subagent via `send_message` after local edits to run follow-up changed-file `review` in the same thread.",
    ];
  }

  return [
    "Open or reuse a dedicated Antigravity `browser` subagent (`Role=\"Gemini Web Assistant\"`, `Model=\"flash\"`) targeting `https://gemini.google.com/app` in an isolated tab.",
    `Verify \`对话\` (Chat) mode, select "${modelRecommended ?? "Neon"}" and thinking level "${thinkingRecommended ?? "high"}".`,
    uploadHint,
    "Populate the prompt via `.fill(final_prompt)`, click `发送`, wait for completion, and read `<model-response>`.",
  ];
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
    upload_strategy: input.upload_strategy,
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

  const promptFile = path.join(artifactDir, "prompt.md");
  fs.writeFileSync(promptFile, submission.finalPrompt, "utf8");
  fs.writeFileSync(
    path.join(artifactDir, "manifest.json"),
    JSON.stringify(
      {
        prep_id: prepId,
        intent: input.intent,
        mode_recommended: modeRecommended,
        upload_summary: submission.prepared.upload_summary,
        files: submission.prepared.files,
        skipped_files: submission.prepared.skipped_files,
      },
      null,
      2
    ),
    "utf8"
  );

  const stagedUploads = stageAttachedFiles(
    submission.prepared.attached_paths,
    input.stage_uploads_dir
  );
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
    final_prompt: submission.finalPrompt,
    prompt_file: promptFile,
    staged_uploads: stagedUploads,
    upload_summary: submission.prepared.upload_summary,
    files: submission.prepared.files,
    skipped_files: submission.prepared.skipped_files,
    warnings: submission.prepared.warnings,
    built_in_browser_guide: buildBuiltInBrowserGuide({
      intent: input.intent,
      modeRecommended,
      modelRecommended,
      thinkingRecommended,
      stagedUploads,
    }),
  };
}
