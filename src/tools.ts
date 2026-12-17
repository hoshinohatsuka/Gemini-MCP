import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BrowserDriver } from "./driver.js";
import { listRecentJobs } from "./job-store.js";
import { JobManager } from "./jobs.js";
import { ensureChromeRunning, openDailyBrowserWindow } from "./launcher.js";
import { buildRecoveryHint } from "./observation.js";
import { prepareContextForBrowser } from "./prepare-context.js";
import { AppConfig, Logger, toJobError } from "./types.js";

export interface ToolDeps {
  config: AppConfig;
  driver: BrowserDriver;
  jobs: JobManager;
  logger: Logger;
}

function jsonResult(payload: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const jobErr = toJobError(err);
  const recovery = buildRecoveryHint({ status: "failed", error: jobErr });
  return jsonResult(
    {
      ok: false,
      error: jobErr,
      ...(recovery ? { recovery } : {}),
    },
    true
  );
}

function makeProbeDir(homeDir: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return path.join(homeDir, "probe", stamp);
}

function registerStatusTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_status",
    {
      description:
        "Check CDP browser connectivity, Gemini Web login readiness, active mode (chat vs task), active model label, queue state, recent jobs, and config provenance.",
      inputSchema: {
        recent_limit: z
          .number()
          .int()
          .min(0)
          .max(20)
          .optional()
          .default(5)
          .describe("Number of recent jobs from runs history to include (0 omits recent_jobs)."),
      },
    },
    async (args) => {
      try {
        const status = await deps.driver.getStatus();
        const queueState = deps.jobs.getQueueState();
        const runsDir = path.join(deps.config.homeDir, "runs");
        const recentJobs =
          args.recent_limit > 0
            ? await listRecentJobs(runsDir, args.recent_limit, deps.logger)
            : undefined;
        return jsonResult({
          ...status,
          ...queueState,
          ...(recentJobs ? { recent_jobs: recentJobs } : {}),
          ...(deps.config.configLayers ? { config_layers: deps.config.configLayers } : {}),
          ...(deps.config.configProvenance
            ? { config_provenance: deps.config.configProvenance }
            : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

function registerOpenTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_open",
    {
      description:
        "Launch or attach to the persistent visible Chrome window for Gemini Web (default http://127.0.0.1:9222 uses a dedicated persistent profile that preserves Google sign-in without repeated prompts; channel mode 'chrome'/'msedge' attaches to your daily browser). Never bypasses login or CAPTCHA.",
      inputSchema: {
        start_if_needed: z
          .boolean()
          .optional()
          .default(true)
          .describe("Launch Chrome with the persistent profile (or open a Gemini window in daily channel mode) if needed."),
        wait_seconds: z
          .number()
          .min(1)
          .max(120)
          .optional()
          .default(30)
          .describe("Max seconds to wait for CDP readiness after launching."),
        browser: z
          .enum(["chrome", "edge"])
          .optional()
          .default("chrome")
          .describe("Browser executable/channel to use."),
      },
    },
    async (args) => {
      try {
        const overallDeadline = Date.now() + args.wait_seconds * 1000;
        const launch = await ensureChromeRunning(deps.config, {
          startIfNeeded: args.start_if_needed,
          waitSeconds: args.wait_seconds,
          browser: args.browser,
          logger: deps.logger,
        });
        let status = await deps.driver.getStatus();
        if (launch.mode === "channel" && !status.gemini_tab_found && args.start_if_needed) {
          openDailyBrowserWindow(args.browser, deps.config.baseUrl);
          const tabDeadline = Math.min(overallDeadline, Date.now() + 8000);
          while (Date.now() < tabDeadline && !status.gemini_tab_found) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            status = await deps.driver.getStatus();
          }
        }
        const readyDeadline = Math.min(overallDeadline, Date.now() + 15000);
        while (
          Date.now() < readyDeadline &&
          status.cdp_reachable &&
          !status.ok &&
          !status.needs_user_action &&
          (!launch.alreadyRunning || status.gemini_tab_found)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          status = await deps.driver.getStatus();
        }
        return jsonResult({
          ...status,
          already_running: launch.alreadyRunning,
          connection_mode: launch.mode,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

const SHARED_CONTEXT_INPUT_SCHEMA = {
  prompt: z.string().min(1).describe("Structured prompt / requirements / review question / image prompt."),
  intent: z
    .enum(["plan", "architecture", "review", "qa", "light_edit", "image"])
    .optional()
    .default("light_edit")
    .describe(
      "Task intent. plan, architecture, review, and light_edit default to mode='task'; qa and image (Nano Banana 制作图片) are hard-locked to mode='chat'."
    ),
  mode: z
    .enum(["chat", "task"])
    .optional()
    .describe(
      "Gemini Web mode. Defaults to 'task' for plan/architecture/review/light_edit and 'chat' for qa/image. qa and image always require 'chat'."
    ),
  task_reason: z
    .string()
    .optional()
    .describe(
      "Optional note explaining why task mode is used; passed through to the prompt envelope and recorded in metadata when supplied."
    ),
  diff: z
    .string()
    .optional()
    .describe("Optional git diff or patch text to embed when intent='review'."),
  include_changed_files: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Auto-discover modified/staged/untracked non-sensitive workspace files in base_dir via git and upload their full code for Gemini review."
    ),
  include_git_diff: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Auto-extract sanitized git diff from base_dir (excluding sensitive files and build dirs) when explicit diff is omitted."
    ),
  git_base: z
    .string()
    .optional()
    .describe("Optional git base ref (e.g., HEAD~1 or main) used by include_changed_files / include_git_diff."),
  files: z
    .array(z.string())
    .optional()
    .describe("Explicit file paths to include (sensitive files trigger SENSITIVE_FILE_BLOCKED)."),
  directories: z
    .array(z.string())
    .optional()
    .describe("Directories to scan recursively (noise and sensitive files skipped automatically)."),
  base_dir: z
    .string()
    .optional()
    .describe(
      "Workspace root path on disk for resolving relative paths, git discovery, and rendering the uploaded tree. Pass when supplying relative paths or git flags."
    ),
  upload_strategy: z
    .enum(["auto", "attach", "bundle"])
    .optional()
    .default("auto")
    .describe("auto: native if <=10 friendly files, else Markdown context bundle + native media."),
  include_line_numbers: z
    .boolean()
    .optional()
    .describe("Add line numbers inside bundled Markdown files (defaults to true for review)."),
  truncate_large_files: z
    .boolean()
    .optional()
    .default(false)
    .describe("Allow truncating oversized text files instead of failing with FILES_TOO_LARGE."),
  raw_prompt: z
    .boolean()
    .optional()
    .default(false)
    .describe("Send prompt without adding structured plan/review envelope headings."),
  language: z
    .enum(["zh", "en", "auto"])
    .optional()
    .default("zh")
    .describe("Language for structured envelope sections."),
  model: z
    .string()
    .optional()
    .describe(
      "Optional Gemini Web model label; defaults to configured defaultModel (Neon) for non-image intents. Pass 'default' to keep the current UI model."
    ),
  thinking_level: z
    .enum(["default", "low", "medium", "high", "低", "中", "高"])
    .optional()
    .describe(
      "Optional Gemini Web thinking level; defaults to configured defaultThinkingLevel ('high' / 高) for non-image intents."
    ),
};

const SEND_TOOL_INPUT_SCHEMA = {
  ...SHARED_CONTEXT_INPUT_SCHEMA,
  conversation_url: z
    .string()
    .optional()
    .describe("Resume an existing https://gemini.google.com/... conversation thread."),
  continue_job_id: z
    .string()
    .optional()
    .describe(
      "Continue the conversation_url recorded by an earlier job_id (cannot combine with conversation_url or continue_last)."
    ),
  continue_last: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Continue the most recent job's Gemini conversation_url (cannot combine with conversation_url or continue_job_id)."
    ),
  reuse_current: z
    .boolean()
    .optional()
    .default(false)
    .describe("Reuse the active Gemini tab when conversation_url is omitted instead of starting a new chat."),
  force: z
    .boolean()
    .optional()
    .default(false)
    .describe("Allow clearing existing unsent composer draft text."),
  image_output_dir: z
    .string()
    .optional()
    .describe("Optional output directory for saving downloaded Nano Banana images when intent='image' (defaults to <artifact_dir>/images)."),
  include_thinking: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include collapsible thinking/reasoning sections in extracted Markdown."),
  wait_seconds: z
    .number()
    .min(0)
    .max(300)
    .optional()
    .describe(
      "Max seconds to wait synchronously before returning 'pending' with a progress snapshot (default 60; 0 returns immediately). Never resubmit on 'pending'; poll gemini_result."
    ),
};

const PREPARE_TOOL_INPUT_SCHEMA = {
  ...SHARED_CONTEXT_INPUT_SCHEMA,
  inline_text: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Default true: embed bundled text files directly inside final_prompt so Antigravity's built-in browser can .fill() without hitting protected-origin setInputFiles restrictions. Set false to stage raw/bundle files instead."
    ),
  max_inline_context_bytes: z
    .number()
    .int()
    .min(4096)
    .max(524288)
    .optional()
    .default(120000)
    .describe(
      "Max UTF-8 bytes of bundled text context to inline into final_prompt before falling back to recommended_track='cdp'."
    ),
  stage_uploads_dir: z
    .string()
    .optional()
    .describe(
      "Optional directory to copy remaining un-inlined attachments into (e.g., when inline_text=false or media files exist). Note: Antigravity's built-in browser blocks setInputFiles on https://gemini.google.com, so requires_cdp_upload=true recommends Chrome 9222 CDP gemini_send."
    ),
};

function registerSendTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_send",
    {
      description:
        "Send structured requirements, core/modified workspace files, git diffs, or Nano Banana web image prompts over Chrome CDP. plan/architecture/review/light_edit default to mode='task', model='Neon', thinking_level='high' (高); qa and image (Nano Banana 制作图片 + full-size image download) are hard-locked to mode='chat'. Returns JobResult; poll gemini_result(job_id) on 'pending'/'queued'.",
      inputSchema: SEND_TOOL_INPUT_SCHEMA,
    },
    async (args) => {
      try {
        const result = await deps.jobs.submit(args);
        return jsonResult(result, result.status === "failed");
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

function registerResultTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_result",
    {
      description:
        "Fetch the result or bounded <=8 KiB progress observation of a gemini_send job (defaults to the most recent job when job_id is omitted; supports wait_seconds, disk/URL recovery, and observe_only).",
      inputSchema: {
        job_id: z
          .string()
          .min(1)
          .optional()
          .describe("Job ID returned by gemini_send. Omit to inspect the most recent job."),
        wait_seconds: z
          .number()
          .min(0)
          .max(300)
          .optional()
          .default(0)
          .describe("Seconds to wait if job is still pending/queued (ignored when observe_only=true)."),
        observe_only: z
          .boolean()
          .optional()
          .default(false)
          .describe("Return immediately with a bounded <=8 KiB progress snapshot and omit response_markdown."),
      },
    },
    async (args) => {
      try {
        const result = await deps.jobs.getResult(args.job_id, args.wait_seconds, {
          observeOnly: args.observe_only,
        });
        return jsonResult(result, result.status === "failed");
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

function registerCancelTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_cancel",
    {
      description:
        "Cancel a queued or running gemini_send job, clicking Stop in Gemini Web and preserving any partial output.",
      inputSchema: {
        job_id: z.string().min(1).describe("Job ID to cancel."),
      },
    },
    async (args) => {
      try {
        const result = await deps.jobs.cancel(args.job_id);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

function registerInspectTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_inspect_ui",
    {
      description:
        "Read-only DOM diagnostic exporting visible Gemini Web composer buttons, active chips, selector hit counts, and a screenshot for selector calibration.",
      inputSchema: {},
    },
    async () => {
      try {
        const probeDir = makeProbeDir(deps.config.homeDir);
        const report = await deps.driver.inspectUi(probeDir);
        return jsonResult(report);
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

function registerPrepareContextTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "gemini_prepare_context",
    {
      description:
        "Prepare filtered, deduplicated workspace files, Git changed files/diffs, and structured prompt envelopes locally without requiring Chrome CDP. Defaults to inline_text=true so text codebases embed cleanly inside final_prompt for zero-upload `.fill()` submission in Antigravity's built-in browser; automatically sets recommended_track='cdp' (use gemini_send) when media/PDF files or >max_inline_context_bytes bundles require native attachment uploads.",
      inputSchema: PREPARE_TOOL_INPUT_SCHEMA,
    },
    async (args) => {
      try {
        const result = await prepareContextForBrowser(args, deps.config);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

export function registerTools(server: McpServer, deps: ToolDeps): void {
  registerStatusTool(server, deps);
  registerOpenTool(server, deps);
  registerPrepareContextTool(server, deps);
  registerSendTool(server, deps);
  registerResultTool(server, deps);
  registerCancelTool(server, deps);
  registerInspectTool(server, deps);
}
