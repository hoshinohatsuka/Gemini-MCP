import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CdpDriver } from "./cdp-driver.js";
import { createLogger, ensureRuntimeDirs, loadConfig } from "./config.js";
import { BrowserDriver } from "./driver.js";
import { FakeDriver } from "./fake-driver.js";
import { JobManager } from "./jobs.js";
import { registerTools } from "./tools.js";

async function main(): Promise<void> {
  const config = loadConfig();
  ensureRuntimeDirs(config.homeDir);
  const logger = createLogger(config.homeDir);

  const driver: BrowserDriver =
    process.env.GEMINI_DRIVER === "fake"
      ? FakeDriver.fromEnv(config)
      : new CdpDriver(config, logger);

  const jobs = new JobManager(config, driver, logger);

  const server = new McpServer({
    name: "gemini-web",
    version: "0.1.0",
  });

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
