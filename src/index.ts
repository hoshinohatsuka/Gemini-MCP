import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CdpDriver } from "./cdp-driver.js";
import { createLogger, ensureRuntimeDirs, loadConfig } from "./config.js";
import { BrowserDriver } from "./driver.js";
import { FakeDriver } from "./fake-driver.js";
import { JobManager } from "./jobs.js";
import { registerTools } from "./tools.js";

const SERVER_INSTRUCTIONS = [
  "Workflow for delegating core-file planning, architecture reviews, and post-edit code reviews to Gemini Web:",
  "1. Check readiness with gemini_status first; if Chrome CDP is unreachable, call gemini_open(start_if_needed=true).",
  "2. Mode & model defaults: intent='plan', 'architecture', 'review', and 'light_edit' ALL default to mode='task' (pass mode='chat' to override), model='Neon', and thinking_level='high' (高). Only intent='qa' is strictly locked to mode='chat'—never pass mode='task' for qa. task_reason is optional and passed through when supplied.",
  "3. Core-file planning -> local edits -> changed-file review loop: send core files via files/directories + base_dir with intent='plan' (default task mode), implement changes locally, then call gemini_send(intent='review', continue_last=true, include_changed_files=true, include_git_diff=true, base_dir=...) to upload edited code and diff on the same Task thread.",
  "4. If gemini_send returns status 'pending' or 'queued', do NOT re-submit gemini_send; wait with gemini_result(job_id, wait_seconds=30) or pass observe_only=true for a bounded <=8 KiB progress snapshot.",
  "5. Reuse conversation_url, continue_job_id, continue_last=true, or reuse_current=true for follow-up turns in the same thread; gemini_result() also defaults to the latest job when job_id is omitted.",
  "6. Never attempt to bypass LOGIN_REQUIRED or HUMAN_VERIFICATION_REQUIRED; when needs_user_action or recovery.requires_user_action is true, ask the user to sign in or finish verification in the visible Chrome window.",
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
