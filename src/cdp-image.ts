import fs from "node:fs";
import path from "node:path";
import { Browser, Locator, Page } from "playwright-core";
import {
  assertConnected,
  attachFiles,
  ensureMode,
  insertPromptAndConfirmSend,
} from "./cdp-actions.js";
import {
  anyVisible,
  captureFailureArtifacts,
  detectAuthOrCaptcha,
  detectBannerError,
  dismissBenignOverlayAndRetry,
  extractLatestResponseMarkdown,
  firstVisible,
  readObservedActiveChips,
  sleep,
} from "./cdp-dom.js";
import { ExecuteSendHooks, ExecuteSendOutcome, ExecuteSendRequest } from "./driver.js";
import { assertAllowedByRoots, isPathInside, resolveAllowedRoots } from "./file-safety.js";
import { matchesAnyLabel } from "./mode-guard.js";
import {
  AppConfig,
  Logger,
  McpToolError,
  SavedImageEntry,
  SelectorsConfig,
} from "./types.js";

const DEFAULT_IMAGE_TOOL_LABELS = ["制作图片", "Create image", "Generate image"];
const DEFAULT_IMAGE_CHIP_LABELS = ["取消选择“图片”", "Deselect Image", "图片", "Image"];
const DEFAULT_GEN_CONTAINERS = ["generated-image", "single-image.generated-image"];
const DEFAULT_GEN_ELEMENTS = ["generated-image img.image.loaded", "generated-image img"];
const DEFAULT_OVERFLOW_BTNS = ["button[aria-label*='更多选项']", "button[aria-label*='More options']"];
const DEFAULT_DIRECT_DL_BTNS = [
  "button[aria-label*='下载完整尺寸']",
  "button[aria-label*='Download full size']",
  "button[aria-label*='下载图片']",
  "button[aria-label*='Download image']",
];
const DEFAULT_DL_MENU_LABELS = ["下载", "下载完整尺寸", "Download", "Download full size"];

async function isImageToolActive(page: Page, selectors: SelectorsConfig): Promise<boolean> {
  const chipLabels = selectors.imageActiveChipLabels ?? DEFAULT_IMAGE_CHIP_LABELS;
  const chips = (await readObservedActiveChips(page, selectors)) ?? [];
  if (chips.some((c) => matchesAnyLabel(c, chipLabels))) return true;

  const explicitChips = page.locator(
    "button[aria-label*='取消选择'], button[aria-label*='Deselect']"
  );
  const cnt = await explicitChips.count().catch(() => 0);
  for (let i = 0; i < cnt; i++) {
    const el = explicitChips.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const text = (await el.innerText().catch(() => "")) || "";
    const aria = (await el.getAttribute("aria-label").catch(() => "")) || "";
    if (matchesAnyLabel(text, chipLabels) || matchesAnyLabel(aria, chipLabels)) {
      return true;
    }
  }

  const placeholderHit = await page
    .locator("rich-textarea [data-placeholder*='描述你的图片'], rich-textarea [data-placeholder*='Describe your image']")
    .first()
    .isVisible()
    .catch(() => false);
  return placeholderHit;
}

async function activateImageGenerationTool(params: {
  page: Page;
  selectors: SelectorsConfig;
  artifactDir: string;
  logger: Logger;
}): Promise<void> {
  const { page, selectors, artifactDir, logger } = params;
  if (await isImageToolActive(page, selectors)) return;

  const trigger = await firstVisible(page, selectors.uploadTrigger);
  if (!trigger) {
    const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "image-plus-missing");
    throw new McpToolError("MODEL_SWITCH_FAILED", "Could not locate Gemini '+' tools button to activate 制作图片.", {
      artifacts,
    });
  }

  try {
    await trigger.click({ timeout: 3000 });
  } catch {
    const ok = await dismissBenignOverlayAndRetry(page, trigger, selectors, logger, "openPlusForImage");
    if (!ok) {
      const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "image-plus-blocked");
      throw new McpToolError("MODEL_SWITCH_FAILED", "Failed to open Gemini tools menu for 制作图片.", {
        artifacts,
      });
    }
  }
  await sleep(450);

  const labels = selectors.imageToolLabels ?? DEFAULT_IMAGE_TOOL_LABELS;
  const items = page.locator("gem-menu-item[role='menuitemcheckbox'], [role='menuitemcheckbox'], [role='menuitem']");
  const count = await items.count().catch(() => 0);
  let clicked = false;
  for (let i = 0; i < count; i++) {
    const item = items.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const text = (await item.innerText().catch(() => "")).trim();
    if (matchesAnyLabel(text, labels)) {
      await item.click({ timeout: 3000 });
      clicked = true;
      break;
    }
  }

  if (!clicked) {
    await page.keyboard.press("Escape").catch(() => {});
    const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "image-tool-missing");
    throw new McpToolError(
      "MODEL_SWITCH_FAILED",
      "Could not find '制作图片' / 'Create image' option in Gemini tools menu.",
      { artifacts }
    );
  }

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    if (await isImageToolActive(page, selectors)) return;
    await sleep(250);
  }

  const artifacts = await captureFailureArtifacts(page, selectors, artifactDir, "image-chip-unconfirmed");
  throw new McpToolError(
    "MODEL_SWITCH_FAILED",
    "Clicked '制作图片', but the image generation chip did not become active in composer.",
    { artifacts }
  );
}

async function countLoadedGeneratedImages(page: Page, selectors: SelectorsConfig): Promise<number> {
  for (const sel of selectors.generatedImageElement ?? DEFAULT_GEN_ELEMENTS) {
    const cnt = await page.locator(sel).count().catch(() => 0);
    if (cnt > 0) return cnt;
  }
  return 0;
}

async function isCurrentlyStreaming(page: Page, selectors: SelectorsConfig): Promise<boolean> {
  return (
    (await anyVisible(page, selectors.stopButton)) ||
    (await anyVisible(page, selectors.streamingIndicators))
  );
}

async function waitForGeneratedImages(params: {
  browser: Browser;
  page: Page;
  beforeImgCount: number;
  beforeResponsesCount: number;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  config: AppConfig;
}): Promise<{ newImgCount: number; canceled: boolean; partialText: string }> {
  const { browser, page, beforeImgCount, beforeResponsesCount, req, hooks, config } = params;
  const deadline = Date.now() + config.limits.responseTimeoutSeconds * 1000;
  const stableRequiredMs = Math.max(1500, config.limits.stableSeconds * 1000);
  let lastCount = beforeImgCount;
  let stableSinceMs: number | null = null;
  let lastUrl = page.url();

  while (Date.now() < deadline) {
    assertConnected(browser, page);
    const currUrl = page.url();
    if (currUrl && currUrl !== lastUrl) {
      lastUrl = currUrl;
      hooks.onConversationUrl(currUrl);
    }

    if (hooks.isCanceled()) {
      const stopBtn = await firstVisible(page, config.selectors.stopButton);
      if (stopBtn) await stopBtn.click({ timeout: 3000 }).catch(() => {});
      const partialText = await extractLatestResponseMarkdown(
        page,
        config.selectors,
        beforeResponsesCount,
        false
      ).catch(() => "");
      return { newImgCount: lastCount, canceled: true, partialText };
    }

    const gate = await detectAuthOrCaptcha(page, config.selectors);
    if (gate === "human_verification_required") {
      throw new McpToolError("HUMAN_VERIFICATION_REQUIRED", "Human verification detected during image generation.");
    }
    if (gate === "login_required") {
      throw new McpToolError("LOGIN_REQUIRED", "Google login required during image generation.");
    }

    const banner = await detectBannerError(page, config.selectors);
    if (banner) {
      const code = banner.kind === "rate_limit" ? "RATE_LIMITED_REMOTE" : "GENERATION_ERROR";
      const artifacts = await captureFailureArtifacts(page, config.selectors, req.artifactDir, "image-banner");
      throw new McpToolError(code, `Gemini error banner during image generation: ${banner.text}`, { artifacts });
    }

    const currCount = await countLoadedGeneratedImages(page, config.selectors);
    const streaming = await isCurrentlyStreaming(page, config.selectors);
    if (currCount > beforeImgCount && !streaming) {
      if (currCount !== lastCount || stableSinceMs === null) {
        lastCount = currCount;
        stableSinceMs = Date.now();
      } else if (Date.now() - stableSinceMs >= stableRequiredMs) {
        return { newImgCount: currCount, canceled: false, partialText: "" };
      }
    } else {
      lastCount = currCount;
      stableSinceMs = null;
    }

    await sleep(800);
  }

  return {
    newImgCount: lastCount,
    canceled: false,
    partialText: await extractLatestResponseMarkdown(
      page,
      config.selectors,
      beforeResponsesCount,
      false
    ).catch(() => ""),
  };
}

function makeUniqueDestPath(outputDir: string, rawFilename: string): { filename: string; destPath: string } {
  const safeBase = path.basename(rawFilename).replace(/[<>:"/\\|?*\0]/g, "_").trim() || "gemini-image.png";
  const parsed = path.parse(safeBase);
  let candidate = safeBase;
  let idx = 2;
  while (fs.existsSync(path.join(outputDir, candidate))) {
    candidate = `${parsed.name}-${idx}${parsed.ext || ".png"}`;
    idx += 1;
  }
  const destPath = path.join(outputDir, candidate);
  if (!isPathInside(destPath, outputDir)) {
    throw new McpToolError("PATH_OUT_OF_BOUNDS", `Unsafe download destination: ${destPath}`);
  }
  return { filename: candidate, destPath };
}

async function findDownloadControl(
  page: Page,
  container: Locator,
  selectors: SelectorsConfig
): Promise<Locator | null> {
  const direct = await firstVisible(container, selectors.imageDownloadButton ?? DEFAULT_DIRECT_DL_BTNS);
  if (direct) return direct;

  const overflow = await firstVisible(container, selectors.imageOverflowButton ?? DEFAULT_OVERFLOW_BTNS);
  if (!overflow) return null;
  await overflow.click({ timeout: 3000 });
  await sleep(400);

  const dlLabels = selectors.imageDownloadMenuLabels ?? DEFAULT_DL_MENU_LABELS;
  const menuItems = page.locator("div.mat-mdc-menu-content button[role='menuitem'], [role='menu'] [role='menuitem']");
  const cnt = await menuItems.count().catch(() => 0);
  for (let i = 0; i < cnt; i++) {
    const item = menuItems.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const text = (await item.innerText().catch(() => "")).trim();
    const aria = (await item.getAttribute("aria-label").catch(() => "")) || "";
    const iconCount = await item.locator("mat-icon[fonticon='download'], gem-icon[fonticonname='download']").count().catch(() => 0);
    if (matchesAnyLabel(text, dlLabels) || matchesAnyLabel(aria, dlLabels) || iconCount > 0) {
      return item;
    }
  }
  return null;
}

async function saveSingleGeneratedImage(params: {
  page: Page;
  container: Locator;
  index: number;
  outputDir: string;
  selectors: SelectorsConfig;
  warnings: string[];
}): Promise<SavedImageEntry | null> {
  const { page, container, index, outputDir, selectors, warnings } = params;
  await container.scrollIntoViewIfNeeded().catch(() => {});
  await container.hover().catch(() => {});
  await sleep(300);

  const dlBtn = await findDownloadControl(page, container, selectors);
  if (dlBtn) {
    try {
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 30000 }),
        dlBtn.click({ timeout: 3000 }),
      ]);
      const { filename, destPath } = makeUniqueDestPath(
        outputDir,
        download.suggestedFilename() || `gemini-image-${index + 1}.jpeg`
      );
      await download.saveAs(destPath);
      await page.keyboard.press("Escape").catch(() => {});
      return { path: destPath, filename, bytes: fs.statSync(destPath).size, source: "download" };
    } catch (err) {
      await page.keyboard.press("Escape").catch(() => {});
      warnings.push(
        `Full-size download failed for image #${index + 1} (${err instanceof Error ? err.message : String(err)}); capturing element screenshot fallback.`
      );
    }
  } else {
    await page.keyboard.press("Escape").catch(() => {});
    warnings.push(`Download button was not found for image #${index + 1}; capturing element screenshot fallback.`);
  }

  const imgEl = await firstVisible(container, ["img.image.loaded", "img"]);
  if (!imgEl) return null;
  const { filename, destPath } = makeUniqueDestPath(outputDir, `gemini-image-${index + 1}.png`);
  await imgEl.screenshot({ path: destPath });
  return { path: destPath, filename, bytes: fs.statSync(destPath).size, source: "element_screenshot" };
}

export async function executeImageGeneration(params: {
  browser: Browser;
  page: Page;
  composer: Locator;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  config: AppConfig;
  logger: Logger;
}): Promise<ExecuteSendOutcome> {
  const { browser, page, req, hooks, config, logger } = params;
  const selectors = config.selectors;
  const warnings: string[] = [];

  hooks.onProgress?.({ kind: "phase", phase: "verifying_mode", detail: "mode=chat, tool=Nano Banana (制作图片)" });
  const modeVerified = await ensureMode(page, "chat", selectors, req.artifactDir);
  await activateImageGenerationTool({ page, selectors, artifactDir: req.artifactDir, logger });

  if (req.attachedPaths.length > 0) {
    hooks.onProgress?.({ kind: "phase", phase: "uploading", detail: `${req.attachedPaths.length} reference file(s)` });
    await attachFiles({ browser, page, attachedPaths: req.attachedPaths, selectors, artifactDir: req.artifactDir, logger });
  }

  const beforeImgCount = await countLoadedGeneratedImages(page, selectors);
  const currentComposer = (await firstVisible(page, selectors.composer)) ?? params.composer;

  hooks.onProgress?.({ kind: "phase", phase: "submitting", detail: `prompt_chars=${req.finalPrompt.length}` });
  const beforeResponsesCount = await insertPromptAndConfirmSend({
    browser,
    page,
    composer: currentComposer,
    finalPrompt: req.finalPrompt,
    artifactDir: req.artifactDir,
    jobId: req.jobId,
    config,
    logger,
  });

  hooks.onProgress?.({ kind: "phase", phase: "streaming", detail: "Waiting for Nano Banana image generation" });
  const waited = await waitForGeneratedImages({
    browser,
    page,
    beforeImgCount,
    beforeResponsesCount,
    req,
    hooks,
    config,
  });

  if (waited.canceled) {
    return {
      status: "canceled",
      ...(waited.partialText ? { responseMarkdown: waited.partialText } : {}),
      conversationUrl: page.url(),
      modeVerified,
      modelLabel: "Nano Banana",
      warnings,
    };
  }

  if (waited.newImgCount <= beforeImgCount) {
    if (waited.partialText) {
      warnings.push("Gemini replied with text only instead of generating an image.");
      return {
        status: "done",
        responseMarkdown: waited.partialText,
        conversationUrl: page.url(),
        modeVerified,
        modelLabel: "Nano Banana",
        warnings,
      };
    }
    const artifacts = await captureFailureArtifacts(page, selectors, req.artifactDir, "image-timeout");
    throw new McpToolError("EXTRACTION_FAILED", "Timed out waiting for Nano Banana generated image.", {
      artifacts,
    });
  }

  hooks.onProgress?.({ kind: "phase", phase: "extracting", detail: "Downloading generated image(s)" });
  const outputDir = path.resolve(req.imageOutputDir ?? path.join(req.artifactDir, "images"));
  if (req.imageOutputDir) {
    assertAllowedByRoots(outputDir, resolveAllowedRoots(config.allowedRoots));
  }
  fs.mkdirSync(outputDir, { recursive: true });

  const containerSel = (selectors.generatedImageContainer ?? DEFAULT_GEN_CONTAINERS)[0];
  const containers = page.locator(containerSel);
  const totalContainers = await containers.count().catch(() => 0);
  const savedImages: SavedImageEntry[] = [];
  for (let i = beforeImgCount; i < totalContainers; i++) {
    const saved = await saveSingleGeneratedImage({
      page,
      container: containers.nth(i),
      index: i - beforeImgCount,
      outputDir,
      selectors,
      warnings,
    });
    if (saved) savedImages.push(saved);
  }

  const companionText = await extractLatestResponseMarkdown(page, selectors, beforeResponsesCount, false).catch(() => "");
  const savedList = savedImages.map((s) => `- \`${s.path}\` (${s.bytes} bytes, ${s.source})`).join("\n");
  const responseMarkdown = [
    savedImages.length > 0 ? `## Nano Banana 生成图片\n\n${savedList}` : "",
    companionText,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    status: "done",
    responseMarkdown,
    conversationUrl: page.url(),
    modeVerified,
    modelLabel: "Nano Banana",
    savedImages,
    warnings,
  };
}
