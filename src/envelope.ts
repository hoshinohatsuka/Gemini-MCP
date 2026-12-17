import { FileManifestEntry, Intent, OutputLanguage, UploadSummary } from "./types.js";

function resolveLanguage(language: OutputLanguage, prompt: string): "zh" | "en" {
  if (language === "zh" || language === "en") return language;
  return /[\u4e00-\u9fff]/.test(prompt) ? "zh" : "en";
}

function safeFenceFor(text: string): string {
  const matches = text.match(/`{3,}/g) ?? [];
  const maxLen = matches.reduce((max, m) => Math.max(max, m.length), 2);
  return "`".repeat(maxLen + 1);
}

function buildIntentSectionInstructions(params: {
  intent: Intent;
  lang: "zh" | "en";
  hasFiles: boolean;
  hasDiff: boolean;
}): string[] {
  const { intent, lang, hasFiles, hasDiff } = params;
  const isPlan = intent === "plan" || intent === "architecture";
  const isReview = intent === "review";

  if (lang === "zh") {
    const sections = [
      "[Antigravity 协同上下文说明]\n" +
        "你收到的是本地由 Antigravity 整理好的需求与只读文件上下文/附件。\n" +
        "边界约定：你当前处于只读咨询/规划模式，没有本地文件系统或终端访问权限；请基于提供的上下文直接输出精确、可执行的结论，不要假定自己修改了文件或执行过命令。",
    ];
    if (isPlan) {
      const hint = hasFiles
        ? "请先仔细阅读随附的项目核心文件内容，并基于具体文件路径与符号名制定可执行方案。\n"
        : "";
      sections.push(
        hint +
          "请严格按以下 Markdown 小节结构输出：\n## 结论\n## 方案与架构\n## 分步实施计划\n## 风险与待确认\n## 验收标准"
      );
    } else if (isReview) {
      const hint =
        hasFiles || hasDiff
          ? "请重点核查随附修改后源码与 Diff 的正确性、边界条件、回归风险及与方案的一致性。\n"
          : "";
      sections.push(
        hint +
          "请严格按以下 Markdown 小节结构输出代码/方案审查，并在问题中注明 `文件:行号`：\n## 总体判断\n## 阻断性问题\n## 建议修改\n## 可忽略\n## 待确认"
      );
    }
    return sections;
  }

  const sections = [
    "[Antigravity Handoff Context]\n" +
      "You are receiving requirements and read-only file context prepared locally by Antigravity.\n" +
      "Boundary: You have no direct local filesystem or shell access. Provide concrete, actionable output based strictly on the provided context without claiming to have edited files or run commands.",
  ];
  if (isPlan) {
    const hint = hasFiles
      ? "Inspect the attached core project files first and ground every step in exact file paths and symbols.\n"
      : "";
    sections.push(
      hint +
        "Structure your response with these exact Markdown headings:\n## Summary\n## Architecture & Design\n## Step-by-Step Implementation Plan\n## Risks & Open Questions\n## Acceptance Criteria"
    );
  } else if (isReview) {
    const hint =
      hasFiles || hasDiff
        ? "Carefully inspect the uploaded modified source files and diff for bugs, edge cases, regressions, and alignment with the plan.\n"
        : "";
    sections.push(
      hint +
        "Structure your review with these exact Markdown headings and cite `file:line` for findings:\n## Overall Verdict\n## Blocking Issues\n## Suggested Improvements\n## Minor / Nits\n## Open Questions"
    );
  }
  return sections;
}

export function buildPromptEnvelope(params: {
  prompt: string;
  intent: Intent;
  taskReason?: string;
  diff?: string;
  language: OutputLanguage;
  files: FileManifestEntry[];
  strategyUsed: UploadSummary["strategy_used"];
  rawPrompt: boolean;
}): string {
  const trimmedPrompt = params.prompt.trim();
  const trimmedDiff = params.diff?.trim();

  if (params.rawPrompt || params.intent === "image") {
    if (!trimmedDiff) return trimmedPrompt;
    const fence = safeFenceFor(trimmedDiff);
    return `${trimmedPrompt}\n\n${fence}diff\n${trimmedDiff}\n${fence}`;
  }

  const lang = resolveLanguage(params.language, trimmedPrompt);
  const parts = buildIntentSectionInstructions({
    intent: params.intent,
    lang,
    hasFiles: params.files.length > 0,
    hasDiff: Boolean(trimmedDiff),
  });

  if (params.files.length > 0) {
    const fileLines = params.files.slice(0, 40).map((f) => `- \`${f.path}\` (${f.delivery}, ${f.bytes} bytes)`);
    const heading =
      lang === "zh"
        ? `随附上下文文件（共 ${params.files.length} 项，传输方式：${params.strategyUsed}）：`
        : `Attached context files (${params.files.length} total, delivery: ${params.strategyUsed}):`;
    parts.push(`${heading}\n${fileLines.join("\n")}`);
  }

  const trimmedReason = params.taskReason?.trim();
  if (trimmedReason) {
    parts.push(
      lang === "zh" ? `## Task 原因说明\n${trimmedReason}` : `## Task Reason\n${trimmedReason}`
    );
  }

  parts.push(lang === "zh" ? `## 任务需求\n${trimmedPrompt}` : `## Request\n${trimmedPrompt}`);

  if (trimmedDiff) {
    const fence = safeFenceFor(trimmedDiff);
    parts.push(
      `${lang === "zh" ? "## 待审查 Diff" : "## Diff Under Review"}\n${fence}diff\n${trimmedDiff}\n${fence}`
    );
  }

  return parts.join("\n\n");
}
