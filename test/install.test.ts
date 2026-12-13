import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseInstallArgs, runInstall } from "../src/install.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertNoUtf8Bom(filePath: string): void {
  const buf = fs.readFileSync(filePath);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  assert.equal(hasBom, false, `Unexpected UTF-8 BOM in ${filePath}`);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("multi-host plugin installer", () => {
  it("parses flags and validates --host values", () => {
    const opts = parseInstallArgs(["--host", "all", "--dry-run", "--update-mcp", "--json"]);
    assert.equal(opts.host, "all");
    assert.equal(opts.dryRun, true);
    assert.equal(opts.updateMcp, true);
    assert.equal(opts.json, true);

    assert.throws(() => parseInstallArgs(["--host", "unknown"]), /Invalid --host/);
  });

  it("performs zero filesystem writes during --dry-run", async () => {
    const sandbox = makeTempDir("gemini-inst-dry-");
    const pluginsDir = path.join(sandbox, "agy-plugins");
    const claudeDir = path.join(sandbox, "claude-plugins");
    const codexDir = path.join(sandbox, "codex-plugins");
    const mcpConfigPath = path.join(sandbox, "mcp_config.json");

    const report = await runInstall({
      host: "all",
      dryRun: true,
      updateMcp: true,
      pluginsDir,
      claudeDir,
      codexDir,
      mcpConfigPath,
    });

    assert.equal(report.ok, true);
    assert.equal(report.dry_run, true);
    assert.equal(report.hosts.length, 3);
    assert.equal(report.mcp_config?.updated, false);
    assert.equal(fs.existsSync(pluginsDir), false);
    assert.equal(fs.existsSync(claudeDir), false);
    assert.equal(fs.existsSync(codexDir), false);
    assert.equal(fs.existsSync(mcpConfigPath), false);
  });

  it("installs agy (with Sidecar manifest), claude, and codex bundles and safely merges mcp_config.json without BOM", async () => {
    const sandbox = makeTempDir("gemini-inst-real-");
    const pluginsDir = path.join(sandbox, "agy-plugins");
    const claudeDir = path.join(sandbox, "claude-plugins");
    const codexDir = path.join(sandbox, "codex-plugins");
    const mcpConfigPath = path.join(sandbox, "mcp_config.json");

    fs.writeFileSync(
      mcpConfigPath,
      JSON.stringify(
        {
          otherKey: "keep-me",
          mcpServers: {
            "other-server": { command: "python", args: ["-m", "other"] },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const report = await runInstall({
      host: "all",
      dryRun: false,
      updateMcp: true,
      pluginsDir,
      claudeDir,
      codexDir,
      mcpConfigPath,
    });

    assert.equal(report.ok, true);
    assert.equal(report.hosts.length, 3);
    assert.deepEqual(report.mcp_config?.preserved_servers, ["other-server"]);

    const agyRoot = path.join(pluginsDir, "gemini-web");
    const agyManifest = path.join(agyRoot, "plugin.json");
    const sidecarJsonPath = path.join(agyRoot, "sidecars", "gemini-web-board", "sidecar.json");
    const agySkillPath = path.join(agyRoot, "skills", "gemini-web-planner", "SKILL.md");
    assert.equal(fs.existsSync(agyManifest), true);
    assert.equal(fs.existsSync(sidecarJsonPath), true);
    assert.equal(fs.existsSync(agySkillPath), true);
    assertNoUtf8Bom(agyManifest);
    assertNoUtf8Bom(sidecarJsonPath);

    const sidecarCfg = JSON.parse(fs.readFileSync(sidecarJsonPath, "utf8")) as {
      args: string[];
      has_web_ui: boolean;
      ui_config: { views: Array<{ entrypoint: string }> };
    };
    assert.equal(sidecarCfg.has_web_ui, true);
    assert.ok(sidecarCfg.args[0].endsWith(path.join("dist", "src", "sidecar", "server.js")));
    assert.deepEqual(
      sidecarCfg.ui_config.views.map((v) => v.entrypoint),
      ["SIDECAR_UI_ENTRYPOINT_AUX_PANE", "SIDECAR_UI_ENTRYPOINT_SIDEBAR"]
    );

    const claudeRoot = path.join(claudeDir, "gemini-web");
    const codexRoot = path.join(codexDir, "gemini-web");
    assert.equal(fs.existsSync(path.join(claudeRoot, ".claude-plugin", "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(claudeRoot, ".mcp.json")), true);
    assert.equal(fs.existsSync(path.join(claudeRoot, "skills", "gemini-web-planner", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(codexRoot, ".codex-plugin", "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(codexRoot, ".mcp.json")), true);
    assert.equal(fs.existsSync(path.join(codexRoot, "skills", "gemini-web-planner", "SKILL.md")), true);

    assertNoUtf8Bom(mcpConfigPath);
    const mergedMcp = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) as {
      otherKey: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.equal(mergedMcp.otherKey, "keep-me");
    assert.deepEqual(mergedMcp.mcpServers["other-server"], {
      command: "python",
      args: ["-m", "other"],
    });
    assert.ok(mergedMcp.mcpServers["gemini-web"].args[0].endsWith(path.join("dist", "src", "index.js")));
  });

  it("aborts cleanly without overwriting malformed mcp_config.json", async () => {
    const sandbox = makeTempDir("gemini-inst-corrupt-");
    const pluginsDir = path.join(sandbox, "agy-plugins");
    const mcpConfigPath = path.join(sandbox, "mcp_config.json");
    const brokenContent = "{ broken: json";
    fs.writeFileSync(mcpConfigPath, brokenContent, "utf8");

    await assert.rejects(
      () =>
        runInstall({
          host: "agy",
          dryRun: false,
          updateMcp: true,
          pluginsDir,
          mcpConfigPath,
        }),
      (err: unknown) => err instanceof Error && err.message.includes("Malformed JSON")
    );
    assert.equal(fs.readFileSync(mcpConfigPath, "utf8"), brokenContent);
  });

  it("refuses writing inside the repository root", async () => {
    const insideRepo = path.join(process.cwd(), "tmp-bad-install-dest");
    await assert.rejects(
      () => runInstall({ host: "agy", dryRun: true, pluginsDir: insideRepo }),
      (err: unknown) => err instanceof Error && err.message.includes("Refusing to write")
    );
  });
});
