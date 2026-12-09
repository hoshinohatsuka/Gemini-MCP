import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractMarkdownFromHtml } from "../src/extractor.js";

describe("extractor", () => {
  it("converts Gemini code blocks cleanly without Copy code UI text and preserves nested backticks", () => {
    const html = `
      <div>
        <h2>结论</h2>
        <p>使用 <code>connectOverCDP</code> 最稳妥。</p>
        <code-block>
          <div class="code-block-decoration">
            <span>typescript</span>
            <button aria-label="Copy code">Copy code</button>
          </div>
          <pre><code class="language-typescript">const fence = "\`\`\`";\nconsole.log(fence);</code></pre>
        </code-block>
      </div>
    `;

    const md = extractMarkdownFromHtml(html, { includeThinking: false });
    assert.ok(md.includes("## 结论"));
    assert.ok(!md.includes("Copy code"));
    assert.ok(md.includes("````typescript"));
    assert.ok(md.includes('const fence = "```";'));
  });

  it("strips thinking blocks by default and includes them when requested", () => {
    const html = `
      <model-thoughts>
        <p>Internal draft reasoning that should be hidden.</p>
      </model-thoughts>
      <div class="markdown">
        <p>Final concise answer.</p>
      </div>
    `;

    const withoutThinking = extractMarkdownFromHtml(html, { includeThinking: false });
    assert.equal(withoutThinking, "Final concise answer.");

    const withThinking = extractMarkdownFromHtml(html, { includeThinking: true });
    assert.ok(withThinking.includes("Internal draft reasoning"));
    assert.ok(withThinking.includes("Final concise answer."));
  });

  it("renders HTML tables as GFM Markdown tables", () => {
    const html = `
      <table>
        <thead><tr><th>Tool</th><th>Role</th></tr></thead>
        <tbody><tr><td>gemini_send</td><td>Dispatch</td></tr></tbody>
      </table>
    `;

    const md = extractMarkdownFromHtml(html);
    assert.ok(md.includes("| Tool | Role |"));
    assert.ok(md.includes("| --- | --- |"));
    assert.ok(md.includes("| gemini_send | Dispatch |"));
  });
});
