import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("layered config & provenance", () => {
  it("merges builtin < user home < explicit GEMINI_CONFIG_PATH < env and records provenance", () => {
    const homeDir = makeTempDir("gemini-cfg-home-");
    const userCfgPath = path.join(homeDir, "config.json");
    fs.writeFileSync(
      userCfgPath,
      JSON.stringify({
        cdpUrl: "http://127.0.0.1:9333",
        limits: { defaultWaitSeconds: 45, maxRetainedRuns: 20 },
      }),
      "utf8"
    );

    const explicitCfgPath = path.join(makeTempDir("gemini-cfg-explicit-"), "custom.json");
    fs.writeFileSync(
      explicitCfgPath,
      JSON.stringify({
        cdpUrl: "http://127.0.0.1:9444",
        limits: { defaultWaitSeconds: 25 },
      }),
      "utf8"
    );

    const cfg = loadConfig({
      GEMINI_MCP_HOME: homeDir,
      GEMINI_CONFIG_PATH: explicitCfgPath,
      GEMINI_CDP_URL: "http://127.0.0.1:9555",
      GEMINI_ALLOW_TASK_MODE: "false",
    });

    assert.equal(cfg.homeDir, homeDir);
    assert.equal(cfg.cdpUrl, "http://127.0.0.1:9555");
    assert.equal(cfg.allowTaskMode, false);
    assert.equal(cfg.limits.defaultWaitSeconds, 25);
    assert.equal(cfg.limits.maxRetainedRuns, 20);
    assert.equal(cfg.configSource, explicitCfgPath);

    assert.ok(cfg.configLayers);
    assert.equal(cfg.configLayers.find((l) => l.name === "builtin")?.loaded, true);
    assert.equal(cfg.configLayers.find((l) => l.name === "user")?.loaded, true);
    assert.equal(cfg.configLayers.find((l) => l.name === "explicit")?.loaded, true);
    assert.equal(cfg.configLayers.find((l) => l.name === "env")?.loaded, true);

    const provByKey = new Map((cfg.configProvenance ?? []).map((p) => [p.key, p]));
    assert.equal(provByKey.get("cdpUrl")?.source, "env");
    assert.equal(provByKey.get("allowTaskMode")?.source, "env");
    assert.equal(provByKey.get("limits.defaultWaitSeconds")?.source, "explicit");
    assert.equal(provByKey.get("limits.maxRetainedRuns")?.source, "user");
  });

  it("defaults model to Neon and thinking level to high, and supports env overrides", () => {
    const cleanHome = makeTempDir("gemini-cfg-defaults-");
    const defaultsCfg = loadConfig({ GEMINI_MCP_HOME: cleanHome });
    assert.equal(defaultsCfg.defaultModel, "Neon");
    assert.equal(defaultsCfg.defaultThinkingLevel, "high");

    const overrideCfg = loadConfig({
      GEMINI_MCP_HOME: cleanHome,
      GEMINI_DEFAULT_MODEL: "Hydrogen",
      GEMINI_DEFAULT_THINKING_LEVEL: "中",
    });
    assert.equal(overrideCfg.defaultModel, "Hydrogen");
    assert.equal(overrideCfg.defaultThinkingLevel, "medium");
    const provByKey = new Map((overrideCfg.configProvenance ?? []).map((p) => [p.key, p]));
    assert.equal(provByKey.get("defaultModel")?.source, "env");
    assert.equal(provByKey.get("defaultThinkingLevel")?.source, "env");

    const userFallbackHome = makeTempDir("gemini-cfg-blank-env-");
    fs.writeFileSync(
      path.join(userFallbackHome, "config.json"),
      JSON.stringify({ defaultThinkingLevel: "low" }),
      "utf8"
    );
    const fallbackCfg = loadConfig({
      GEMINI_MCP_HOME: userFallbackHome,
      GEMINI_DEFAULT_THINKING_LEVEL: "   ",
    });
    assert.equal(fallbackCfg.defaultThinkingLevel, "low");
  });

  it("throws explicit error containing file path when user or explicit config JSON is malformed", () => {
    const homeDir = makeTempDir("gemini-cfg-bad-user-");
    const badUserPath = path.join(homeDir, "config.json");
    fs.writeFileSync(badUserPath, "{ bad json", "utf8");

    assert.throws(
      () => loadConfig({ GEMINI_MCP_HOME: homeDir }),
      (err: unknown) => err instanceof Error && err.message.includes(badUserPath)
    );

    const cleanHome = makeTempDir("gemini-cfg-clean-");
    const badExplicitPath = path.join(cleanHome, "explicit.json");
    fs.writeFileSync(badExplicitPath, "[1, 2, 3]", "utf8");

    assert.throws(
      () => loadConfig({ GEMINI_MCP_HOME: cleanHome, GEMINI_CONFIG_PATH: badExplicitPath }),
      (err: unknown) => err instanceof Error && err.message.includes(badExplicitPath)
    );
  });
});
