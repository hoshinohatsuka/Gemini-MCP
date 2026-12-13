import fs from "node:fs";
import path from "node:path";
import { Browser, Locator, Page, chromium } from "playwright-core";
import {
  BrowserDriver,
  ExecuteSendHooks,
  ExecuteSendOutcome,
  ExecuteSendRequest,
  ReadConversationResult,
} from "./driver.js";
import { extractMarkdownFromHtml } from "./extractor.js";
import {
  BrowserChannel,
  buildChannelDebuggingHint,
  isBrowserChannel,
  probeCdp,
} from "./launcher.js";
import { filterObservedChips, matchesAnyLabel, ObservedChipCandidate, verifyObservedMode } from "./mode-guard.js";
import { StreamOutcome, StreamVerdict } from "./stream-outcome.js";
import {
  AppConfig,
  InspectReport,
  Logger,
  McpToolError,
  Mode,
  StatusReport,
  toJobError,
} from "./types.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

  private async withBrowser<T>(fn: (browser: Browser) => Promise<T>): Promise<T> {
    const rawEndpoint = this.config.cdpUrl.trim();
    const channelMode = isBrowserChannel(rawEndpoint);
    const endpoint = channelMode
      ? (rawEndpoint.toLowerCase() as BrowserChannel)
      : rawEndpoint;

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

    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(connectTarget, {
        timeout: channelMode ? 60000 : 15000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (channelMode) {
        throw new McpToolError(
          "CDP_UNREACHABLE",
          `Failed to connect to daily ${endpoint} browser at ${connectTarget}: ${msg}`,
          {
            hint: "If Chrome showed a remote debugging authorization prompt, click Allow and retry. Otherwise verify chrome://inspect/#remote-debugging is checked.",
          }
        );
      }
      throw new McpToolError(
        "CDP_UNREACHABLE",
        `Failed to connect to Chrome CDP at ${connectTarget}: ${msg}`,
        {
          hint: "Verify Chrome is running on the configured port.",
        }
      );
    }
    if (channelMode) {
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

  private assertConnected(browser: Browser, page: Page): void {
    if (!browser.isConnected() || page.isClosed()) {
      throw new McpToolError(
        "CDP_UNREACHABLE",
        "Browser or Gemini tab disconnected during operation."
      );
    }
  }

  private async firstMatchingVisibleSelector(
    root: Page | Locator,
    selectors: string[]
  ): Promise<{ selector: string; locator: Locator } | null> {
    for (const sel of selectors) {
      const loc = root.locator(sel);
      const count = await loc.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const item = loc.nth(i);
        if (await item.isVisible().catch(() => false)) {
          return { selector: sel, locator: item };
        }
      }
    }
    return null;
  }

  private async firstVisible(root: Page | Locator, selectors: string[]): Promise<Locator | null> {
    const match = await this.firstMatchingVisibleSelector(root, selectors);
    return match ? match.locator : null;
  }

  private async anyVisible(page: Page, selectors: string[]): Promise<boolean> {
    return (await this.firstVisible(page, selectors)) !== null;
  }

  private async detectAuthOrCaptcha(
    page: Page
  ): Promise<"login_required" | "human_verification_required" | null> {
    const url = page.url();
    const { authUrlPatterns, captchaIndicators, captchaTextPatterns, loginButtonTexts, composer } =
      this.config.selectors;

    if (authUrlPatterns.some((pattern) => url.includes(pattern))) {
      return "login_required";
    }

    if (await this.anyVisible(page, captchaIndicators)) {
      return "human_verification_required";
    }

    const composerVisible = await this.anyVisible(page, composer);
    if (!composerVisible) {
      const bodyText = await page
        .evaluate(() => (document.body?.innerText ?? "").slice(0, 4000))
        .catch(() => "");
      const lowerBody = bodyText.toLowerCase();

      if (captchaTextPatterns.some((p) => lowerBody.includes(p.toLowerCase()))) {
        return "human_verification_required";
      }

      for (const label of loginButtonTexts) {
        const btn = page
          .locator(`a:has-text("${label}"), button:has-text("${label}")`)
          .first();
        if (await btn.isVisible().catch(() => false)) {
          return "login_required";
        }
      }
    }

    return null;
  }

  private async assertReadyAndLoggedIn(browser: Browser, page: Page): Promise<Locator> {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      this.assertConnected(browser, page);
      const gate = await this.detectAuthOrCaptcha(page);
      if (gate === "human_verification_required") {
        throw new McpToolError(
          "HUMAN_VERIFICATION_REQUIRED",
          "Human verification / CAPTCHA detected on Gemini Web. Stopping immediately without bypassing.",
          {
            hint: "Complete the verification manually in the visible Chrome window, then retry.",
          }
        );
      }
      if (gate === "login_required") {
        throw new McpToolError(
          "LOGIN_REQUIRED",
          "Gemini Web requires Google sign-in.",
          {
            hint: "Sign in manually in the visible Chrome window, then retry.",
          }
        );
      }

      const composer = await this.firstVisible(page, this.config.selectors.composer);
      if (composer) {
        return composer;
      }
      await sleep(400);
    }

    throw new McpToolError(
      "LOGIN_REQUIRED",
      "Gemini composer did not become ready within 20s (session may require sign-in or selector update).",
      {
        hint: "Check the visible Chrome window and run gemini_inspect_ui to verify composer selectors.",
      }
    );
  }

  private async readObservedActiveChips(page: Page): Promise<string[] | null> {
    const selectors = this.config.selectors.activeChipSelectors;
    try {
      const rawCandidates = await page.evaluate((chipSelectors) => {
        const root: ParentNode = document.body;
        const collected: Array<{ label: string; inHeaderOrNav: boolean }> = [];
        const seenKeys = new Set<string>();

        const isVisibleEl = (el: Element): boolean => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.visibility !== "hidden" && style.display !== "none";
        };

        for (const sel of chipSelectors) {
          let nodes: NodeListOf<Element>;
          try {
            nodes = root.querySelectorAll(sel);
          } catch {
            continue;
          }
          for (const el of nodes) {
            if (!isVisibleEl(el)) continue;
            if (el.closest("model-response, bard-sidenav, uploader-file-preview-container")) {
              continue;
            }

            const text = (el.textContent ?? "").trim().replace(/\s+/g, " ");
            const aria = (el.getAttribute("aria-label") ?? "").trim().replace(/\s+/g, " ");
            const candidate = text || aria;
            if (candidate && candidate.length <= 80) {
              const inHeaderOrNav = Boolean(el.closest("header, nav"));
              const key = `${inHeaderOrNav ? "1" : "0"}:${candidate}`;
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                collected.push({ label: candidate, inHeaderOrNav });
              }
            }
          }
        }
        return collected;
      }, selectors);
      return filterObservedChips(rawCandidates as ObservedChipCandidate[], this.config.selectors);
    } catch {
      return null;
    }
  }

  private async readModelLabel(page: Page): Promise<string | undefined> {
    const picker = await this.firstVisible(page, this.config.selectors.modelPickerButton);
    if (!picker) return undefined;
    const text = (await picker.innerText().catch(() => "")).trim().replace(/\s+/g, " ");
    const aria = (await picker.getAttribute("aria-label").catch(() => ""))?.trim() ?? "";
    return text || aria || undefined;
  }

  private async captureFailureArtifacts(
    page: Page,
    dir: string,
    prefix: string
  ): Promise<string[]> {
    const saved: string[] = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      const screenshotPath = path.join(dir, `${prefix}-screenshot.png`);
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
      if (fs.existsSync(screenshotPath)) saved.push(screenshotPath);

      const uiDump = await this.collectUiSnapshot(page).catch(() => null);
      if (uiDump) {
        const dumpPath = path.join(dir, `${prefix}-ui-dump.json`);
        fs.writeFileSync(dumpPath, JSON.stringify(uiDump, null, 2), "utf8");
        saved.push(dumpPath);
      }
    } catch {
      // Never mask original error.
    }
    return saved;
  }

  private async collectUiSnapshot(page: Page) {
    const selectorHits: Record<string, Record<string, number>> = {};
    const entries = Object.entries(this.config.selectors) as Array<[string, string[]]>;
    for (const [group, list] of entries) {
      if (!Array.isArray(list) || list.length === 0) continue;
      if (group.endsWith("Patterns") || group.endsWith("Texts") || group.endsWith("Labels")) continue;
      selectorHits[group] = {};
      for (const sel of list) {
        selectorHits[group][sel] = await page.locator(sel).count().catch(() => 0);
      }
    }

    const visibleButtons = await page
      .evaluate(() => {
        const out: Array<{
          text: string;
          ariaLabel: string;
          ariaPressed: string;
          ariaChecked: string;
          dataTestId: string;
          tag: string;
        }> = [];
        const nodes = document.querySelectorAll(
          "button, a[role='button'], [role='menuitem'], [role='menuitemcheckbox']"
        );
        for (const el of nodes) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const style = window.getComputedStyle(el);
          if (style.visibility === "hidden" || style.display === "none") continue;
          if (el.closest("model-response")) continue;
          out.push({
            text: (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 80),
            ariaLabel: (el.getAttribute("aria-label") ?? "").trim().slice(0, 100),
            ariaPressed: el.getAttribute("aria-pressed") ?? "",
            ariaChecked: el.getAttribute("aria-checked") ?? "",
            dataTestId: el.getAttribute("data-test-id") ?? "",
            tag: el.tagName,
          });
        }
        return out.slice(0, 120);
      })
      .catch(() => []);

    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      observedActiveChips: (await this.readObservedActiveChips(page)) ?? [],
      modelLabel: await this.readModelLabel(page),
      selectorHits,
      visibleButtons,
    };
  }

  private async ensureMode(page: Page, requested: Mode, artifactDir: string): Promise<Mode> {
    const selectors = this.config.selectors;
    let chips = await this.readObservedActiveChips(page);
    const initialCheck = verifyObservedMode(requested, chips, selectors);
    if (initialCheck.ok) {
      return initialCheck.mode;
    }

    if (requested === "chat") {
      const chatLabels = selectors.chatModeLabels ?? ["对话", "Chat"];
      const candidates = page.locator(
        "button:not(model-response button):not(bard-sidenav button)"
      );
      const btnCount = await candidates.count().catch(() => 0);
      for (let i = 0; i < btnCount; i++) {
        const btn = candidates.nth(i);
        if (!(await btn.isVisible().catch(() => false))) continue;
        const text = (await btn.innerText().catch(() => "")) || "";
        const aria = (await btn.getAttribute("aria-label").catch(() => "")) || "";
        if (matchesAnyLabel(text, chatLabels) || matchesAnyLabel(aria, chatLabels)) {
          await btn.click({ timeout: 3000 }).catch(() => {});
          await sleep(350);
          chips = await this.readObservedActiveChips(page);
          break;
        }
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        const forbidden = (chips ?? []).filter(
          (label) =>
            matchesAnyLabel(label, selectors.chatForbiddenActiveLabels) ||
            matchesAnyLabel(label, selectors.taskModeLabels)
        );
        if (forbidden.length === 0) break;

        let clicked = false;
        for (const sel of selectors.activeChipSelectors) {
          const loc = page.locator(sel);
          const count = await loc.count().catch(() => 0);
          for (let i = 0; i < count; i++) {
            const item = loc.nth(i);
            if (!(await item.isVisible().catch(() => false))) continue;
            const txt =
              ((await item.innerText().catch(() => "")) ||
                (await item.getAttribute("aria-label").catch(() => "")) ||
                "") ??
              "";
            if (
              matchesAnyLabel(txt, selectors.chatForbiddenActiveLabels) ||
              matchesAnyLabel(txt, selectors.taskModeLabels)
            ) {
              await item.click({ timeout: 3000 }).catch(() => {});
              clicked = true;
              break;
            }
          }
          if (clicked) break;
        }
        if (!clicked) break;
        await sleep(350);
        chips = await this.readObservedActiveChips(page);
      }
    } else {
      // Try direct matching button/chip in page first, then open Tools drawer.
      const clickMatchingControl = async (): Promise<boolean> => {
        const candidates = page.locator("button, [role='menuitem'], [role='menuitemcheckbox']");
        const count = await candidates.count().catch(() => 0);
        for (let i = 0; i < count; i++) {
          const el = candidates.nth(i);
          if (!(await el.isVisible().catch(() => false))) continue;
          const text = (await el.innerText().catch(() => "")) || "";
          const aria = (await el.getAttribute("aria-label").catch(() => "")) || "";
          if (
            matchesAnyLabel(text, selectors.taskModeLabels) ||
            matchesAnyLabel(aria, selectors.taskModeLabels)
          ) {
            await el.click({ timeout: 3000 });
            return true;
          }
        }
        return false;
      };

      let toggled = await clickMatchingControl();
      if (!toggled) {
        const toolsBtn = await this.firstVisible(page, selectors.toolsButton);
        if (toolsBtn) {
          await toolsBtn.click({ timeout: 3000 }).catch(() => {});
          await sleep(400);
          toggled = await clickMatchingControl();
        }
      }
      if (toggled) {
        await sleep(400);
        chips = await this.readObservedActiveChips(page);
      }
    }

    const finalCheck = verifyObservedMode(requested, chips, selectors);
    if (!finalCheck.ok) {
      const artifacts = await this.captureFailureArtifacts(page, artifactDir, "mode-failed");
      throw new McpToolError("MODE_VERIFICATION_FAILED", finalCheck.reason, {
        hint: "Inspect UI labels with gemini_inspect_ui and update selectors.taskModeLabels / chatForbiddenActiveLabels in config/default.json.",
        artifacts,
      });
    }

    return finalCheck.mode;
  }

  private async switchModelIfRequested(
    page: Page,
    modelName: string,
    artifactDir: string
  ): Promise<string | undefined> {
    const picker = await this.firstVisible(page, this.config.selectors.modelPickerButton);
    if (!picker) {
      const artifacts = await this.captureFailureArtifacts(page, artifactDir, "model-picker-missing");
      throw new McpToolError(
        "MODEL_SWITCH_FAILED",
        `Could not locate Gemini model picker to select "${modelName}".`,
        { artifacts }
      );
    }

    const currentLabel = await this.readModelLabel(page);
    if (currentLabel && currentLabel.toLowerCase().includes(modelName.trim().toLowerCase())) {
      return currentLabel;
    }

    await picker.click({ timeout: 3000 });
    await sleep(400);

    const items = page.locator("[role='menuitem'], [role='option'], button.mat-mdc-menu-item");
    const count = await items.count().catch(() => 0);
    let matched = false;
    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const text = (await item.innerText().catch(() => "")).trim();
      if (text.toLowerCase().includes(modelName.trim().toLowerCase())) {
        await item.click({ timeout: 3000 });
        matched = true;
        break;
      }
    }

    if (!matched) {
      await page.keyboard.press("Escape").catch(() => {});
      const artifacts = await this.captureFailureArtifacts(page, artifactDir, "model-not-found");
      throw new McpToolError(
        "MODEL_SWITCH_FAILED",
        `Model "${modelName}" was not found in Gemini model picker menu.`,
        { artifacts }
      );
    }

    await sleep(400);
    return (await this.readModelLabel(page)) ?? modelName;
  }

  private async detectBannerError(page: Page): Promise<{ kind: "rate_limit" | "error"; text: string } | null> {
    const { rateLimitBannerPatterns, errorBannerPatterns } = this.config.selectors;
    const text = await page
      .evaluate(() => {
        const candidates = document.querySelectorAll(
          "[role='alert'], .error-message, .snack-bar-container, simple-snack-bar, mat-snack-bar-container"
        );
        const chunks: string[] = [];
        for (const el of candidates) {
          const t = (el.textContent ?? "").trim();
          if (t) chunks.push(t);
        }
        return chunks.join(" | ").slice(0, 1500);
      })
      .catch(() => "");

    if (!text) return null;
    const lower = text.toLowerCase();
    if (rateLimitBannerPatterns.some((p) => lower.includes(p.toLowerCase()))) {
      return { kind: "rate_limit", text };
    }
    if (errorBannerPatterns.some((p) => lower.includes(p.toLowerCase()))) {
      return { kind: "error", text };
    }
    return null;
  }

  private async attachFiles(
    browser: Browser,
    page: Page,
    attachedPaths: string[],
    artifactDir: string
  ): Promise<void> {
    if (attachedPaths.length === 0) return;

    const countChips = async (): Promise<number> => {
      let total = 0;
      for (const sel of this.config.selectors.attachmentChip) {
        total = Math.max(total, await page.locator(sel).count().catch(() => 0));
      }
      return total;
    };

    const beforeCount = await countChips();
    let uploaded = false;

    const trigger = await this.firstVisible(page, this.config.selectors.uploadTrigger);
    if (trigger) {
      try {
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser", { timeout: 2500 }),
          trigger.click({ timeout: 3000 }),
        ]);
        await chooser.setFiles(attachedPaths);
        uploaded = true;
      } catch {
        // Trigger likely opened an upload menu drawer; click matching upload menu item.
        await sleep(300);
        const menuItems = page.locator("button, [role='menuitem'], [role='option']");
        const count = await menuItems.count().catch(() => 0);
        for (let i = 0; i < count; i++) {
          const item = menuItems.nth(i);
          if (!(await item.isVisible().catch(() => false))) continue;
          const text = (await item.innerText().catch(() => "")) || "";
          const aria = (await item.getAttribute("aria-label").catch(() => "")) || "";
          if (
            matchesAnyLabel(text, this.config.selectors.uploadMenuItemLabels) ||
            matchesAnyLabel(aria, this.config.selectors.uploadMenuItemLabels)
          ) {
            try {
              const [chooser] = await Promise.all([
                page.waitForEvent("filechooser", { timeout: 5000 }),
                item.click({ timeout: 3000 }),
              ]);
              await chooser.setFiles(attachedPaths);
              uploaded = true;
            } catch (err) {
              this.logger.warn("attachFiles: upload menu filechooser failed, falling back to fileInput", {
                error: String(err),
              });
            }
            break;
          }
        }
      }
    }

    if (!uploaded) {
      for (const sel of this.config.selectors.fileInput) {
        const input = page.locator(sel);
        const inputCount = await input.count().catch(() => 0);
        for (let i = 0; i < inputCount; i++) {
          try {
            await input.nth(i).setInputFiles(attachedPaths);
            uploaded = true;
            break;
          } catch (err) {
            this.logger.warn("attachFiles: fileInput fallback attempt failed", {
              selector: sel,
              index: i,
              error: String(err),
            });
          }
        }
        if (uploaded) break;
      }
    }

    if (!uploaded) {
      const artifacts = await this.captureFailureArtifacts(page, artifactDir, "upload-trigger-missing");
      throw new McpToolError(
        "UPLOAD_FAILED",
        "Could not locate Gemini upload trigger or <input type='file'>.",
        { artifacts }
      );
    }

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      this.assertConnected(browser, page);
      const banner = await this.detectBannerError(page);
      if (banner) {
        const artifacts = await this.captureFailureArtifacts(page, artifactDir, "upload-rejected");
        throw new McpToolError("UPLOAD_FAILED", `Gemini rejected file upload: ${banner.text}`, {
          artifacts,
        });
      }
      const afterCount = await countChips();
      if (afterCount >= beforeCount + attachedPaths.length) {
        return;
      }
      await sleep(350);
    }

    const artifacts = await this.captureFailureArtifacts(page, artifactDir, "upload-chips-timeout");
    throw new McpToolError(
      "UPLOAD_FAILED",
      `Timed out waiting for ${attachedPaths.length} attachment preview chip(s) to appear in composer.`,
      {
        hint: "Check attachmentChip selectors via gemini_inspect_ui or inspect the screenshot.",
        artifacts,
      }
    );
  }

  private async countResponses(page: Page): Promise<{ selector: string; count: number }> {
    for (const sel of this.config.selectors.responseContainer) {
      const count = await page.locator(sel).count().catch(() => 0);
      if (count > 0) {
        return { selector: sel, count };
      }
    }
    return { selector: this.config.selectors.responseContainer[0], count: 0 };
  }

  private async extractLatestResponseMarkdown(
    page: Page,
    minIndex: number,
    includeThinking: boolean
  ): Promise<string> {
    for (const sel of this.config.selectors.responseContainer) {
      const loc = page.locator(sel);
      const count = await loc.count().catch(() => 0);
      if (count <= minIndex) continue;
      const html = await loc.nth(count - 1).innerHTML({ timeout: 5000 }).catch(() => "");
      if (!html) continue;
      const md = extractMarkdownFromHtml(html, { includeThinking });
      if (md) return md;
    }
    return "";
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

      const gate = await this.detectAuthOrCaptcha(page);
      const composer = gate ? null : await this.firstVisible(page, this.config.selectors.composer);
      const chips = composer ? await this.readObservedActiveChips(page) : [];
      const modelLabel = composer ? await this.readModelLabel(page) : undefined;

      let observedMode: Mode | "unknown" = "unknown";
      if (composer && chips !== null) {
        if (verifyObservedMode("task", chips, this.config.selectors).ok) {
          observedMode = "task";
        } else if (verifyObservedMode("chat", chips, this.config.selectors).ok) {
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

      const gate = await this.detectAuthOrCaptcha(page);
      const snapshot = await this.collectUiSnapshot(page);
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

      if (validatedTargetUrl) {
        if (page.url() !== validatedTargetUrl) {
          await page.goto(validatedTargetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        }
      } else if (!req.reuseCurrent) {
        const newChatBtn = await this.firstVisible(page, this.config.selectors.newChatButton);
        if (newChatBtn) {
          await newChatBtn.click({ timeout: 5000 }).catch(async () => {
            await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
          });
          await sleep(500);
        } else if (page.url() !== this.config.baseUrl) {
          await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        }
      }

      const composer = await this.assertReadyAndLoggedIn(browser, page);

      const existingDraft = (await composer.innerText().catch(() => "")).trim();
      if (existingDraft && !req.force) {
        const artifacts = await this.captureFailureArtifacts(page, req.artifactDir, "composer-busy");
        throw new McpToolError(
          "COMPOSER_BUSY",
          "Gemini composer already contains unsent text. Refusing to overwrite without force=true.",
          {
            hint: "Clear the draft in Chrome or call gemini_send with force=true.",
            artifacts,
          }
        );
      }
      if (existingDraft && req.force) {
        await composer.click();
        await page.keyboard.press("Control+A").catch(() => {});
        await page.keyboard.press("Backspace").catch(() => {});
      }

      hooks.onProgress?.({
        kind: "phase",
        phase: "verifying_mode",
        detail: req.model ? `mode=${req.mode}, model=${req.model}` : `mode=${req.mode}`,
      });
      const modeVerified = await this.ensureMode(page, req.mode, req.artifactDir);
      let modelLabel = await this.readModelLabel(page);
      this.logger.info("executeSend: mode_verified", {
        job_id: req.jobId,
        modeVerified,
        modelLabel,
      });

      if (req.model) {
        modelLabel = await this.switchModelIfRequested(page, req.model, req.artifactDir);
      }

      if (req.attachedPaths.length > 0) {
        hooks.onProgress?.({
          kind: "phase",
          phase: "uploading",
          detail: `${req.attachedPaths.length} file(s)`,
        });
        await this.attachFiles(browser, page, req.attachedPaths, req.artifactDir);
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

      // Insert prompt cleanly via Playwright keyboard/fill without touching OS clipboard.
      await composer.click({ timeout: 5000 });
      await page.keyboard.insertText(req.finalPrompt);
      await sleep(250);
      let currentText = (await composer.innerText().catch(() => "")).trim();
      if (!currentText) {
        await composer.fill(req.finalPrompt).catch(() => {});
        await sleep(250);
        currentText = (await composer.innerText().catch(() => "")).trim();
      }
      if (!currentText) {
        const artifacts = await this.captureFailureArtifacts(page, req.artifactDir, "insert-failed");
        throw new McpToolError("SEND_FAILED", "Failed to populate prompt text into Gemini composer.", {
          artifacts,
        });
      }
      this.logger.info("executeSend: prompt_inserted", {
        job_id: req.jobId,
        length: currentText.length,
      });

      const beforeResponses = await this.countResponses(page);
      const sendBtn = await this.firstVisible(page, this.config.selectors.sendButton);
      if (sendBtn) {
        await sendBtn.click({ timeout: 5000 });
      } else {
        await page.keyboard.press("Enter");
      }
      this.logger.info("executeSend: send_triggered", {
        job_id: req.jobId,
        usedButton: Boolean(sendBtn),
        beforeResponsesCount: beforeResponses.count,
      });

      // Confirm submission took effect within sendConfirmSeconds.
      const confirmDeadline = Date.now() + this.config.limits.sendConfirmSeconds * 1000;
      let confirmed = false;
      while (Date.now() < confirmDeadline) {
        this.assertConnected(browser, page);
        const composerNow = (await composer.innerText().catch(() => "")).trim();
        const streaming =
          (await this.anyVisible(page, this.config.selectors.stopButton)) ||
          (await this.anyVisible(page, this.config.selectors.streamingIndicators));
        const afterCount = (await this.countResponses(page)).count;
        if (!composerNow || streaming || afterCount > beforeResponses.count) {
          confirmed = true;
          this.logger.info("executeSend: send_confirmed", {
            job_id: req.jobId,
            composerCleared: !composerNow,
            streaming,
            beforeCount: beforeResponses.count,
            afterCount,
          });
          break;
        }
        await sleep(300);
      }

      if (!confirmed) {
        const artifacts = await this.captureFailureArtifacts(page, req.artifactDir, "send-unconfirmed");
        throw new McpToolError(
          "SEND_FAILED",
          "Clicked Send, but composer did not clear and generation did not start.",
          { artifacts }
        );
      }

      let lastReportedUrl = page.url();
      hooks.onConversationUrl(lastReportedUrl);
      hooks.onProgress?.({
        kind: "phase",
        phase: "streaming",
        detail: "Waiting for response stream",
      });

      const responseDeadline = Date.now() + this.config.limits.responseTimeoutSeconds * 1000;
      const stableRequiredMs = this.config.limits.stableSeconds * 1000;
      const streamOutcome = new StreamOutcome({
        stableRequiredMs,
        responseTimeoutSeconds: this.config.limits.responseTimeoutSeconds,
      });
      let lastPollLogMs = 0;
      let lastTextProgressMs = 0;

      const finishFromVerdict = async (verdict: StreamVerdict): Promise<ExecuteSendOutcome> => {
        const finalUrl = page.url();
        if (finalUrl && finalUrl !== lastReportedUrl) {
          lastReportedUrl = finalUrl;
          hooks.onConversationUrl(finalUrl);
        }
        if (verdict.kind === "error") {
          const artifacts = verdict.artifactLabel
            ? await this.captureFailureArtifacts(page, req.artifactDir, verdict.artifactLabel)
            : undefined;
          throw new McpToolError(verdict.code, verdict.message, {
            ...(verdict.hint ? { hint: verdict.hint } : {}),
            ...(artifacts?.length ? { artifacts } : {}),
            ...(verdict.warnings.length
              ? { details: { recovered_warnings: verdict.warnings } }
              : {}),
          });
        }
        return {
          status: verdict.kind,
          ...(verdict.responseMarkdown ? { responseMarkdown: verdict.responseMarkdown } : {}),
          conversationUrl: finalUrl,
          modeVerified,
          modelLabel,
          warnings: verdict.warnings,
        };
      };

      while (Date.now() < responseDeadline) {
        this.assertConnected(browser, page);
        const currentUrl = page.url();
        if (currentUrl !== lastReportedUrl) {
          lastReportedUrl = currentUrl;
          hooks.onConversationUrl(currentUrl);
        }

        if (hooks.isCanceled()) {
          const stopBtn = await this.firstVisible(page, this.config.selectors.stopButton);
          if (stopBtn) {
            await stopBtn.click({ timeout: 3000 }).catch(() => {});
            await sleep(500);
          }
          const partial = await this.extractLatestResponseMarkdown(
            page,
            beforeResponses.count,
            req.includeThinking
          ).catch(() => "");
          streamOutcome.markCanceled(partial);
          return finishFromVerdict(streamOutcome.finalize("canceled", { markdown: partial }));
        }

        const gate = await this.detectAuthOrCaptcha(page);
        if (gate) {
          streamOutcome.markAuthGate(gate);
          return finishFromVerdict(streamOutcome.finalize("auth_gate"));
        }

        const banner = await this.detectBannerError(page);
        if (banner) {
          streamOutcome.markBannerError(banner);
          return finishFromVerdict(streamOutcome.finalize("banner_error"));
        }

        let currentMd = "";
        let isStreaming = true;
        let stopMatch: { selector: string; locator: Locator } | null = null;
        let streamingMatch: { selector: string; locator: Locator } | null = null;

        try {
          currentMd = await this.extractLatestResponseMarkdown(
            page,
            beforeResponses.count,
            req.includeThinking
          );
          stopMatch = await this.firstMatchingVisibleSelector(
            page,
            this.config.selectors.stopButton
          );
          streamingMatch = await this.firstMatchingVisibleSelector(
            page,
            this.config.selectors.streamingIndicators
          );
          isStreaming = Boolean(stopMatch) || Boolean(streamingMatch);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const warnMsg = `Transient DOM poll warning: ${msg}`;
          streamOutcome.recordWarning(warnMsg);
          hooks.onProgress?.({ kind: "warning", message: warnMsg });
          this.logger.warn("executeSend: transient DOM poll warning", {
            job_id: req.jobId,
            error: msg,
          });
          await sleep(1000);
          continue;
        }

        if (Date.now() - lastPollLogMs >= 10000) {
          lastPollLogMs = Date.now();
          const respCounts = await this.countResponses(page);
          this.logger.info("executeSend: poll_tick", {
            job_id: req.jobId,
            url: currentUrl,
            responseCount: respCounts.count,
            mdLen: currentMd.length,
            isStreaming,
            matchedStopSelector: stopMatch?.selector ?? null,
            matchedStreamingSelector: streamingMatch?.selector ?? null,
          });
        }

        const sampleResult = streamOutcome.observeSample({
          markdown: currentMd,
          isStreaming,
          nowMs: Date.now(),
        });
        if (currentMd && (sampleResult.changed || Date.now() - lastTextProgressMs >= 2000)) {
          lastTextProgressMs = Date.now();
          hooks.onProgress?.({
            kind: "text",
            markdown: currentMd,
            incomplete: isStreaming || !sampleResult.completed,
          });
        }
        if (sampleResult.completed) {
          hooks.onProgress?.({
            kind: "phase",
            phase: "extracting",
            detail: `markdown_chars=${currentMd.length}`,
          });
          return finishFromVerdict(streamOutcome.finalize("completed"));
        }

        await sleep(1000);
      }

      this.assertConnected(browser, page);
      const finalMd = await this.extractLatestResponseMarkdown(
        page,
        beforeResponses.count,
        req.includeThinking
      ).catch(() => "");
      const finalStreaming = await Promise.all([
        this.anyVisible(page, this.config.selectors.stopButton),
        this.anyVisible(page, this.config.selectors.streamingIndicators),
      ])
        .then(([stopVis, indVis]) => stopVis || indVis)
        .catch(() => true);

      return finishFromVerdict(
        streamOutcome.finalize("hard_timeout", {
          markdown: finalMd,
          isStreaming: finalStreaming,
          nowMs: Date.now(),
        })
      );
    });
  }

  async readConversation(conversationUrl: string, includeThinking: boolean): Promise<ReadConversationResult> {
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
        await this.assertReadyAndLoggedIn(browser, page);
        await sleep(800);

        const isStreaming =
          (await this.anyVisible(page, this.config.selectors.stopButton)) ||
          (await this.anyVisible(page, this.config.selectors.streamingIndicators));
        if (isStreaming) {
          return { done: false };
        }

        const md = await this.extractLatestResponseMarkdown(page, 0, includeThinking);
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
