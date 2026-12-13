import TurndownService from "turndown";

interface HtmlElementLike {
  nodeName?: string;
  textContent?: string | null;
  getAttribute?(name: string): string | null;
  querySelector?(selector: string): HtmlElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<HtmlElementLike>;
  parentNode?: HtmlElementLike | null;
}

function safeFence(code: string): string {
  const matches = code.match(/`{3,}/g) ?? [];
  const maxLen = matches.reduce((max, m) => Math.max(max, m.length), 2);
  return "`".repeat(maxLen + 1);
}

function cleanText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\u00a0/g, " ").trim();
}

function stripCopyButtonNoise(text: string): string {
  return text
    .replace(/^(?:copy\s*code|复制代码)\s*\r?\n/i, "")
    .replace(/\r?\n(?:copy\s*code|复制代码)\s*$/i, "");
}

function readClassLanguage(container: HtmlElementLike, codeEl: HtmlElementLike | null): string {
  const attrs = [
    container.getAttribute?.("class"),
    codeEl?.getAttribute?.("class"),
    container.getAttribute?.("data-language"),
    codeEl?.getAttribute?.("data-language"),
  ];
  const classNames = attrs.filter(Boolean).join(" ");
  const langMatch = classNames.match(/\b(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i);
  return langMatch?.[1] ? langMatch[1].toLowerCase() : "";
}

function detectCodeLanguage(container: HtmlElementLike): string {
  const codeEl =
    container.nodeName?.toUpperCase() === "CODE"
      ? container
      : container.querySelector?.("code") ?? null;

  const fromAttr = readClassLanguage(container, codeEl);
  if (fromAttr) return fromAttr;

  const headerLabel = container.querySelector?.(
    ".code-block-decoration span, .code-block-header span, [class*='header'] span"
  );
  const headerText = cleanText(headerLabel?.textContent).toLowerCase();
  if (
    headerText &&
    headerText !== "copy code" &&
    headerText !== "复制代码" &&
    /^[a-z0-9_+#.-]{1,24}$/.test(headerText)
  ) {
    return headerText;
  }

  return "";
}

function stripThinkingAndNoiseHtml(html: string, includeThinking: boolean): string {
  let cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");

  if (!includeThinking) {
    cleaned = cleaned.replace(/<model-thoughts\b[^>]*>[\s\S]*?<\/model-thoughts>/gi, "");
    cleaned = cleaned.replace(
      /<(div|section|mat-expansion-panel)\b[^>]*(?:data-test-id=["'][^"']*thought[^"']*["']|class=["'][^"']*(?:thought-process|thoughts-container|thoughts-wrapper)[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi,
      ""
    );
  }

  return cleaned;
}

export function extractMarkdownFromHtml(
  html: string,
  options: { includeThinking?: boolean } = {}
): string {
  const includeThinking = options.includeThinking ?? false;
  const sanitizedHtml = stripThinkingAndNoiseHtml(html, includeThinking);

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });

  turndown.remove(["script", "style", "noscript"]);

  // Drop Gemini UI copy/action buttons inside rendered responses.
  turndown.addRule("stripUiButtons", {
    filter: (node) => {
      const el = node as unknown as HtmlElementLike;
      if (el.nodeName?.toUpperCase() !== "BUTTON") return false;
      const text = cleanText(el.textContent).toLowerCase();
      const aria = cleanText(el.getAttribute?.("aria-label")).toLowerCase();
      return (
        text === "copy code" ||
        text === "复制代码" ||
        aria.includes("copy code") ||
        aria.includes("复制代码")
      );
    },
    replacement: () => "",
  });

  if (!includeThinking) {
    turndown.addRule("stripThinkingElements", {
      filter: (node) => {
        const el = node as unknown as HtmlElementLike;
        const name = el.nodeName?.toUpperCase() ?? "";
        if (name === "MODEL-THOUGHTS") return true;
        const testId = el.getAttribute?.("data-test-id")?.toLowerCase() ?? "";
        const cls = el.getAttribute?.("class")?.toLowerCase() ?? "";
        return (
          testId.includes("thought") ||
          cls.includes("thoughts-container") ||
          cls.includes("thought-process") ||
          cls.includes("thoughts-wrapper")
        );
      },
      replacement: () => "",
    });
  }

  // Handle Gemini <code-block> custom wrapper cleanly without duplicating decoration text.
  turndown.addRule("geminiCodeBlock", {
    filter: (node) => {
      const el = node as unknown as HtmlElementLike;
      const name = el.nodeName?.toUpperCase();
      if (name === "CODE-BLOCK") return true;
      if (name === "PRE") {
        const parentName = el.parentNode?.nodeName?.toUpperCase();
        return parentName !== "CODE-BLOCK";
      }
      return false;
    },
    replacement: (_content, node) => {
      const el = node as unknown as HtmlElementLike;
      const codeEl = el.querySelector?.("pre code") ?? el.querySelector?.("code") ?? el.querySelector?.("pre") ?? el;
      const rawCode = (codeEl.textContent ?? "").replace(/\r\n/g, "\n");
      const trimmedCode = stripCopyButtonNoise(rawCode).replace(/^\n+|\n+$/g, "");
      if (!trimmedCode) return "";
      const lang = detectCodeLanguage(el);
      const fence = safeFence(trimmedCode);
      return `\n\n${fence}${lang}\n${trimmedCode}\n${fence}\n\n`;
    },
  });

  // Minimal GFM table serializer.
  turndown.addRule("gfmTable", {
    filter: "table",
    replacement: (_content, node) => {
      const table = node as unknown as HtmlElementLike;
      const rows = Array.from(table.querySelectorAll?.("tr") ?? []);
      if (rows.length === 0) return "";

      const matrix: string[][] = [];
      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll?.("th, td") ?? []);
        if (cells.length === 0) continue;
        matrix.push(
          cells.map((cell) =>
            cleanText(cell.textContent)
              .replace(/\r?\n+/g, " ")
              .replace(/\|/g, "\\|")
          )
        );
      }

      if (matrix.length === 0) return "";
      const colCount = matrix.reduce((max, r) => Math.max(max, r.length), 0);
      if (colCount === 0) return "";

      const padRow = (row: string[]) => {
        const padded = row.slice();
        while (padded.length < colCount) padded.push("");
        return `| ${padded.join(" | ")} |`;
      };

      const header = padRow(matrix[0]);
      const separator = `| ${Array(colCount).fill("---").join(" | ")} |`;
      const body = matrix.slice(1).map(padRow);
      return `\n\n${[header, separator, ...body].join("\n")}\n\n`;
    },
  });

  const md = turndown.turndown(sanitizedHtml);
  return md.replace(/\n{3,}/g, "\n\n").trim();
}
