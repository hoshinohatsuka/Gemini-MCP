import { Browser, Locator, Page } from "playwright-core";
import {
  anyVisible,
  captureFailureArtifacts,
  countResponses,
  detectBannerError,
  detectExistingThreadMode,
  dismissBenignOverlayAndRetry,
  firstVisible,
  readModelLabel,
  readObservedActiveChips,
  sleep,
  throwIfAuthOrCaptcha,
} from "./cdp-dom.js";
import { matchesAnyLabel, verifyObservedMode } from "./mode-guard.js";
import {
  AppConfig,
  Logger,
  McpToolError,
  Mode,
  SelectorsConfig,
} from "./types.js";

export function assertConnected(browser: Browser, page: Page): void {
  if (!browser.isConnected() || page.isClosed()) {
    throw new McpToolError(
      "CDP_UNREACHABLE",
      "Browser or Gemini tab disconnected during operation."
    );
  }
}

export async function assertReadyAndLoggedIn(
  browser: Browser,
  page: Page,
  selectors: SelectorsConfig
): Promise<Locator> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    assertConnected(browser, page);
    await throwIfAuthOrCaptcha(page, selectors);

    const composer = await firstVisible(page, selectors.composer);
    if (composer) {
      return composer;
    }
    await sleep(400);
  }

  throw new McpToolError(
    "LOGIN_REQUIRED",
    "Gemini composer did not become ready within 20s (session may require sign-in or selector update).",
    { hint: "Check the visible Chrome window and run gemini_inspect_ui to verify composer selectors." }
  );
}

async function clickChatModeButton(page: Page, selectors: SelectorsConfig): Promise<boolean> {
  const chatLabels = selectors.chatModeLabels ?? ["对话", "Chat"];
  const candidates = page.locator("button:not(model-response button):not(bard-sidenav button)");
  const btnCount = await candidates.count().catch(() => 0);
  for (let i = 0; i < btnCount; i++) {
    const btn = candidates.nth(i);
    if (!(await btn.isVisible().catch(() => false))) continue;
    const text = (await btn.innerText().catch(() => "")) || "";
    const aria = (await btn.getAttribute("aria-label").catch(() => "")) || "";
    if (matchesAnyLabel(text, chatLabels) || matchesAnyLabel(aria, chatLabels)) {
      await btn.click({ timeout: 3000 }).catch(() => {});
      await sleep(350);
      return true;
    }
  }
  return false;
}

async function clickFirstForbiddenChip(page: Page, selectors: SelectorsConfig): Promise<boolean> {
  for (const sel of selectors.activeChipSelectors) {
    const loc = page.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const item = loc.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const txt =
        (await item.innerText().catch(() => "")) ||
        (await item.getAttribute("aria-label").catch(() => "")) ||
        "";
      if (
        matchesAnyLabel(txt, selectors.chatForbiddenActiveLabels) ||
        matchesAnyLabel(txt, selectors.taskModeLabels)
      ) {
        await item.click({ timeout: 3000 }).catch(() => {});
        return true;
      }
    }
  }
  return false;
}

async function ensureChatMode(
  page: Page,
  selectors: SelectorsConfig,
  initialChips: string[] | null
): Promise<string[] | null> {
  let chips = initialChips;
  if (await clickChatModeButton(page, selectors)) {
    chips = await readObservedActiveChips(page, selectors);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const forbidden = (chips ?? []).filter(
      (label) =>
        matchesAnyLabel(label, selectors.chatForbiddenActiveLabels) ||
        matchesAnyLabel(label, selectors.taskModeLabels)
    );
    if (forbidden.length === 0) break;
    if (!(await clickFirstForbiddenChip(page, selectors))) break;
    await sleep(350);
    chips = await readObservedActiveChips(page, selectors);
  }

  return chips;
}

async function clickTaskModeControl(page: Page, selectors: SelectorsConfig): Promise<boolean> {
  const candidates = page.locator(
    "button:not(model-response button):not(bard-sidenav button), [role='menuitem']:not(model-response [role='menuitem']):not(bard-sidenav [role='menuitem']), [role='menuitemcheckbox']:not(model-response [role='menuitemcheckbox']):not(bard-sidenav [role='menuitemcheckbox']), gem-menu-item:not(model-response gem-menu-item):not(bard-sidenav gem-menu-item)"
  );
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
      const pressed = (await el.getAttribute("aria-pressed").catch(() => "")) || "";
      const checked = (await el.getAttribute("aria-checked").catch(() => "")) || "";
      if (pressed === "true" || checked === "true") {
        return true;
      }
      try {
        await el.click({ timeout: 3000 });
      } catch {
        const retried = await dismissBenignOverlayAndRetry(
          page,
          el,
          selectors,
          undefined,
          "clickTaskModeControl"
        );
        if (!retried) return false;
      }
      return true;
    }
  }
  return false;
}

async function ensureTaskMode(
  page: Page,
  selectors: SelectorsConfig,
  initialChips: string[] | null
): Promise<string[] | null> {
  // Wait briefly for Gemini Web's composer mode pills ([对话] / [任务]) to hydrate after initial navigation.
  const hydrateDeadline = Date.now() + 4500;
  let toggled = false;
  while (Date.now() < hydrateDeadline) {
    toggled = await clickTaskModeControl(page, selectors);
    if (toggled) break;
    await sleep(300);
  }

  if (!toggled) {
    const toolsBtn = await firstVisible(page, selectors.toolsButton);
    if (toolsBtn) {
      await toolsBtn.click({ timeout: 3000 }).catch(() => {});
      await sleep(400);
      toggled = await clickTaskModeControl(page, selectors);
      if (!toggled) {
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
  }
  if (!toggled) return initialChips;

  const verifyDeadline = Date.now() + 2500;
  let chips = await readObservedActiveChips(page, selectors);
  while (Date.now() < verifyDeadline && !verifyObservedMode("task", chips, selectors).ok) {
    await sleep(250);
    chips = await readObservedActiveChips(page, selectors);
  }
  return chips;
}

export async function ensureMode(
  page: Page,
  requested: Mode,
  selectors: SelectorsConfig,
  artifactDir: string
): Promise<Mode> {
  const existingMode = await detectExistingThreadMode(page);
  if (existingMode) {
    if (existingMode === requested) {
      return existingMode;
    }
    const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "mode-failed");
    throw new McpToolError(
      "MODE_VERIFICATION_FAILED",
      `Existing Gemini thread is locked to '${existingMode}' mode and cannot switch to '${requested}'.`,
      {
        hint: `Existing Gemini conversation threads lock their initial mode. Omit conversation_url/continue_last to start a new thread, or pass mode='${existingMode}'.`,
        artifacts,
      }
    );
  }

  let chips = await readObservedActiveChips(page, selectors);
  const initialCheck = verifyObservedMode(requested, chips, selectors);
  if (initialCheck.ok) {
    return initialCheck.mode;
  }

  chips =
    requested === "chat"
      ? await ensureChatMode(page, selectors, chips)
      : await ensureTaskMode(page, selectors, chips);

  const finalCheck = verifyObservedMode(requested, chips, selectors);
  if (!finalCheck.ok) {
    const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "mode-failed");
    throw new McpToolError("MODE_VERIFICATION_FAILED", finalCheck.reason, {
      hint: "Inspect UI labels with gemini_inspect_ui and update selectors.taskModeLabels / chatForbiddenActiveLabels in config/default.json.",
      artifacts,
    });
  }

  return finalCheck.mode;
}

export async function switchModelIfRequested(
  page: Page,
  selectors: SelectorsConfig,
  modelName: string,
  artifactDir: string
): Promise<string | undefined> {
  const picker = await firstVisible(page, selectors.modelPickerButton);
  if (!picker) {
    const artifacts = await captureFailureArtifacts(
      page,
      selectors,
      artifactDir,
      "model-picker-missing"
    );
    throw new McpToolError(
      "MODEL_SWITCH_FAILED",
      `Could not locate Gemini model picker to select "${modelName}".`,
      { artifacts }
    );
  }

  const currentLabel = await readModelLabel(page, selectors);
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
    const artifacts = await captureFailureArtifacts(
      page,
      selectors,
      artifactDir,
      "model-not-found"
    );
    throw new McpToolError(
      "MODEL_SWITCH_FAILED",
      `Model "${modelName}" was not found in Gemini model picker menu.`,
      { artifacts }
    );
  }

  await sleep(400);
  return (await readModelLabel(page, selectors)) ?? modelName;
}

async function tryAttachViaUploadMenu(
  page: Page,
  attachedPaths: string[],
  selectors: SelectorsConfig,
  logger: Logger
): Promise<boolean> {
  await sleep(300);
  const menuItems = page.locator("button, [role='menuitem'], [role='option']");
  const count = await menuItems.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const item = menuItems.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const text = (await item.innerText().catch(() => "")) || "";
    const aria = (await item.getAttribute("aria-label").catch(() => "")) || "";
    if (
      matchesAnyLabel(text, selectors.uploadMenuItemLabels) ||
      matchesAnyLabel(aria, selectors.uploadMenuItemLabels)
    ) {
      try {
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser", { timeout: 5000 }),
          item.click({ timeout: 3000 }),
        ]);
        await chooser.setFiles(attachedPaths);
        return true;
      } catch (err) {
        logger.warn("attachFiles: upload menu filechooser failed, falling back to fileInput", {
          error: String(err),
        });
        return false;
      }
    }
  }
  return false;
}

async function tryAttachViaTrigger(
  page: Page,
  attachedPaths: string[],
  selectors: SelectorsConfig,
  logger: Logger
): Promise<boolean> {
  const trigger = await firstVisible(page, selectors.uploadTrigger);
  if (!trigger) return false;
  try {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 2500 }),
      trigger.click({ timeout: 3000 }),
    ]);
    await chooser.setFiles(attachedPaths);
    return true;
  } catch {
    return tryAttachViaUploadMenu(page, attachedPaths, selectors, logger);
  }
}

async function tryAttachViaFileInput(
  page: Page,
  attachedPaths: string[],
  selectors: SelectorsConfig,
  logger: Logger
): Promise<boolean> {
  for (const sel of selectors.fileInput) {
    const input = page.locator(sel);
    const inputCount = await input.count().catch(() => 0);
    for (let i = 0; i < inputCount; i++) {
      try {
        await input.nth(i).setInputFiles(attachedPaths);
        return true;
      } catch (err) {
        logger.warn("attachFiles: fileInput fallback attempt failed", {
          selector: sel,
          index: i,
          error: String(err),
        });
      }
    }
  }
  return false;
}

export async function attachFiles(params: {
  browser: Browser;
  page: Page;
  attachedPaths: string[];
  selectors: SelectorsConfig;
  artifactDir: string;
  logger: Logger;
}): Promise<void> {
  const { browser, page, attachedPaths, selectors, artifactDir, logger } = params;
  if (attachedPaths.length === 0) return;

  const countChips = async (): Promise<number> => {
    let total = 0;
    for (const sel of selectors.attachmentChip) {
      total = Math.max(total, await page.locator(sel).count().catch(() => 0));
    }
    return total;
  };

  const beforeCount = await countChips();
  const uploaded =
    (await tryAttachViaTrigger(page, attachedPaths, selectors, logger)) ||
    (await tryAttachViaFileInput(page, attachedPaths, selectors, logger));

  if (!uploaded) {
    const artifacts = await captureFailureArtifacts(
      page,
      selectors,
      artifactDir,
      "upload-trigger-missing"
    );
    throw new McpToolError(
      "UPLOAD_FAILED",
      "Could not locate Gemini upload trigger or <input type='file'>.",
      { artifacts }
    );
  }

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    assertConnected(browser, page);
    const banner = await detectBannerError(page, selectors);
    if (banner) {
      const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "upload-rejected");
      throw new McpToolError("UPLOAD_FAILED", `Gemini rejected file upload: ${banner.text}`, {
        artifacts,
      });
    }
    if ((await countChips()) >= beforeCount + attachedPaths.length) {
      await page.keyboard.press("Escape").catch(() => {});
      return;
    }
    await sleep(350);
  }

  const artifacts = await captureFailureArtifacts(
    page,
    selectors,
    artifactDir,
    "upload-chips-timeout"
  );
  throw new McpToolError(
    "UPLOAD_FAILED",
    `Timed out waiting for ${attachedPaths.length} attachment preview chip(s) to appear in composer.`,
    {
      hint: "Check attachmentChip selectors via gemini_inspect_ui or inspect the screenshot.",
      artifacts,
    }
  );
}

export async function prepareConversationPage(
  page: Page,
  params: { targetUrl?: string; reuseCurrent: boolean; config: AppConfig }
): Promise<void> {
  const { targetUrl, reuseCurrent, config } = params;
  if (targetUrl) {
    if (page.url() !== targetUrl) {
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    }
    return;
  }
  if (reuseCurrent) return;

  const newChatBtn = await firstVisible(page, config.selectors.newChatButton);
  if (newChatBtn) {
    await newChatBtn.click({ timeout: 5000 }).catch(async () => {
      await page.goto(config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    });
    await sleep(500);
  } else if (page.url() !== config.baseUrl) {
    await page.goto(config.baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  }
}

async function focusComposerSafely(params: {
  page: Page;
  composer: Locator;
  selectors: SelectorsConfig;
  logger?: Logger;
}): Promise<void> {
  const { page, composer, selectors, logger } = params;
  try {
    await composer.click({ timeout: 3000 });
    return;
  } catch {
    const retried = await dismissBenignOverlayAndRetry(
      page,
      composer,
      selectors,
      logger,
      "focusComposerSafely"
    );
    if (!retried) {
      await composer.focus({ timeout: 2000 });
    }
  }
}

async function triggerSendSafely(params: {
  page: Page;
  composer: Locator;
  sendBtn: Locator | null;
  selectors: SelectorsConfig;
  logger: Logger;
}): Promise<boolean> {
  const { page, composer, sendBtn, selectors, logger } = params;
  if (!sendBtn) {
    await page.keyboard.press("Enter");
    return false;
  }
  try {
    await sendBtn.click({ timeout: 3000 });
    return true;
  } catch {
    const retried = await dismissBenignOverlayAndRetry(
      page,
      sendBtn,
      selectors,
      logger,
      "triggerSendSafely"
    );
    if (retried) return true;
    await composer.focus({ timeout: 2000 }).catch(() => {});
    await page.keyboard.press("Enter");
    return false;
  }
}

export async function clearDraftOrFail(params: {
  page: Page;
  composer: Locator;
  selectors: SelectorsConfig;
  artifactDir: string;
  force: boolean;
}): Promise<void> {
  const { page, composer, selectors, artifactDir, force } = params;
  const existingDraft = (await composer.innerText().catch(() => "")).trim();
  if (!existingDraft) return;
  if (!force) {
    const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "composer-busy");
    throw new McpToolError(
      "COMPOSER_BUSY",
      "Gemini composer already contains unsent text. Refusing to overwrite without force=true.",
      {
        hint: "Clear the draft in Chrome or call gemini_send with force=true.",
        artifacts,
      }
    );
  }
  await focusComposerSafely({ page, composer, selectors });
  await page.keyboard.press("Control+A").catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
}

export async function insertPromptAndConfirmSend(params: {
  browser: Browser;
  page: Page;
  composer: Locator;
  finalPrompt: string;
  artifactDir: string;
  jobId: string;
  config: AppConfig;
  logger: Logger;
}): Promise<number> {
  const { browser, page, composer, finalPrompt, artifactDir, jobId, config, logger } = params;
  await focusComposerSafely({ page, composer, selectors: config.selectors, logger });
  await page.keyboard.insertText(finalPrompt);
  await sleep(250);
  let currentText = (await composer.innerText().catch(() => "")).trim();
  if (!currentText) {
    await composer.fill(finalPrompt).catch(() => {});
    await sleep(250);
    currentText = (await composer.innerText().catch(() => "")).trim();
  }
  if (!currentText) {
    const artifacts = await captureFailureArtifacts(
      page,
      config.selectors,
      artifactDir,
      "insert-failed"
    );
    throw new McpToolError("SEND_FAILED", "Failed to populate prompt text into Gemini composer.", {
      artifacts,
    });
  }
  logger.info("executeSend: prompt_inserted", { job_id: jobId, length: currentText.length });

  const beforeResponses = await countResponses(page, config.selectors);
  const sendBtn = await firstVisible(page, config.selectors.sendButton);
  const usedButton = await triggerSendSafely({
    page,
    composer,
    sendBtn,
    selectors: config.selectors,
    logger,
  });
  logger.info("executeSend: send_triggered", {
    job_id: jobId,
    usedButton,
    beforeResponsesCount: beforeResponses.count,
  });

  const confirmDeadline = Date.now() + config.limits.sendConfirmSeconds * 1000;
  while (Date.now() < confirmDeadline) {
    assertConnected(browser, page);
    const composerNow = (await composer.innerText().catch(() => "")).trim();
    const streaming =
      (await anyVisible(page, config.selectors.stopButton)) ||
      (await anyVisible(page, config.selectors.streamingIndicators));
    const afterCount = (await countResponses(page, config.selectors)).count;
    if (!composerNow || streaming || afterCount > beforeResponses.count) {
      logger.info("executeSend: send_confirmed", {
        job_id: jobId,
        composerCleared: !composerNow,
        streaming,
        beforeCount: beforeResponses.count,
        afterCount,
      });
      return beforeResponses.count;
    }
    await sleep(300);
  }

  const artifacts = await captureFailureArtifacts(
    page,
    config.selectors,
    artifactDir,
    "send-unconfirmed"
  );
  throw new McpToolError(
    "SEND_FAILED",
    "Clicked Send, but composer did not clear and generation did not start.",
    { artifacts }
  );
}
