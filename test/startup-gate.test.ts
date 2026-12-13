import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { acquireStartupGate } from "../src/startup-gate.js";

describe("StartupGate", () => {
  let lockRoot: string;

  beforeEach(() => {
    lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-gate-test-"));
  });

  afterEach(() => {
    fs.rmSync(lockRoot, { recursive: true, force: true });
  });

  it("serializes two concurrent acquisitions on the same key", async () => {
    const events: string[] = [];

    const first = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      waitTimeoutMs: 5000,
    });
    assert.equal(first.acquired, true);
    events.push("first-acquired");

    const secondPromise = acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      waitTimeoutMs: 5000,
      pollMs: 15,
    }).then(async (handle) => {
      events.push("second-acquired");
      await handle.release();
      return handle;
    });

    await delay(80);
    assert.deepEqual(events, ["first-acquired"]);

    events.push("first-releasing");
    await first.release();

    const second = await secondPromise;
    assert.equal(second.acquired, true);
    assert.deepEqual(events, ["first-acquired", "first-releasing", "second-acquired"]);
  });

  it("reaps leftover empty lock directory and acquires immediately", async () => {
    const emptyLockDir = path.join(lockRoot, "chrome-start-port-9222.lock");
    fs.mkdirSync(emptyLockDir, { recursive: true });

    const gate = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      waitTimeoutMs: 1000,
      pollMs: 15,
    });
    assert.equal(gate.acquired, true);
    await gate.release();
    assert.equal(fs.existsSync(emptyLockDir), false);
  });

  it("reaps dead-PID single-owner lock directory and acquires cleanly", async () => {
    const staleLockDir = path.join(lockRoot, "chrome-start-port-9222.lock");
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleLockDir, "owner-99999999-00000000-0000-0000-0000-000000000000"),
      "",
      "utf8"
    );

    const gate = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      staleMs: 60_000,
      waitTimeoutMs: 1000,
      pollMs: 15,
    });
    assert.equal(gate.acquired, true);
    await gate.release();
  });

  it("reaps mtime-stale single-owner lock directory and acquires cleanly", async () => {
    const staleLockDir = path.join(lockRoot, "chrome-start-port-9222.lock");
    const marker = path.join(
      staleLockDir,
      `owner-${process.pid}-11111111-1111-1111-1111-111111111111`
    );
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(marker, "", "utf8");
    const oldTime = new Date(Date.now() - 500);
    fs.utimesSync(marker, oldTime, oldTime);

    const gate = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      staleMs: 40,
      waitTimeoutMs: 1000,
      pollMs: 15,
    });
    assert.equal(gate.acquired, true);
    await gate.release();
  });

  it("auto-releases after holdTimeoutMs so a queued waiter acquires without manual release", async () => {
    const first = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 60,
      staleMs: 5000,
      waitTimeoutMs: 5000,
    });
    assert.equal(first.acquired, true);

    const second = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      staleMs: 5000,
      waitTimeoutMs: 2000,
      pollMs: 15,
    });
    assert.equal(second.acquired, true);
    await second.release();
    await first.release();
  });

  it("fails open on waitTimeoutMs expiry and aborts promptly on AbortSignal", async () => {
    const warnings: string[] = [];
    const holder = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      staleMs: 10_000,
      waitTimeoutMs: 5000,
    });
    assert.equal(holder.acquired, true);

    const timedOut = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      staleMs: 10_000,
      waitTimeoutMs: 50,
      pollMs: 15,
      onWarn: (msg) => warnings.push(msg),
    });
    assert.equal(timedOut.acquired, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.aborted, false);
    assert.ok(warnings.some((w) => w.includes("timed out")));

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const aborted = await acquireStartupGate({
      lockRoot,
      key: "port-9222",
      holdTimeoutMs: 5000,
      staleMs: 10_000,
      waitTimeoutMs: 5000,
      pollMs: 15,
      signal: controller.signal,
    });
    assert.equal(aborted.acquired, false);
    assert.equal(aborted.aborted, true);

    await holder.release();
  });
});
