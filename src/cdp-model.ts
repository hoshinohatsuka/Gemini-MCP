import { Locator, Page } from "playwright-core";
import { clickChatModeButton, ensureMode } from "./cdp-actions.js";
import {
  captureFailureArtifacts,
  detectExistingThreadMode,
  dismissBenignOverlayAndRetry,
  firstVisible,
  readModelLabel,
  readObservedActiveChips,
  sleep,
} from "./cdp-dom.js";
import { matchesAnyLabel, verifyObservedMode } from "./mode-guard.js";
import { Logger, McpToolError, Mode, SelectorsConfig, ThinkingLevel } from "./types.js";

const DEFAULT_MODEL_MENU_SELECTORS = [
  "gem-menu[data-test-id='gem-mode-menu'] gem-menu-item[role='menuitemradio']",
  "gem-menu-item[role='menuitemradio']",
  "[role='menuitemradio']",
  "[role='menuitem']",
  "[role='option']",
  "button.mat-mdc-menu-item",
];

const DEFAULT_THINKING_TRIGGER_LABELS = [
  "思考等级",
  "思考程度",
  "Thinking level",
  "Thinking",
];

function getThinkingLevelLabels(
  level: Exclude<ThinkingLevel, "default">,
  selectors: SelectorsConfig
): string[] {
  if (level === "high") return selectors.thinkingHighLabels ?? ["高", "超级详尽", "High"];
  if (level === "medium") return selectors.thinkingMediumLabels ?? ["中", "深度适中", "Medium"];
  return selectors.thinkingLowLabels ?? ["低", "快速、高效", "Low"];
}

function matchesThinkingItemText(rawText: string, labels: string[]): boolean {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  const firstToken = (lines[0] ?? "").split(/\s+/)[0] ?? "";
  const normalizedLabels = labels.map((l) => l.trim().toLowerCase()).filter(Boolean);
  for (const label of normalizedLabels) {
    if (firstToken === label || lines.some((line) => line === label)) {
      return true;
    }
  }
  return false;
}

async function openModelPickerMenu(params: {
  page: Page;
  selectors: SelectorsConfig;
  artifactDir: string;
  logger: Logger;
  strict: boolean;
}): Promise<boolean> {
  const { page, selectors, artifactDir, logger, strict } = params;
  const picker = await firstVisible(page, selectors.modelPickerButton);
  if (!picker) {
    if (strict) {
      const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "model-picker-missing");
      throw new McpToolError("MODEL_SWITCH_FAILED", "Could not locate Gemini model picker button.", {
        artifacts,
      });
    }
    return false;
  }

  try {
    await picker.click({ timeout: 3000 });
    await sleep(450);
    return true;
  } catch {
    const retried = await dismissBenignOverlayAndRetry(
      page,
      picker,
      selectors,
      logger,
      "openModelPickerMenu"
    );
    if (retried) {
      await sleep(450);
      return true;
    }
    if (strict) {
      const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "model-picker-blocked");
      throw new McpToolError("MODEL_SWITCH_FAILED", "Failed to open Gemini model picker menu.", {
        artifacts,
      });
    }
    return false;
  }
}

async function findVisibleModelItem(
  page: Page,
  selectors: SelectorsConfig,
  modelName: string
): Promise<Locator | null> {
  const itemSelectors = selectors.modelMenuItemSelectors ?? DEFAULT_MODEL_MENU_SELECTORS;
  const needle = modelName.trim().toLowerCase();
  for (const sel of itemSelectors) {
    const loc = page.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const item = loc.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const text = (await item.innerText().catch(() => "")).trim();
      if (text.toLowerCase().includes(needle)) {
        return item;
      }
    }
  }
  return null;
}

async function selectModelInOpenMenu(params: {
  page: Page;
  selectors: SelectorsConfig;
  modelName: string;
  modelExplicit: boolean;
  artifactDir: string;
  warnings: string[];
}): Promise<{ menuRemainsOpen: boolean }> {
  const { page, selectors, modelName, modelExplicit, artifactDir, warnings } = params;
  const item = await findVisibleModelItem(page, selectors, modelName);
  if (!item) {
    await page.keyboard.press("Escape").catch(() => {});
    if (modelExplicit) {
      const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "model-not-found");
      throw new McpToolError(
        "MODEL_SWITCH_FAILED",
        `Model "${modelName}" was not found in Gemini model picker menu.`,
        { artifacts }
      );
    }
    warnings.push(`Configured default model "${modelName}" was not found in menu; kept current model.`);
    return { menuRemainsOpen: false };
  }

  const checked = (await item.getAttribute("aria-checked").catch(() => "")) || "";
  if (checked === "true") {
    return { menuRemainsOpen: true };
  }

  await item.click({ timeout: 3000 });
  await sleep(450);
  const menuVisible = await firstVisible(page, ["gem-menu[data-test-id='gem-mode-menu']"]);
  return { menuRemainsOpen: Boolean(menuVisible) };
}

async function findThinkingTrigger(page: Page, selectors: SelectorsConfig): Promise<Locator | null> {
  const triggerLabels = selectors.thinkingMenuTriggerLabels ?? DEFAULT_THINKING_TRIGGER_LABELS;
  const candidates = page.locator(
    "gem-menu[data-test-id='gem-mode-menu'] gem-menu-item[role='menuitem'], gem-menu-item[role='menuitem'], [role='menuitem']"
  );
  const count = await candidates.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const item = candidates.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const text = (await item.innerText().catch(() => "")).trim();
    if (matchesAnyLabel(text, triggerLabels)) {
      return item;
    }
  }
  return null;
}

async function locateThinkingSubmenuItems(page: Page, trigger: Locator): Promise<Locator | null> {
  await trigger.hover({ timeout: 3000 }).catch(() => {});
  await sleep(450);

  let subMenuId = (await trigger.getAttribute("aria-controls").catch(() => "")) || "";
  let subLoc = subMenuId
    ? page.locator(`#${subMenuId} gem-menu-item[role='menuitemradio'], #${subMenuId} [role='menuitemradio']`)
    : page.locator("gem-menu[role='menu']:not([data-test-id='gem-mode-menu']) [role='menuitemradio']");

  if ((await subLoc.count().catch(() => 0)) === 0) {
    await trigger.click({ timeout: 3000 }).catch(() => {});
    await sleep(450);
    subMenuId = (await trigger.getAttribute("aria-controls").catch(() => "")) || subMenuId;
    subLoc = subMenuId
      ? page.locator(`#${subMenuId} gem-menu-item[role='menuitemradio'], #${subMenuId} [role='menuitemradio']`)
      : page.locator("gem-menu[role='menu']:not([data-test-id='gem-mode-menu']) [role='menuitemradio']");
  }

  return (await subLoc.count().catch(() => 0)) > 0 ? subLoc : null;
}

async function selectThinkingInOpenMenu(params: {
  page: Page;
  selectors: SelectorsConfig;
  thinkingLevel: Exclude<ThinkingLevel, "default">;
}): Promise<{ triggerFound: boolean; verified?: string }> {
  const { page, selectors, thinkingLevel } = params;
  const trigger = await findThinkingTrigger(page, selectors);
  if (!trigger) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(200);
    return { triggerFound: false };
  }

  const subItems = await locateThinkingSubmenuItems(page, trigger);
  if (!subItems) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(200);
    return { triggerFound: false };
  }

  const targetLabels = getThinkingLevelLabels(thinkingLevel, selectors);
  const count = await subItems.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const option = subItems.nth(i);
    if (!(await option.isVisible().catch(() => false))) continue;
    const text = (await option.innerText().catch(() => "")).trim();
    if (!matchesThinkingItemText(text, targetLabels)) continue;

    const alreadyChecked = (await option.getAttribute("aria-checked").catch(() => "")) === "true";
    if (!alreadyChecked) {
      await option.click({ timeout: 3000 });
      await sleep(500);
    }
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(150);
    if (await firstVisible(page, ["gem-menu[data-test-id='gem-mode-menu']"])) {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(150);
    }
    return { triggerFound: true, verified: thinkingLevel };
  }

  await page.keyboard.press("Escape").catch(() => {});
  await sleep(150);
  await page.keyboard.press("Escape").catch(() => {});
  return { triggerFound: true };
}

async function applyModelAndThinkingPass(params: {
  page: Page;
  selectors: SelectorsConfig;
  model?: string;
  modelExplicit: boolean;
  thinkingLevel?: ThinkingLevel;
  artifactDir: string;
  logger: Logger;
  warnings: string[];
}): Promise<{ modelLabel?: string; thinkingTriggerFound: boolean; thinkingVerified?: string }> {
  const { page, selectors, model, modelExplicit, thinkingLevel, artifactDir, logger, warnings } =
    params;
  const targetThinking =
    thinkingLevel && thinkingLevel !== "default" ? thinkingLevel : undefined;

  if (!model && !targetThinking) {
    return { modelLabel: await readModelLabel(page, selectors), thinkingTriggerFound: false };
  }

  let menuOpen = await openModelPickerMenu({
    page,
    selectors,
    artifactDir,
    logger,
    strict: modelExplicit,
  });
  if (!menuOpen) {
    return { modelLabel: await readModelLabel(page, selectors), thinkingTriggerFound: false };
  }

  if (model) {
    const modelRes = await selectModelInOpenMenu({
      page,
      selectors,
      modelName: model,
      modelExplicit,
      artifactDir,
      warnings,
    });
    menuOpen = modelRes.menuRemainsOpen;
  }

  let thinkingTriggerFound = false;
  let thinkingVerified: string | undefined;
  if (targetThinking) {
    if (!menuOpen) {
      menuOpen = await openModelPickerMenu({
        page,
        selectors,
        artifactDir,
        logger,
        strict: false,
      });
    }
    if (menuOpen) {
      const thinkRes = await selectThinkingInOpenMenu({
        page,
        selectors,
        thinkingLevel: targetThinking,
      });
      thinkingTriggerFound = thinkRes.triggerFound;
      thinkingVerified = thinkRes.verified;
    }
  } else if (menuOpen) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(150);
  }

  return {
    modelLabel: await readModelLabel(page, selectors),
    thinkingTriggerFound,
    thinkingVerified,
  };
}

async function handleMissingThinkingLevel(params: {
  page: Page;
  selectors: SelectorsConfig;
  artifactDir: string;
  targetThinking: Exclude<ThinkingLevel, "default">;
  triggerFound: boolean;
  strictThrow: boolean;
  contextLabel: string;
  modelLabel?: string;
  warnings: string[];
}): Promise<void> {
  const { page, selectors, artifactDir, targetThinking, triggerFound, strictThrow, contextLabel, modelLabel, warnings } =
    params;
  if (strictThrow) {
    const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "thinking-missing");
    throw new McpToolError(
      "MODEL_SWITCH_FAILED",
      triggerFound
        ? `Thinking level "${targetThinking}" was not found in Gemini thinking-level submenu.`
        : `Could not locate Gemini thinking-level submenu to set "${targetThinking}".`,
      { artifacts }
    );
  }
  const kept = modelLabel ? `; kept verified model "${modelLabel}"` : "";
  warnings.push(
    triggerFound
      ? `Thinking level "${targetThinking}" did not match any submenu option in ${contextLabel}${kept}.`
      : `Gemini Web did not expose thinking-level controls in ${contextLabel}${kept}.`
  );
}

async function applyNewTaskModeSelection(params: {
  page: Page;
  model?: string;
  modelExplicit: boolean;
  targetThinking?: Exclude<ThinkingLevel, "default">;
  thinkingLevelExplicit: boolean;
  selectors: SelectorsConfig;
  artifactDir: string;
  logger: Logger;
  warnings: string[];
}): Promise<{
  modeVerified: Mode;
  modelLabel?: string;
  thinkingLevelVerified?: string;
  warnings: string[];
}> {
  const {
    page,
    model,
    modelExplicit,
    targetThinking,
    thinkingLevelExplicit,
    selectors,
    artifactDir,
    logger,
    warnings,
  } = params;

  let preThinkingVerified: string | undefined;
  if (targetThinking) {
    const chips = await readObservedActiveChips(page, selectors);
    if (chips && verifyObservedMode("task", chips, selectors).ok) {
      await clickChatModeButton(page, selectors);
    }
    const chatPass = await applyModelAndThinkingPass({
      page,
      selectors,
      model,
      modelExplicit,
      thinkingLevel: targetThinking,
      artifactDir,
      logger,
      warnings,
    });
    preThinkingVerified = chatPass.thinkingVerified;
    if (!preThinkingVerified) {
      await handleMissingThinkingLevel({
        page,
        selectors,
        artifactDir,
        targetThinking,
        triggerFound: chatPass.thinkingTriggerFound,
        strictThrow: thinkingLevelExplicit && chatPass.thinkingTriggerFound,
        contextLabel: "chat view before entering task mode",
        modelLabel: chatPass.modelLabel,
        warnings,
      });
    }
  }

  const modeVerified = await ensureMode(page, "task", selectors, artifactDir);
  const taskPass = await applyModelAndThinkingPass({
    page,
    selectors,
    model,
    modelExplicit,
    artifactDir,
    logger,
    warnings,
  });
  return {
    modeVerified,
    modelLabel: taskPass.modelLabel ?? (await readModelLabel(page, selectors)),
    ...(preThinkingVerified ? { thinkingLevelVerified: preThinkingVerified } : {}),
    warnings,
  };
}

export async function ensureModeModelAndThinking(params: {
  page: Page;
  requestedMode: Mode;
  model?: string;
  modelExplicit: boolean;
  thinkingLevel?: ThinkingLevel;
  thinkingLevelExplicit: boolean;
  selectors: SelectorsConfig;
  artifactDir: string;
  logger: Logger;
}): Promise<{
  modeVerified: Mode;
  modelLabel?: string;
  thinkingLevelVerified?: string;
  warnings: string[];
}> {
  const {
    page,
    requestedMode,
    model,
    modelExplicit,
    thinkingLevel,
    thinkingLevelExplicit,
    selectors,
    artifactDir,
    logger,
  } = params;
  const warnings: string[] = [];
  const targetThinking =
    thinkingLevel && thinkingLevel !== "default" ? thinkingLevel : undefined;
  const existingMode = await detectExistingThreadMode(page);

  if (existingMode === null && requestedMode === "task") {
    return applyNewTaskModeSelection({
      page,
      model,
      modelExplicit,
      targetThinking,
      thinkingLevelExplicit,
      selectors,
      artifactDir,
      logger,
      warnings,
    });
  }

  const modeVerified = await ensureMode(page, requestedMode, selectors, artifactDir);
  const singlePass = await applyModelAndThinkingPass({
    page,
    selectors,
    model,
    modelExplicit,
    thinkingLevel: targetThinking,
    artifactDir,
    logger,
    warnings,
  });

  if (targetThinking && !singlePass.thinkingVerified) {
    await handleMissingThinkingLevel({
      page,
      selectors,
      artifactDir,
      targetThinking,
      triggerFound: singlePass.thinkingTriggerFound,
      strictThrow: thinkingLevelExplicit && modeVerified === "chat" && existingMode === null,
      contextLabel: existingMode ? "this existing thread" : `this ${modeVerified} view`,
      modelLabel: singlePass.modelLabel,
      warnings,
    });
  }

  return {
    modeVerified,
    modelLabel: singlePass.modelLabel ?? (await readModelLabel(page, selectors)),
    ...(singlePass.thinkingVerified ? { thinkingLevelVerified: singlePass.thinkingVerified } : {}),
    warnings,
  };
}
