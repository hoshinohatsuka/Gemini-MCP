import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { collectGitReviewContext } from "../src/git-context.js";
import { McpToolError } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    windowsHide: true,
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("git-context review collector", () => {
  it("discovers modified, staged, untracked, and non-ASCII files while skipping sensitive, deleted, and ignored-dir files", async () => {
    const repoDir = makeTempDir("gemini-git-ctx-");
    const cfg = loadConfig({ GEMINI_MCP_HOME: makeTempDir("gemini-git-home-") });

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "old.ts"), "export const old = true;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "dist", "out.js"), "console.log(1);\n", "utf8");

    runGit(repoDir, ["init"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    runGit(repoDir, ["config", "user.name", "Test User"]);
    runGit(repoDir, ["add", "-A"]);
    runGit(repoDir, ["commit", "-m", "initial commit"]);

    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "new.ts"), "export const n = 1;\n", "utf8");
    runGit(repoDir, ["add", "src/new.ts"]);
    fs.writeFileSync(path.join(repoDir, "src", "untracked.ts"), "export const u = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "模块.ts"), "export const zh = true;\n", "utf8");
    fs.rmSync(path.join(repoDir, "src", "old.ts"));
    fs.writeFileSync(path.join(repoDir, "dist", "out.js"), "console.log(2);\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");

    const res = await collectGitReviewContext({
      baseDir: repoDir,
      includeChangedFiles: true,
      includeGitDiff: true,
      config: cfg,
    });

    const relChanged = res.changedFiles.map((p) => path.relative(repoDir, p).replace(/\\/g, "/"));
    assert.deepEqual(relChanged, ["src/app.ts", "src/new.ts", "src/untracked.ts", "src/模块.ts"]);
    assert.ok(
      res.skippedFiles.some((s) => s.path === ".env" && s.reason === "skipped_sensitive")
    );
    assert.ok(
      res.skippedFiles.some((s) => s.path === "dist/out.js" && s.reason === "skipped_ignored_dir")
    );
    assert.ok(res.diff?.includes("src/app.ts"));
    assert.ok(res.diff?.includes("+export const v = 2;"));
    assert.equal(res.diff?.includes("SECRET_KEY=topsecret"), false);
    assert.equal(res.diff?.includes("dist/out.js"), false);
  });

  it("supports git_base comparison and rejects invalid git_base flags or non-git directories", async () => {
    const repoDir = makeTempDir("gemini-git-base-");
    const cfg = loadConfig({ GEMINI_MCP_HOME: makeTempDir("gemini-git-base-home-") });

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const step = 1;\n", "utf8");
    runGit(repoDir, ["init"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    runGit(repoDir, ["config", "user.name", "Test User"]);
    runGit(repoDir, ["add", "-A"]);
    runGit(repoDir, ["commit", "-m", "commit 1"]);

    fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const step = 2;\n", "utf8");
    runGit(repoDir, ["add", "-A"]);
    runGit(repoDir, ["commit", "-m", "commit 2"]);

    const baseRes = await collectGitReviewContext({
      baseDir: repoDir,
      includeChangedFiles: true,
      includeGitDiff: true,
      gitBase: "HEAD~1",
      config: cfg,
    });
    assert.deepEqual(
      baseRes.changedFiles.map((p) => path.relative(repoDir, p).replace(/\\/g, "/")),
      ["src/core.ts"]
    );
    assert.ok(baseRes.diff?.includes("+export const step = 2;"));

    await assert.rejects(
      () =>
        collectGitReviewContext({
          baseDir: repoDir,
          includeChangedFiles: true,
          includeGitDiff: false,
          gitBase: "--upload-pack=bad",
          config: cfg,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "INVALID_INPUT"
    );

    const nonGitDir = makeTempDir("gemini-non-git-");
    const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = os.tmpdir();
    try {
      await assert.rejects(
        () =>
          collectGitReviewContext({
            baseDir: nonGitDir,
            includeChangedFiles: true,
            includeGitDiff: false,
            config: cfg,
          }),
        (err: unknown) => err instanceof McpToolError && err.code === "INVALID_INPUT"
      );
    } finally {
      if (prevCeiling === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      }
    }
  });
});
