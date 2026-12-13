// Cross-process cold-start serialization gate adapted from keli-wen/cospan@2b8b89c
// (src/runtime/jobs/startup-gate.mjs, MIT, Copyright (c) 2026 Keli Wen),
// using fully async timers/promises without Atomics.wait.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  getErrorCode,
  isTransientFsError,
  rmRetryAsync,
  withTransientFsRetryAsync,
} from "./fs-utils.js";

const CONTENDED_CODES = new Set(["EEXIST", "ENOTEMPTY", "EPERM", "EBUSY", "EACCES"]);
const OWNER_RE = /^owner-(\d+)-[a-f0-9-]+$/;

const DEFAULT_HOLD_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_LOCK_MS = 20_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 50;

export interface StartupGateOptions {
  lockRoot: string;
  key: string;
  holdTimeoutMs?: number;
  staleMs?: number;
  waitTimeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onWarn?: (message: string) => void;
}

export interface StartupGateHandle {
  acquired: boolean;
  aborted: boolean;
  timedOut: boolean;
  release: () => Promise<void>;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return getErrorCode(err) === "EPERM";
  }
}

async function touchMarker(filePath: string): Promise<void> {
  const now = new Date();
  await fs.promises.utimes(filePath, now, now).catch(() => {});
}

async function isOwnerStale(
  lockDir: string,
  entry: string,
  staleMs: number
): Promise<boolean> {
  const match = OWNER_RE.exec(entry);
  const holderPid = match ? Number(match[1]) : 0;
  if (holderPid > 1 && !pidAlive(holderPid)) {
    return true;
  }
  try {
    const stat = await fs.promises.stat(path.join(lockDir, entry));
    return Date.now() - stat.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

async function reapStaleLock(lockDir: string, staleMs: number): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(lockDir);
  } catch {
    return;
  }
  if (entries.length === 0) {
    await fs.promises.rmdir(lockDir).catch(() => {});
    return;
  }
  if (entries.length === 1 && (await isOwnerStale(lockDir, entries[0], staleMs))) {
    try {
      await fs.promises.unlink(path.join(lockDir, entries[0]));
    } catch (err) {
      if (getErrorCode(err) !== "ENOENT") {
        return;
      }
    }
    await fs.promises.rmdir(lockDir).catch(() => {});
  }
}

async function releaseLockDir(lockDir: string, owner: string): Promise<void> {
  try {
    await withTransientFsRetryAsync(async () => {
      try {
        await fs.promises.unlink(path.join(lockDir, owner));
      } catch (err) {
        if (getErrorCode(err) !== "ENOENT") throw err;
      }
    });
  } catch (err) {
    if (!isTransientFsError(err) && getErrorCode(err) !== "ENOENT") {
      // Best-effort release.
    }
  }

  try {
    await withTransientFsRetryAsync(async () => {
      try {
        await fs.promises.rmdir(lockDir);
      } catch (err) {
        const code = getErrorCode(err);
        if (code !== "ENOENT" && code !== "ENOTEMPTY") throw err;
      }
    });
  } catch {
    // Best-effort release.
  }
}

function createGateHandle(
  lockDir: string,
  owner: string,
  holdTimeoutMs: number
): StartupGateHandle {
  let releasePromise: Promise<void> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  const release = (): Promise<void> => {
    if (releasePromise) return releasePromise;
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
    releasePromise = releaseLockDir(lockDir, owner);
    return releasePromise;
  };

  holdTimer = setTimeout(() => {
    void release();
  }, holdTimeoutMs);
  holdTimer.unref?.();

  return {
    acquired: true,
    aborted: false,
    timedOut: false,
    release,
  };
}

function makeNoopGate(aborted = false, timedOut = false): StartupGateHandle {
  return {
    acquired: false,
    aborted,
    timedOut,
    release: async () => {},
  };
}

interface ResolvedGateConfig {
  safeKey: string;
  lockDir: string;
  holdTimeoutMs: number;
  staleMs: number;
  waitTimeoutMs: number;
  pollMs: number;
  signal?: AbortSignal;
  onWarn?: (message: string) => void;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value && value > 0 ? value : fallback;
}

function resolveGateConfig(options: StartupGateOptions): ResolvedGateConfig {
  const holdTimeoutMs = positiveOr(options.holdTimeoutMs, DEFAULT_HOLD_TIMEOUT_MS);
  const defaultStale = Math.max(DEFAULT_STALE_LOCK_MS, holdTimeoutMs + 5_000);
  const safeKey = options.key.replace(/[^a-z0-9_-]/gi, "_");
  return {
    safeKey,
    lockDir: path.join(options.lockRoot, `chrome-start-${safeKey}.lock`),
    holdTimeoutMs,
    staleMs: positiveOr(options.staleMs, defaultStale),
    waitTimeoutMs: positiveOr(options.waitTimeoutMs, DEFAULT_WAIT_TIMEOUT_MS),
    pollMs: positiveOr(options.pollMs, DEFAULT_POLL_MS),
    signal: options.signal,
    onWarn: options.onWarn,
  };
}

async function waitForLockAcquire(
  cfg: ResolvedGateConfig,
  owner: string,
  candidate: string
): Promise<StartupGateHandle> {
  const candidateMarker = path.join(candidate, owner);
  const touchIntervalMs = Math.max(250, Math.min(2000, Math.floor(cfg.staleMs / 3)));
  let lastTouchMs = Date.now();
  const deadline = Date.now() + cfg.waitTimeoutMs;

  while (!cfg.signal?.aborted) {
    try {
      await fs.promises.rename(candidate, cfg.lockDir);
      await touchMarker(path.join(cfg.lockDir, owner));
      return createGateHandle(cfg.lockDir, owner, cfg.holdTimeoutMs);
    } catch (err) {
      const code = getErrorCode(err);
      if (!code || !CONTENDED_CODES.has(code)) {
        cfg.onWarn?.(`Startup gate error for ${cfg.safeKey} (${code ?? String(err)}); continuing.`);
        return makeNoopGate();
      }
    }

    await reapStaleLock(cfg.lockDir, cfg.staleMs);
    if (Date.now() >= deadline) {
      cfg.onWarn?.(`Startup gate timed out for ${cfg.safeKey}; continuing without serialization.`);
      return makeNoopGate(false, true);
    }

    await delay(cfg.pollMs, undefined, cfg.signal ? { signal: cfg.signal } : undefined).catch(
      () => {}
    );
    const now = Date.now();
    if (!cfg.signal?.aborted && now - lastTouchMs >= touchIntervalMs) {
      await touchMarker(candidateMarker);
      lastTouchMs = now;
    }
  }

  return makeNoopGate(true, false);
}

export async function acquireStartupGate(
  options: StartupGateOptions
): Promise<StartupGateHandle> {
  if (!options.key || options.signal?.aborted) {
    return makeNoopGate(Boolean(options.signal?.aborted), false);
  }

  const cfg = resolveGateConfig(options);
  const owner = `owner-${process.pid}-${crypto.randomUUID()}`;
  const candidate = `${cfg.lockDir}.${owner}`;

  try {
    await fs.promises.mkdir(options.lockRoot, { recursive: true });
    await fs.promises.mkdir(candidate);
    await fs.promises.writeFile(path.join(candidate, owner), "", "utf8");
  } catch (err) {
    const code = getErrorCode(err) ?? (err instanceof Error ? err.message : String(err));
    cfg.onWarn?.(`Startup gate unavailable for ${cfg.safeKey} (${code}); continuing.`);
    await rmRetryAsync(candidate).catch(() => {});
    return makeNoopGate();
  }

  try {
    return await waitForLockAcquire(cfg, owner, candidate);
  } finally {
    await rmRetryAsync(candidate).catch(() => {});
  }
}
