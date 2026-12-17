import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CdpDriver } from "./cdp-driver.js";
import { createLogger, ensureRuntimeDirs, loadConfig } from "./config.js";
import { BrowserDriver } from "./driver.js";
import { FakeDriver } from "./fake-driver.js";
import { JobManager } from "./jobs.js";
import { registerTools } from "./tools.js";

const SERVER_INSTRUCTIONS = [
  "Dual-track workflow for delegating core-file planning, architecture reviews, post-edit code reviews, and Nano Banana image generation to Gemini Web:",
  "1. Antigravity Built-in Browser Track (preferred for text code/review & text-to-image inside Antigravity App): call gemini_prepare_context (inline_text=true by default embeds bundled text files directly inside final_prompt for zero-upload `.fill()` submission, avoiding built-in browser protected-origin setInputFiles limits); when recommended_track='built_in_browser', invoke a dedicated browser subagent (Role='Gemini Web Assistant', Model='flash') in an isolated https://gemini.google.com/app tab via simulated clicks + DOM inspection (never bypass sign-in/download prompts).",
  "2. Chrome CDP Track (gemini_status / gemini_open / gemini_send / gemini_result): required whenever native file attachments, image/PDF uploads, reference images, or >120 KiB contexts set recommended_track='cdp' (or outside Antigravity); check readiness with gemini_status (call gemini_open if CDP is unreachable), then call gemini_send.",
  "3. Mode & Model Rules: intent='plan', 'architecture', 'review', and 'light_edit' default to mode='task', model='Neon', thinking_level='high' (高); qa and image (Nano Banana 制作图片 + full-size image download) are strictly locked to mode='chat'.",
  "4. Core-file plan -> local edits -> changed-file review loop: pass core files via files/directories + base_dir with intent='plan', implement locally, then review with intent='review', continue_last=true, include_changed_files=true, include_git_diff=true.",
  "5. Nano Banana Image Generation: pass intent='image' in chat mode via '+' -> '制作图片' (prompt-only works directly in the built-in browser; reference images + image_output_dir route through Chrome 9222 CDP gemini_send); download full-size images via '更多选项' -> '下载'.",
  "6. On status 'pending'/'queued', poll gemini_result(job_id) instead of re-submitting; on LOGIN_REQUIRED or HUMAN_VERIFICATION_REQUIRED, pause and ask the user to complete it in the visible browser.",
].join(" ");

async function main(): Promise<void> {
  const config = loadConfig();
  ensureRuntimeDirs(config.homeDir);
  const logger = createLogger(config.homeDir);

  const driver: BrowserDriver =
    process.env.GEMINI_DRIVER === "fake"
      ? FakeDriver.fromEnv(config)
      : new CdpDriver(config, logger);

  const jobs = new JobManager(config, driver, logger);

  const server = new McpServer(
    {
      name: "gemini-web",
      version: "0.1.0",
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  registerTools(server, { config, driver, jobs, logger });

  let shuttingDown = false;
  const shutdown = async (exitAfter: boolean) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await driver.close?.().catch(() => {});
    if (exitAfter) {
      process.exit(0);
    }
  };

  process.once("SIGINT", () => {
    void shutdown(true);
  });
  process.once("SIGTERM", () => {
    void shutdown(true);
  });
  process.stdin.once("end", () => {
    void shutdown(false);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("Gemini-MCP server connected over stdio", {
    driver: process.env.GEMINI_DRIVER === "fake" ? "fake" : "cdp",
    cdpUrl: config.cdpUrl,
    homeDir: config.homeDir,
  });
}

main().catch((err) => {
  process.stderr.write(`[FATAL] Gemini-MCP failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
