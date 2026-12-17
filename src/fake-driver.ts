import fs from "node:fs";
import path from "node:path";
import { BrowserDriver, ExecuteSendHooks, ExecuteSendOutcome, ExecuteSendRequest, ReadConversationResult } from "./driver.js";
import { verifyObservedMode } from "./mode-guard.js";
import { AppConfig, InspectReport, McpToolError, StatusReport } from "./types.js";

const FAKE_ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWAAAAABJRU5ErkJggg==",
  "base64"
);

export interface FakeScenarioConfig {
  behavior?: "fast" | "slow" | "fail_mode" | "error" | "login_required";
  delayMs?: number;
  replyMarkdown?: string;
  partialMarkdown?: string;
  conversationUrl?: string;
  modelLabel?: string;
}

export class FakeDriver implements BrowserDriver {
  private readonly config: AppConfig;
  private readonly scenario: FakeScenarioConfig;
  private readonly conversations = new Map<string, string>();

  constructor(config: AppConfig, scenario: FakeScenarioConfig = {}) {
    this.config = config;
    this.scenario = scenario;
  }

  static fromEnv(config: AppConfig): FakeDriver {
    const raw = process.env.GEMINI_FAKE_SCENARIO?.trim();
    let parsed: FakeScenarioConfig = {};
    if (raw) {
      parsed = JSON.parse(raw) as FakeScenarioConfig;
    }
    return new FakeDriver(config, parsed);
  }

  seedConversation(url: string, markdown: string): void {
    this.conversations.set(url, markdown);
  }

  async getStatus(): Promise<StatusReport> {
    const loginRequired = this.scenario.behavior === "login_required";
    return {
      ok: !loginRequired,
      cdp_url: this.config.cdpUrl,
      cdp_reachable: true,
      browser: "FakeChrome/130.0",
      gemini_tab_found: true,
      window_or_page_ready: !loginRequired,
      logged_in: !loginRequired,
      ...(loginRequired ? { needs_user_action: "login_required" as const } : {}),
      url: this.scenario.conversationUrl ?? this.config.baseUrl,
      observed_mode: "chat",
      observed_active_chips: [],
      model_label: this.scenario.modelLabel ?? this.config.defaultModel ?? "Neon",
      default_model: this.config.defaultModel,
      default_thinking_level: this.config.defaultThinkingLevel,
      allow_task_mode: this.config.allowTaskMode,
      config_source: this.config.configSource,
      home_dir: this.config.homeDir,
    };
  }

  async inspectUi(probeDir: string): Promise<InspectReport> {
    fs.mkdirSync(probeDir, { recursive: true });
    const dumpPath = path.join(probeDir, "ui-dump.json");
    const report: InspectReport = {
      ok: true,
      probe_dir: probeDir,
      url: this.config.baseUrl,
      title: "Google Gemini (Fake)",
      logged_in: true,
      observed_active_chips: [],
      model_label: this.scenario.modelLabel ?? "2.5 Pro",
      selector_hits: {
        composer: { "rich-textarea div.ql-editor[contenteditable='true']": 1 },
        sendButton: { "button[aria-label*='发送']": 1 },
      },
      visible_buttons: [
        {
          text: "工具",
          ariaLabel: "工具",
          ariaPressed: "",
          ariaChecked: "",
          dataTestId: "toolbox-drawer-button",
          tag: "BUTTON",
        },
      ],
      dump_path: dumpPath,
    };
    fs.writeFileSync(dumpPath, JSON.stringify(report, null, 2), "utf8");
    return report;
  }

  private buildFakeOutcome(
    req: ExecuteSendRequest,
    status: "done" | "canceled",
    url: string,
    markdown: string,
    warnings: string[],
    savedImages?: ExecuteSendOutcome["savedImages"]
  ): ExecuteSendOutcome {
    const thinkingLevelVerified =
      req.intent !== "image" && req.thinkingLevel && req.thinkingLevel !== "default"
        ? req.thinkingLevel
        : undefined;
    const defaultModelLabel =
      req.intent === "image"
        ? "Nano Banana"
        : (req.model ?? this.scenario.modelLabel ?? this.config.defaultModel ?? "Neon");
    return {
      status,
      responseMarkdown: markdown,
      conversationUrl: url,
      modeVerified: req.mode,
      modelLabel: defaultModelLabel,
      ...(thinkingLevelVerified ? { thinkingLevelVerified } : {}),
      ...(savedImages?.length ? { savedImages } : {}),
      warnings,
    };
  }

  private async waitDuringFakeGeneration(
    req: ExecuteSendRequest,
    hooks: ExecuteSendHooks,
    url: string,
    totalDelay: number
  ): Promise<ExecuteSendOutcome | null> {
    const stepMs = 20;
    for (let elapsed = 0; elapsed < totalDelay; elapsed += stepMs) {
      if (hooks.isCanceled()) {
        const partial =
          this.scenario.partialMarkdown ??
          `## 结论\n\n[Partial response before cancel for ${req.jobId}]`;
        this.conversations.set(url, partial);
        return this.buildFakeOutcome(req, "canceled", url, partial, [
          "Canceled during generation; partial output captured.",
        ]);
      }
      if (this.scenario.behavior === "slow" && elapsed === 0) {
        const chunk =
          this.scenario.partialMarkdown ??
          `## Progress\n\nGenerating response for \`${req.jobId}\`...`;
        hooks.onProgress?.({ kind: "text", markdown: chunk, incomplete: true });
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(stepMs, totalDelay - elapsed)));
    }
    return null;
  }

  private resolveFakeReply(req: ExecuteSendRequest): {
    md: string;
    savedImages?: ExecuteSendOutcome["savedImages"];
  } {
    if (this.scenario.replyMarkdown) {
      return { md: this.scenario.replyMarkdown };
    }
    if (req.intent !== "image") {
      return {
        md: `## 结论\n\nFake reply for job \`${req.jobId}\` (mode=${req.mode}, attachments=${req.attachedPaths.length}).`,
      };
    }
    const outDir = path.resolve(req.imageOutputDir ?? path.join(req.artifactDir, "images"));
    fs.mkdirSync(outDir, { recursive: true });
    const filename = `fake-nano-banana-${req.jobId}.png`;
    const destPath = path.join(outDir, filename);
    fs.writeFileSync(destPath, FAKE_ONE_BY_ONE_PNG);
    return {
      md: `Generated Nano Banana image saved to:\n- \`${destPath}\` (${FAKE_ONE_BY_ONE_PNG.length} bytes)`,
      savedImages: [{ path: destPath, filename, bytes: FAKE_ONE_BY_ONE_PNG.length, source: "download" }],
    };
  }

  async executeSend(req: ExecuteSendRequest, hooks: ExecuteSendHooks): Promise<ExecuteSendOutcome> {
    hooks.onProgress?.({ kind: "phase", phase: "connecting", detail: "Fake Chrome CDP" });
    const behavior = this.scenario.behavior ?? "fast";
    if (behavior === "login_required") {
      throw new McpToolError("LOGIN_REQUIRED", "Fake login required.");
    }

    const url = req.conversationUrl ?? this.scenario.conversationUrl ?? `https://gemini.google.com/app/${req.jobId}`;
    hooks.onConversationUrl(url);
    hooks.onProgress?.({ kind: "phase", phase: "verifying_mode", detail: `mode=${req.mode}` });

    if (behavior === "fail_mode") {
      const check = verifyObservedMode(req.mode, ["任务模式"], this.config.selectors);
      throw new McpToolError("MODE_VERIFICATION_FAILED", check.ok ? "Unexpected mode match" : check.reason);
    }
    if (behavior === "error") {
      throw new McpToolError("GENERATION_ERROR", "Fake Gemini generation error banner detected.");
    }

    hooks.onProgress?.({ kind: "phase", phase: "submitting", detail: `prompt_chars=${req.finalPrompt.length}` });
    hooks.onProgress?.({ kind: "phase", phase: "streaming", detail: "Generating fake reply" });

    const totalDelay = this.scenario.delayMs ?? (behavior === "slow" ? 400 : 10);
    const canceledOutcome = await this.waitDuringFakeGeneration(req, hooks, url, totalDelay);
    if (canceledOutcome) return canceledOutcome;

    const { md, savedImages } = this.resolveFakeReply(req);
    this.conversations.set(url, md);
    hooks.onProgress?.({ kind: "text", markdown: md, incomplete: false });
    hooks.onProgress?.({ kind: "phase", phase: "extracting", detail: `markdown_chars=${md.length}` });

    return this.buildFakeOutcome(req, "done", url, md, [], savedImages);
  }

  async readConversation(conversationUrl: string): Promise<ReadConversationResult> {
    const existing = this.conversations.get(conversationUrl);
    if (existing) {
      return { done: true, markdown: existing };
    }
    return { done: false };
  }
}
