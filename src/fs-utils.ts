// Async Windows-resilient filesystem helpers inspired by keli-wen/cospan@2b8b89c
// (src/runtime/jobs/state-lock.mjs, MIT, Copyright (c) 2026 Keli Wen),
// rewritten without blocking Atomics.wait.

import crypto from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const WINDOWS_TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const raw = (err as { code?: unknown }).code;
    return typeof raw === "string" ? raw : undefined;
  }
  return undefined;
}

export function isTransientFsError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code !== undefined && WINDOWS_TRANSIENT_FS_CODES.has(code);
}

export async function withTransientFsRetryAsync<T>(
  op: () => Promise<T>,
  options?: { retries?: number; baseDelayMs?: number }
): Promise<T> {
  const retries = options?.retries ?? 5;
  const baseDelayMs = options?.baseDelayMs ?? 15;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await op();
    } catch (err) {
      lastError = err;
      if (!isTransientFsError(err) || attempt === retries) {
        throw err;
      }
      await delay(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastError;
}

export async function writeFileAtomicAsync(targetPath: string, content: string): Promise<void> {
  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, content, "utf8");
    await withTransientFsRetryAsync(() => fs.promises.rename(tmpPath, targetPath));
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function readTextRetryAsync(filePath: string): Promise<string> {
  return withTransientFsRetryAsync(() => fs.promises.readFile(filePath, "utf8"));
}

export async function rmRetryAsync(
  targetPath: string,
  options?: fs.RmOptions
): Promise<void> {
  await withTransientFsRetryAsync(() =>
    fs.promises.rm(targetPath, { recursive: true, force: true, ...options })
  );
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
