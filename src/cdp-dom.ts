import fs from "node:fs";
import path from "node:path";
import { Locator, Page } from "playwright-core";
import { extractMarkdownFromHtml } from "./extractor.js";
import { filterObservedChips, ObservedChipCandidate } from "./mode-guard.js";
import { SelectorsConfig } from "./types.js";

export interface UiSnapshot {
  url: string;
  title: string;
  observedActiveChips: string[];
  modelLabel?: string;
  selectorHits: Record<string, Record<string, number>>;
  visibleButtons: Array<{
    text: string;
    ariaLabel: string;
    ariaPressed: string;
    ariaChecked: string;
    dataTestId: string;
    tag: string;
  }>;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function firstMatchingVisibleSelector(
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

export async function firstVisible(
  root: Page | Locator,
  selectors: string[]
): Promise<Locator | null> {
  const match = await firstMatchingVisibleSelector(root, selectors);
  return match ? match.locator : null;
}

export async function anyVisible(page: Page, selectors: string[]): Promise<boolean> {
  return (await firstVisible(page, selectors)) !== null;
}

export async function detectAuthOrCaptcha(
  page: Page,
  selectors: SelectorsConfig
): Promise<"login_required" | "human_verification_required" | null> {
  const url = page.url();
  const { authUrlPatterns, captchaIndicators, captchaTextPatterns, loginButtonTexts, composer } =
    selectors;

  if (authUrlPatterns.some((pattern) => url.includes(pattern))) {
    return "login_required";
  }
  if (await anyVisible(page, captchaIndicators)) {
    return "human_verification_required";
  }

  const composerVisible = await anyVisible(page, composer);
  if (composerVisible) {
    return null;
  }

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

  return null;
}

export async function readObservedActiveChips(
  page: Page,
  selectors: SelectorsConfig
): Promise<string[] | null> {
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
    }, selectors.activeChipSelectors);
    return filterObservedChips(rawCandidates as ObservedChipCandidate[], selectors);
  } catch {
    return null;
  }
}

export async function readModelLabel(
  page: Page,
  selectors: SelectorsConfig
): Promise<string | undefined> {
  const picker = await firstVisible(page, selectors.modelPickerButton);
  if (!picker) return undefined;
  const text = (await picker.innerText().catch(() => "")).trim().replace(/\s+/g, " ");
  const aria = (await picker.getAttribute("aria-label").catch(() => ""))?.trim() ?? "";
  return text || aria || undefined;
}

export async function detectBannerError(
  page: Page,
  selectors: SelectorsConfig
): Promise<{ kind: "rate_limit" | "error"; text: string } | null> {
  const { rateLimitBannerPatterns, errorBannerPatterns } = selectors;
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

export async function countResponses(
  page: Page,
  selectors: SelectorsConfig
): Promise<{ selector: string; count: number }> {
  for (const sel of selectors.responseContainer) {
    const count = await page.locator(sel).count().catch(() => 0);
    if (count > 0) {
      return { selector: sel, count };
    }
  }
  return { selector: selectors.responseContainer[0], count: 0 };
}

export async function extractLatestResponseMarkdown(
  page: Page,
  selectors: SelectorsConfig,
  minIndex: number,
  includeThinking: boolean
): Promise<string> {
  for (const sel of selectors.responseContainer) {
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

export async function collectUiSnapshot(
  page: Page,
  selectors: SelectorsConfig
): Promise<UiSnapshot> {
  const selectorHits: Record<string, Record<string, number>> = {};
  const entries = Object.entries(selectors) as Array<[string, string[]]>;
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
      const out: UiSnapshot["visibleButtons"] = [];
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
    observedActiveChips: (await readObservedActiveChips(page, selectors)) ?? [],
    modelLabel: await readModelLabel(page, selectors),
    selectorHits,
    visibleButtons,
  };
}

export async function captureFailureArtifacts(
  page: Page,
  selectors: SelectorsConfig,
  dir: string,
  prefix: string
): Promise<string[]> {
  const saved: string[] = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    const screenshotPath = path.join(dir, `${prefix}-screenshot.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
    if (fs.existsSync(screenshotPath)) saved.push(screenshotPath);

    const uiDump = await collectUiSnapshot(page, selectors).catch(() => null);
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
