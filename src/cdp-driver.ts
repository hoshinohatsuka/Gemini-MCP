import fs from "node:fs";
import path from "node:path";
import { Browser, Page, chromium } from "playwright-core";
import {
  assertReadyAndLoggedIn,
  attachFiles,
  clearDraftOrFail,
  insertPromptAndConfirmSend,
  prepareConversationPage,
} from "./cdp-actions.js";
import { executeImageGeneration } from "./cdp-image.js";
import { ensureModeModelAndThinking } from "./cdp-model.js";
import {
  anyVisible,
  collectUiSnapshot,
  detectAuthOrCaptcha,
  detectExistingThreadMode,
  extractLatestResponseMarkdown,
  firstVisible,
  readModelLabel,
  readObservedActiveChips,
  sleep,
} from "./cdp-dom.js";
import { pollStreamToVerdict } from "./cdp-stream.js";
import {
  BrowserDriver,
  ExecuteSendHooks,
  ExecuteSendOutcome,
  ExecuteSendRequest,
  ReadConversationResult,
} from "./driver.js";
import {
  BrowserChannel,
  buildChannelDebuggingHint,
  isBrowserChannel,
  probeCdp,
} from "./launcher.js";
import { verifyObservedMode } from "./mode-guard.js";
import {
  AppConfig,
  InspectReport,
  Logger,
  McpToolError,
  Mode,
  StatusReport,
  toJobError,
} from "./types.js";

function validateGeminiUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpToolError("INVALID_INPUT", `Invalid conversation_url: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "gemini.google.com") {
    throw new McpToolError(
      "INVALID_INPUT",
      `conversation_url must belong to https://gemini.google.com/: got ${rawUrl}`
    );
  }
  return parsed.toString();
}

export class CdpDriver implements BrowserDriver {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private cachedBrowser: Browser | null = null;

  constructor(config: AppConfig, logger: Logger) {
    this.config = config;
    this.logger = logger;
  }

  async close(): Promise<void> {
    if (this.cachedBrowser) {
      const target = this.cachedBrowser;
      this.cachedBrowser = null;
      await target.close().catch(() => {});
    }
  }

  private async runWithChannelBrowser<T>(
    browser: Browser,
    fn: (browser: Browser) => Promise<T>
  ): Promise<T> {
    this.cachedBrowser = browser;
    browser.once("disconnected", () => {
      if (this.cachedBrowser === browser) {
        this.cachedBrowser = null;
      }
    });
    try {
      return await fn(browser);
    } catch (err) {
      if (!browser.isConnected() && this.cachedBrowser === browser) {
        this.cachedBrowser = null;
      }
      throw err;
    }
  }

  private async connectCdpBrowser(endpoint: string, channelMode: boolean): Promise<Browser> {
    const probe = await probeCdp(endpoint, 1500);
    if (!probe.reachable) {
      throw new McpToolError(
        "CDP_UNREACHABLE",
        channelMode
          ? `Daily ${endpoint} browser does not have remote debugging enabled yet.`
          : `Cannot reach Chrome CDP endpoint at ${endpoint}.`,
        {
          hint: channelMode
            ? buildChannelDebuggingHint(endpoint as BrowserChannel)
            : "Call gemini_open(start_if_needed=true) or run scripts/launch-chrome.cmd first.",
        }
      );
    }

    const connectTarget =
      channelMode && probe.webSocketDebuggerUrl ? probe.webSocketDebuggerUrl : endpoint;
    try {
      return await chromium.connectOverCDP(connectTarget, {
        timeout: channelMode ? 60000 : 15000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new McpToolError(
        "CDP_UNREACHABLE",
        channelMode
          ? `Failed to connect to daily ${endpoint} browser at ${connectTarget}: ${msg}`
          : `Failed to connect to Chrome CDP at ${connectTarget}: ${msg}`,
        {
          hint: channelMode
            ? "If Chrome showed a remote debugging authorization prompt, click Allow and retry. Otherwise verify chrome://inspect/#remote-debugging is checked."
            : "Verify Chrome is running on the configured port.",
        }
      );
    }
  }

  private async withBrowser<T>(fn: (browser: Browser) => Promise<T>): Promise<T> {
    const rawEndpoint = this.config.cdpUrl.trim();
    const channelMode = isBrowserChannel(rawEndpoint);
    const endpoint = channelMode ? (rawEndpoint.toLowerCase() as BrowserChannel) : rawEndpoint;

    if (channelMode && this.cachedBrowser?.isConnected()) {
      const browser = this.cachedBrowser;
      try {
        return await fn(browser);
      } catch (err) {
        if (!browser.isConnected() && this.cachedBrowser === browser) {
          this.cachedBrowser = null;
        }
        throw err;
      }
    }

    const browser = await this.connectCdpBrowser(endpoint, channelMode);
    if (channelMode) {
      return this.runWithChannelBrowser(browser, fn);
    }

    try {
      return await fn(browser);
    } finally {
      // For connectOverCDP, browser.close() disconnects the Playwright client without closing Chrome.
      await browser.close().catch(() => {});
    }
  }

  private findGeminiPages(browser: Browser): Page[] {
    const pages: Page[] = [];
    for (const ctx of browser.contexts()) {
      for (const page of ctx.pages()) {
        try {
          const url = page.url();
          if (
            url.startsWith("https://gemini.google.com") ||
            (url.includes("accounts.google.com") && url.includes("gemini.google.com"))
          ) {
            pages.push(page);
          }
        } catch {
          // Ignore closing pages.
        }
      }
    }
    return pages;
  }

  private async getOrOpenGeminiPage(
    browser: Browser,
    options: { targetUrl?: string; navigateIfMissing: boolean }
  ): Promise<Page | null> {
    const existing = this.findGeminiPages(browser);

    if (options.targetUrl) {
      const exact = existing.find((p) => p.url() === options.targetUrl);
      if (exact) {
        await exact.bringToFront().catch(() => {});
        return exact;
      }
    }

    const geminiTab = existing.find((p) => p.url().startsWith("https://gemini.google.com"));
    if (geminiTab) {
      await geminiTab.bringToFront().catch(() => {});
      return geminiTab;
    }

    if (existing.length > 0) {
      await existing[0].bringToFront().catch(() => {});
      return existing[0];
    }

    if (!options.navigateIfMissing) {
      return null;
    }

    const ctx = browser.contexts()[0] ?? (await browser.newContext());
    const page = await ctx.newPage();
    await page.goto(options.targetUrl ?? this.config.baseUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    return page;
  }

  async getStatus(): Promise<StatusReport> {
    const rawEndpoint = this.config.cdpUrl.trim();
    const channelMode = isBrowserChannel(rawEndpoint);
    const probe = await probeCdp(rawEndpoint, 1500);
    if (!probe.reachable) {
      const hint = channelMode
        ? buildChannelDebuggingHint(rawEndpoint.toLowerCase() as BrowserChannel)
        : "Chrome CDP unreachable. Run gemini_open or scripts/launch-chrome.cmd.";
      return {
        ok: false,
        cdp_url: this.config.cdpUrl,
        cdp_reachable: false,
        gemini_tab_found: false,
        window_or_page_ready: false,
        logged_in: false,
        observed_active_chips: [],
        allow_task_mode: this.config.allowTaskMode,
        config_source: this.config.configSource,
        home_dir: this.config.homeDir,
        message: hint,
      };
    }

    return await this.withBrowser(async (browser) => {
      const page = await this.getOrOpenGeminiPage(browser, { navigateIfMissing: false });
      if (!page) {
        return {
          ok: false,
          cdp_url: this.config.cdpUrl,
          cdp_reachable: true,
          browser: probe.browser,
          gemini_tab_found: false,
          window_or_page_ready: false,
          logged_in: false,
          observed_active_chips: [],
          allow_task_mode: this.config.allowTaskMode,
          config_source: this.config.configSource,
          home_dir: this.config.homeDir,
          message: "CDP connected, but no Gemini tab is open yet. Call gemini_open or navigate to https://gemini.google.com/app.",
        };
      }

      const selectors = this.config.selectors;
      const gate = await detectAuthOrCaptcha(page, selectors);
      const composer = gate ? null : await firstVisible(page, selectors.composer);
      const chips = composer ? await readObservedActiveChips(page, selectors) : [];
      const modelLabel = composer ? await readModelLabel(page, selectors) : undefined;

      let observedMode: Mode | "unknown" = "unknown";
      if (composer && chips !== null) {
        const threadMode = await detectExistingThreadMode(page);
        if (threadMode) {
          observedMode = threadMode;
        } else if (verifyObservedMode("task", chips, selectors).ok) {
          observedMode = "task";
        } else if (verifyObservedMode("chat", chips, selectors).ok) {
          observedMode = "chat";
        }
      }

      return {
        ok: !gate && Boolean(composer),
        cdp_url: this.config.cdpUrl,
        cdp_reachable: true,
        browser: probe.browser,
        gemini_tab_found: true,
        window_or_page_ready: Boolean(composer),
        logged_in: gate === null && Boolean(composer),
        ...(gate ? { needs_user_action: gate } : {}),
        url: page.url(),
        observed_mode: observedMode,
        observed_active_chips: chips ?? [],
        model_label: modelLabel,
        default_model: this.config.defaultModel,
        default_thinking_level: this.config.defaultThinkingLevel,
        allow_task_mode: this.config.allowTaskMode,
        config_source: this.config.configSource,
        home_dir: this.config.homeDir,
      };
    });
  }

  async inspectUi(probeDir: string): Promise<InspectReport> {
    fs.mkdirSync(probeDir, { recursive: true });
    return await this.withBrowser(async (browser) => {
      const page = await this.getOrOpenGeminiPage(browser, { navigateIfMissing: true });
      if (!page) {
        throw new McpToolError("CDP_UNREACHABLE", "Failed to open Gemini page for inspection.");
      }
      await sleep(800);

      const selectors = this.config.selectors;
      const gate = await detectAuthOrCaptcha(page, selectors);
      const snapshot = await collectUiSnapshot(page, selectors);
      const screenshotPath = path.join(probeDir, "screenshot.png");
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});

      const dumpPath = path.join(probeDir, "ui-dump.json");
      const report: InspectReport = {
        ok: gate === null,
        probe_dir: probeDir,
        url: snapshot.url,
        title: snapshot.title,
        logged_in: gate === null,
        ...(gate ? { needs_user_action: gate } : {}),
        observed_active_chips: snapshot.observedActiveChips,
        model_label: snapshot.modelLabel,
        selector_hits: snapshot.selectorHits,
        visible_buttons: snapshot.visibleButtons,
        ...(fs.existsSync(screenshotPath) ? { screenshot_path: screenshotPath } : {}),
        dump_path: dumpPath,
      };
      fs.writeFileSync(dumpPath, JSON.stringify(report, null, 2), "utf8");
      return report;
    });
  }

  private async executeStandardTurn(
    browser: Browser,
    page: Page,
    composer: Awaited<ReturnType<typeof assertReadyAndLoggedIn>>,
    req: ExecuteSendRequest,
    hooks: ExecuteSendHooks
  ): Promise<ExecuteSendOutcome> {
    const statusParts = [`mode=${req.mode}`];
    if (req.model) statusParts.push(`model=${req.model}`);
    if (req.thinkingLevel && req.thinkingLevel !== "default") {
      statusParts.push(`thinking=${req.thinkingLevel}`);
    }
    hooks.onProgress?.({
      kind: "phase",
      phase: "verifying_mode",
      detail: statusParts.join(", "),
    });
    const selection = await ensureModeModelAndThinking({
      page,
      requestedMode: req.mode,
      model: req.model,
      modelExplicit: Boolean(req.modelExplicit),
      thinkingLevel: req.thinkingLevel,
      thinkingLevelExplicit: Boolean(req.thinkingLevelExplicit),
      selectors: this.config.selectors,
      artifactDir: req.artifactDir,
      logger: this.logger,
    });
    for (const warnMsg of selection.warnings) {
      hooks.onProgress?.({ kind: "warning", message: warnMsg });
    }
    this.logger.info("executeSend: mode_verified", {
      job_id: req.jobId,
      modeVerified: selection.modeVerified,
      modelLabel: selection.modelLabel,
      thinkingLevelVerified: selection.thinkingLevelVerified,
    });

    if (req.attachedPaths.length > 0) {
      hooks.onProgress?.({
        kind: "phase",
        phase: "uploading",
        detail: `${req.attachedPaths.length} file(s)`,
      });
      await attachFiles({
        browser,
        page,
        attachedPaths: req.attachedPaths,
        selectors: this.config.selectors,
        artifactDir: req.artifactDir,
        logger: this.logger,
      });
      this.logger.info("executeSend: files_attached", {
        job_id: req.jobId,
        count: req.attachedPaths.length,
      });
    }

    hooks.onProgress?.({
      kind: "phase",
      phase: "submitting",
      detail: `prompt_chars=${req.finalPrompt.length}`,
    });
    const beforeResponsesCount = await insertPromptAndConfirmSend({
      browser,
      page,
      composer,
      finalPrompt: req.finalPrompt,
      artifactDir: req.artifactDir,
      jobId: req.jobId,
      config: this.config,
      logger: this.logger,
    });

    return pollStreamToVerdict({
      browser,
      page,
      req,
      hooks,
      beforeResponsesCount,
      modeVerified: selection.modeVerified,
      modelLabel: selection.modelLabel,
      thinkingLevelVerified: selection.thinkingLevelVerified,
      initialWarnings: selection.warnings,
      config: this.config,
      logger: this.logger,
    });
  }

  async executeSend(req: ExecuteSendRequest, hooks: ExecuteSendHooks): Promise<ExecuteSendOutcome> {
    const validatedTargetUrl = req.conversationUrl
      ? validateGeminiUrl(req.conversationUrl)
      : undefined;

    return await this.withBrowser(async (browser) => {
      hooks.onProgress?.({
        kind: "phase",
        phase: "connecting",
        detail: validatedTargetUrl ? "Opening conversation_url" : "Opening Gemini tab",
      });
      const page = await this.getOrOpenGeminiPage(browser, {
        targetUrl: validatedTargetUrl ?? this.config.baseUrl,
        navigateIfMissing: true,
      });
      if (!page) {
        throw new McpToolError("CDP_UNREACHABLE", "No browser page available.");
      }

      await prepareConversationPage(page, {
        targetUrl: validatedTargetUrl,
        reuseCurrent: req.reuseCurrent,
        config: this.config,
      });

      const composer = await assertReadyAndLoggedIn(browser, page, this.config.selectors);
      await clearDraftOrFail({
        page,
        composer,
        selectors: this.config.selectors,
        artifactDir: req.artifactDir,
        force: req.force,
      });

      if (req.intent === "image") {
        return executeImageGeneration({
          browser,
          page,
          composer,
          req,
          hooks,
          config: this.config,
          logger: this.logger,
        });
      }

      return this.executeStandardTurn(browser, page, composer, req, hooks);
    });
  }

  async readConversation(
    conversationUrl: string,
    includeThinking: boolean
  ): Promise<ReadConversationResult> {
    const targetUrl = validateGeminiUrl(conversationUrl);
    try {
      return await this.withBrowser(async (browser) => {
        const page = await this.getOrOpenGeminiPage(browser, {
          targetUrl,
          navigateIfMissing: true,
        });
        if (!page) return { done: false };
        if (page.url() !== targetUrl) {
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        }
        await assertReadyAndLoggedIn(browser, page, this.config.selectors);
        await sleep(800);

        const isStreaming =
          (await anyVisible(page, this.config.selectors.stopButton)) ||
          (await anyVisible(page, this.config.selectors.streamingIndicators));
        if (isStreaming) {
          return { done: false };
        }

        const md = await extractLatestResponseMarkdown(
          page,
          this.config.selectors,
          0,
          includeThinking
        );
        if (!md) {
          return { done: false };
        }
        return { done: true, markdown: md };
      });
    } catch (err) {
      this.logger.warn("readConversation failed", { error: String(err) });
      return { done: false, error: toJobError(err) };
    }
  }
}
