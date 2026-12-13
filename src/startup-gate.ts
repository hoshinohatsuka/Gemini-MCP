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

export async function acquireStartupGate(
  options: StartupGateOptions
): Promise<StartupGateHandle> {
  const { lockRoot, key, signal, onWarn } = options;
  if (!key || signal?.aborted) {
    return makeNoopGate(Boolean(signal?.aborted), false);
  }

  const holdTimeoutMs =
    options.holdTimeoutMs && options.holdTimeoutMs > 0
      ? options.holdTimeoutMs
      : DEFAULT_HOLD_TIMEOUT_MS;
  const staleMs =
    options.staleMs && options.staleMs > 0
      ? options.staleMs
      : Math.max(DEFAULT_STALE_LOCK_MS, holdTimeoutMs + 5_000);
  const waitTimeoutMs =
    options.waitTimeoutMs && options.waitTimeoutMs > 0
      ? options.waitTimeoutMs
      : DEFAULT_WAIT_TIMEOUT_MS;
  const pollMs =
    options.pollMs && options.pollMs > 0 ? options.pollMs : DEFAULT_POLL_MS;

  const safeKey = key.replace(/[^a-z0-9_-]/gi, "_");
  const lockDir = path.join(lockRoot, `chrome-start-${safeKey}.lock`);
  const owner = `owner-${process.pid}-${crypto.randomUUID()}`;
  const candidate = `${lockDir}.${owner}`;
  const candidateMarker = path.join(candidate, owner);

  try {
    await fs.promises.mkdir(lockRoot, { recursive: true });
    await fs.promises.mkdir(candidate);
    await fs.promises.writeFile(candidateMarker, "", "utf8");
  } catch (err) {
    const code = getErrorCode(err) ?? (err instanceof Error ? err.message : String(err));
    onWarn?.(`Startup gate unavailable for ${safeKey} (${code}); continuing.`);
    await rmRetryAsync(candidate).catch(() => {});
    return makeNoopGate();
  }

  const touchIntervalMs = Math.max(250, Math.min(2000, Math.floor(staleMs / 3)));
  let lastTouchMs = Date.now();
  const deadline = Date.now() + waitTimeoutMs;

  try {
    while (!signal?.aborted) {
      try {
        await fs.promises.rename(candidate, lockDir);
        await touchMarker(path.join(lockDir, owner));
        return createGateHandle(lockDir, owner, holdTimeoutMs);
      } catch (err) {
        const code = getErrorCode(err);
        if (!code || !CONTENDED_CODES.has(code)) {
          onWarn?.(
            `Startup gate error for ${safeKey} (${code ?? String(err)}); continuing.`
          );
          return makeNoopGate();
        }
      }

      await reapStaleLock(lockDir, staleMs);

      if (Date.now() >= deadline) {
        onWarn?.(`Startup gate timed out for ${safeKey}; continuing without serialization.`);
        return makeNoopGate(false, true);
      }

      await delay(pollMs, undefined, signal ? { signal } : undefined).catch(() => {});

      const now = Date.now();
      if (!signal?.aborted && now - lastTouchMs >= touchIntervalMs) {
        await touchMarker(candidateMarker);
        lastTouchMs = now;
      }
    }

    return makeNoopGate(true, false);
  } finally {
    await rmRetryAsync(candidate).catch(() => {});
  }
}
