import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isSensitiveFile, prepareUploads } from "../src/bundle.js";
import { loadConfig } from "../src/config.js";
import { AppConfig, McpToolError } from "../src/types.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-bundle-test-"));
}

describe("bundle", () => {
  let tmpRoot: string;
  let workspace: string;
  let artifactDir: string;
  let baseConfig: AppConfig;

  beforeEach(() => {
    tmpRoot = makeTempDir();
    workspace = path.join(tmpRoot, "repo");
    artifactDir = path.join(tmpRoot, "artifacts");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });
    baseConfig = loadConfig({});
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("identifies sensitive files accurately without false positives on token-named code/json", () => {
    assert.equal(isSensitiveFile(".env"), true);
    assert.equal(isSensitiveFile(".env.local"), true);
    assert.equal(isSensitiveFile(".env.example"), false);
    assert.equal(isSensitiveFile("private.key"), true);
    assert.equal(isSensitiveFile("cert.pem"), true);
    assert.equal(isSensitiveFile("id_ed25519"), true);
    assert.equal(isSensitiveFile("google-credentials.json"), true);

    assert.equal(isSensitiveFile("design-tokens.json"), false);
    assert.equal(isSensitiveFile("tokenizer.py"), false);
    assert.equal(isSensitiveFile("auth_token_helper.ts"), false);
  });

  it("skips noise dirs and sensitive files in directory scan, while rejecting explicit sensitive files", () => {
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "src", "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(workspace, "src", "design-tokens.json"), '{"color":"#fff"}\n', "utf8");
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=123\n", "utf8");
    fs.writeFileSync(path.join(workspace, ".env.example"), "SECRET=changeme\n", "utf8");
    fs.writeFileSync(path.join(workspace, "node_modules", "pkg", "index.js"), "ignored\n", "utf8");
    fs.writeFileSync(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    const res = prepareUploads({
      directories: ["."],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: false,
      artifactDir,
      config: baseConfig,
    });

    const paths = res.files.map((f) => f.path).sort();
    assert.deepEqual(paths, [".env.example", "src/app.ts", "src/design-tokens.json"]);
    assert.ok(res.skipped_files.some((s) => s.path === ".env" && s.reason === "skipped_sensitive"));

    assert.throws(
      () =>
        prepareUploads({
          files: [".env"],
          baseDir: workspace,
          strategy: "auto",
          includeLineNumbers: false,
          truncateLargeFiles: false,
          artifactDir,
          config: baseConfig,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "SENSITIVE_FILE_BLOCKED"
    );
  });

  it("rejects relative path traversal escaping base_dir and paths outside allowedRoots", () => {
    const outside = path.join(tmpRoot, "outside.txt");
    fs.writeFileSync(outside, "nope", "utf8");

    assert.throws(
      () =>
        prepareUploads({
          files: ["../outside.txt"],
          baseDir: workspace,
          strategy: "auto",
          includeLineNumbers: false,
          truncateLargeFiles: false,
          artifactDir,
          config: baseConfig,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "PATH_OUT_OF_BOUNDS"
    );

    const restrictedConfig: AppConfig = { ...baseConfig, allowedRoots: [workspace] };
    assert.throws(
      () =>
        prepareUploads({
          files: [outside],
          baseDir: workspace,
          strategy: "auto",
          includeLineNumbers: false,
          truncateLargeFiles: false,
          artifactDir,
          config: restrictedConfig,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "PATH_OUT_OF_BOUNDS"
    );
  });

  it("deduplicates identical file contents via sha256", () => {
    fs.writeFileSync(path.join(workspace, "a.ts"), "export const same = true;\n", "utf8");
    fs.writeFileSync(path.join(workspace, "b.ts"), "export const same = true;\n", "utf8");

    const res = prepareUploads({
      files: ["a.ts", "b.ts"],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: false,
      artifactDir,
      config: baseConfig,
    });

    assert.equal(res.files.length, 1);
    assert.equal(res.upload_summary.deduplicated_count, 1);
    assert.ok(res.skipped_files.some((s) => s.path === "b.ts" && s.reason === "duplicate_of:a.ts"));
  });

  it("fails fast on oversized files unless truncate_large_files=true", () => {
    const bigContent = "a".repeat(2000);
    fs.writeFileSync(path.join(workspace, "big.ts"), bigContent, "utf8");
    const tightConfig: AppConfig = {
      ...baseConfig,
      limits: {
        ...baseConfig.limits,
        maxSingleTextFileBytes: 500,
        maxTotalBytes: 10000,
      },
    };

    assert.throws(
      () =>
        prepareUploads({
          files: ["big.ts"],
          baseDir: workspace,
          strategy: "auto",
          includeLineNumbers: false,
          truncateLargeFiles: false,
          artifactDir,
          config: tightConfig,
        }),
      (err: unknown) =>
        err instanceof McpToolError &&
        err.code === "FILES_TOO_LARGE" &&
        err.hint?.includes("big.ts")
    );

    const truncated = prepareUploads({
      files: ["big.ts"],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: true,
      artifactDir,
      config: tightConfig,
    });
    assert.equal(truncated.files[0]?.truncated, true);
    assert.equal(truncated.warnings.length, 1);
  });

  it("routes auto mode: native for <=10 friendly files, bundle for >10 or non-native extensions, preserving media native", () => {
    fs.writeFileSync(path.join(workspace, "main.ts"), "console.log(1);\n", "utf8");
    fs.writeFileSync(path.join(workspace, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const nativePlan = prepareUploads({
      files: ["main.ts", "diagram.png"],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: false,
      artifactDir,
      config: baseConfig,
    });
    assert.equal(nativePlan.upload_summary.strategy_used, "attach");
    assert.equal(nativePlan.attached_paths.length, 2);

    // Non-native-friendly extension (.tsx) + media triggers mixed bundle + native media.
    fs.writeFileSync(path.join(workspace, "App.tsx"), "export const App = () => <div />;\n", "utf8");
    const mixedPlan = prepareUploads({
      files: ["main.ts", "App.tsx", "diagram.png"],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: true,
      truncateLargeFiles: false,
      artifactDir,
      config: baseConfig,
    });
    assert.equal(mixedPlan.upload_summary.strategy_used, "mixed");
    assert.equal(mixedPlan.attached_paths.length, 2);
    const bundlePath = mixedPlan.attached_paths.find((p) => p.endsWith("context-bundle.md"));
    assert.ok(bundlePath && fs.existsSync(bundlePath));
    const bundleText = fs.readFileSync(bundlePath, "utf8");
    assert.ok(bundleText.includes("1 | export const App"));
    assert.ok(bundleText.includes("## File Manifest"));

    // >10 friendly files also triggers bundling.
    const manyDir = path.join(workspace, "many");
    fs.mkdirSync(manyDir);
    const manyFiles: string[] = [];
    for (let i = 0; i < 12; i++) {
      const f = `many/file_${i}.ts`;
      fs.writeFileSync(path.join(workspace, f), `export const n${i} = ${i};\n`, "utf8");
      manyFiles.push(f);
    }
    const overLimitPlan = prepareUploads({
      files: manyFiles,
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: false,
      artifactDir,
      config: baseConfig,
    });
    assert.equal(overLimitPlan.upload_summary.strategy_used, "bundle");
    assert.equal(overLimitPlan.attached_paths.length, 1);

    assert.throws(
      () =>
        prepareUploads({
          files: manyFiles,
          baseDir: workspace,
          strategy: "attach",
          includeLineNumbers: false,
          truncateLargeFiles: false,
          artifactDir,
          config: baseConfig,
        }),
      (err: unknown) => err instanceof McpToolError && err.code === "FILES_TOO_LARGE"
    );
  });

  it("skips dangling symlinks/junctions gracefully instead of crashing directory scans", () => {
    const targetDir = path.join(tmpRoot, "dangling-target");
    const brokenLink = path.join(workspace, "broken-link");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, brokenLink, process.platform === "win32" ? "junction" : "dir");
    fs.rmdirSync(targetDir);
    fs.writeFileSync(path.join(workspace, "ok.ts"), "export const ok = true;\n", "utf8");

    const res = prepareUploads({
      directories: ["."],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: false,
      artifactDir,
      config: baseConfig,
    });

    assert.deepEqual(
      res.files.map((f) => f.path),
      ["ok.ts"]
    );
    assert.ok(
      res.skipped_files.some((s) => s.path === "broken-link" && s.reason === "skipped_unreadable")
    );
  });

  it("canonicalizes symlinked/junction allowedRoots consistently for nested directories", () => {
    const workspaceLink = path.join(tmpRoot, "workspace-link");
    fs.symlinkSync(workspace, workspaceLink, process.platform === "win32" ? "junction" : "dir");
    fs.mkdirSync(path.join(workspace, "nested"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "nested", "inside.ts"), "export const inside = 1;\n", "utf8");

    const restrictedConfig: AppConfig = {
      ...baseConfig,
      allowedRoots: [workspaceLink],
    };

    const res = prepareUploads({
      directories: ["."],
      baseDir: workspace,
      strategy: "auto",
      includeLineNumbers: false,
      truncateLargeFiles: false,
      artifactDir,
      config: restrictedConfig,
    });

    assert.deepEqual(
      res.files.map((f) => f.path),
      ["nested/inside.ts"]
    );
    assert.equal(
      res.skipped_files.some((s) => s.reason === "skipped_out_of_bounds"),
      false
    );
  });
});
