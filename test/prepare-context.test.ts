import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { prepareContextForBrowser } from "../src/prepare-context.js";
import { McpToolError } from "../src/types.js";

const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWAAAAABJRU5ErkJggg==",
  "base64"
);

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

describe("prepareContextForBrowser (built-in browser staging)", () => {
  it("stages core files cleanly, disambiguates colliding basenames, and emits Task/Neon/High guidance", async () => {
    const homeDir = makeTempDir("gemini-prep-home-");
    const wsDir = makeTempDir("gemini-prep-ws-");
    const stageDir = makeTempDir("gemini-prep-stage-");
    const cfg = loadConfig({ GEMINI_MCP_HOME: homeDir });

    fs.mkdirSync(path.join(wsDir, "a"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "b"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "a", "index.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(wsDir, "b", "index.ts"), "export const b = 2;\n", "utf8");

    const res = await prepareContextForBrowser(
      {
        prompt: "Review these two entrypoints and propose an implementation plan.",
        intent: "plan",
        base_dir: wsDir,
        files: ["a/index.ts", "b/index.ts"],
        upload_strategy: "attach",
        truncate_large_files: false,
        raw_prompt: false,
        language: "zh",
        stage_uploads_dir: stageDir,
      },
      cfg
    );

    assert.equal(res.ok, true);
    assert.equal(res.mode_recommended, "task");
    assert.equal(res.model_recommended, "Neon");
    assert.equal(res.thinking_level_recommended, "high");
    assert.equal(res.staged_uploads.length, 2);
    assert.deepEqual(
      res.staged_uploads.map((s) => s.filename),
      ["index.ts", "index-2.ts"]
    );
    assert.equal(fs.existsSync(path.join(stageDir, "index.ts")), true);
    assert.equal(fs.existsSync(path.join(stageDir, "index-2.ts")), true);
    assert.ok(fs.existsSync(res.prompt_file));
    assert.ok(res.built_in_browser_guide.some((g) => g.includes("index.ts, index-2.ts")));
  });

  it("collects Git changed files & diff for built-in browser review while blocking secrets", async () => {
    const homeDir = makeTempDir("gemini-prep-git-home-");
    const repoDir = makeTempDir("gemini-prep-git-repo-");
    const stageDir = makeTempDir("gemini-prep-git-stage-");
    const cfg = loadConfig({ GEMINI_MCP_HOME: homeDir });

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
      windowsHide: true,
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
      stdio: "ignore",
      windowsHide: true,
    });
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repoDir,
      stdio: "ignore",
      windowsHide: true,
    });

    fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const x = 99;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=123\n", "utf8");

    const res = await prepareContextForBrowser(
      {
        prompt: "Review changed code",
        intent: "review",
        base_dir: repoDir,
        include_changed_files: true,
        include_git_diff: true,
        upload_strategy: "bundle",
        truncate_large_files: false,
        raw_prompt: false,
        language: "en",
        stage_uploads_dir: stageDir,
      },
      cfg
    );

    assert.equal(res.mode_recommended, "task");
    assert.equal(res.upload_summary.strategy_used, "bundle");
    assert.equal(res.staged_uploads.length, 1);
    assert.equal(res.staged_uploads[0].filename, "context-bundle.md");
    assert.ok(fs.existsSync(res.staged_uploads[0].staged_path));
    assert.ok(res.skipped_files.some((s) => s.path === ".env" && s.reason === "skipped_sensitive"));
    assert.ok(res.final_prompt.includes("+export const x = 99;"));
  });

  it("prepares Nano Banana image prompts without envelope wrappers, locks to chat, and stages reference PNGs", async () => {
    const homeDir = makeTempDir("gemini-prep-img-home-");
    const wsDir = makeTempDir("gemini-prep-img-ws-");
    const stageDir = makeTempDir("gemini-prep-img-stage-");
    const cfg = loadConfig({ GEMINI_MCP_HOME: homeDir });

    fs.writeFileSync(path.join(wsDir, "ref.png"), ONE_BY_ONE_PNG);

    const res = await prepareContextForBrowser(
      {
        prompt: "画一只蓝色极简猫猫图标",
        intent: "image",
        base_dir: wsDir,
        files: ["ref.png"],
        upload_strategy: "auto",
        truncate_large_files: false,
        raw_prompt: false,
        language: "zh",
        stage_uploads_dir: stageDir,
      },
      cfg
    );

    assert.equal(res.mode_recommended, "chat");
    assert.equal(res.model_recommended, "Nano Banana (制作图片)");
    assert.equal(res.thinking_level_recommended, undefined);
    assert.equal(res.final_prompt, "画一只蓝色极简猫猫图标");
    assert.deepEqual(
      res.staged_uploads.map((s) => s.filename),
      ["ref.png"]
    );
    assert.ok(res.built_in_browser_guide.some((g) => g.includes("制作图片")));

    await assert.rejects(
      () =>
        prepareContextForBrowser(
          {
            prompt: "Invalid task mode for image",
            intent: "image",
            mode: "task",
            upload_strategy: "auto",
            truncate_large_files: false,
            raw_prompt: false,
            language: "zh",
          },
          cfg
        ),
      (err: unknown) => err instanceof McpToolError && err.code === "MODE_GUARD_BLOCKED"
    );
  });
});
