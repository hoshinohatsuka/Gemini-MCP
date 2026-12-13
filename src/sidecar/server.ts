// Hardened Antigravity Sidecar server adapted in part from keli-wen/cospan@2b8b89c
// (src/hosts/sidebar/sidecar-server.mjs, MIT, Copyright (c) 2026 Keli Wen).

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRuntimeDirs, loadConfig } from "../config.js";
import { deleteCompletedRun, JOB_ID_PATTERN, writeCancelRequest } from "../job-store.js";
import { Logger, McpToolError } from "../types.js";
import { readBoardJobDetail, readBoardSnapshot } from "./board-store.js";

const BIND_HOST = "127.0.0.1";
const MAX_JSON_BODY_BYTES = 64 * 1024;

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 64 KiB limit.");
  }
}

class BadJsonBodyError extends Error {
  constructor(cause: unknown) {
    super("Malformed JSON request body.", { cause });
  }
}

interface StaticAssetMeta {
  file: string;
  type: string;
}

function resolveDefaultWebDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "web"),
    path.resolve(here, "..", "..", "..", "web"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "board.html"))) {
      return dir;
    }
  }
  throw new Error(`Could not locate web/ directory in: ${candidates.join(", ")}`);
}

function buildStaticRoutes(webDir: string): Record<string, StaticAssetMeta> {
  return {
    "/": { file: path.join(webDir, "board.html"), type: "text/html; charset=utf-8" },
    "/board.css": { file: path.join(webDir, "board.css"), type: "text/css; charset=utf-8" },
    "/board.js": { file: path.join(webDir, "board.js"), type: "application/javascript; charset=utf-8" },
    "/sidecar-bridge.js": {
      file: path.join(webDir, "sidecar-bridge.js"),
      type: "application/javascript; charset=utf-8",
    },
  };
}

function sendResponse(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  sendResponse(res, status, "application/json; charset=utf-8", JSON.stringify(payload), extraHeaders);
}

function isAuthorizedApiRequest(req: http.IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return false;
  const headerVal = req.headers["x-sidecar-token"];
  const provided = typeof headerVal === "string" ? headerVal : "";
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length || expectedBuf.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new BadJsonBodyError(new Error("Body must be a JSON object.")));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(new BadJsonBodyError(err));
      }
    });
  });
}

function mapActionError(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  err: unknown
): void {
  if (err instanceof PayloadTooLargeError) {
    res.once("finish", () => {
      req.destroy();
    });
    sendJson(res, 413, { ok: false, error: err.message }, { Connection: "close" });
    return;
  }
  if (err instanceof BadJsonBodyError) {
    sendJson(res, 400, { ok: false, error: err.message });
    return;
  }
  if (err instanceof McpToolError) {
    const status = err.code === "JOB_NOT_FOUND" ? 404 : 400;
    sendJson(res, status, { ok: false, code: err.code, error: err.message });
    return;
  }
  sendJson(res, 500, {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
}

async function handleApiGet(
  res: http.ServerResponse,
  url: URL,
  runsDir: string,
  logger?: Logger
): Promise<boolean> {
  if (url.pathname === "/api/board") {
    const rawLimit = Number(url.searchParams.get("limit") || 25);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 25;
    const board = await readBoardSnapshot(runsDir, limit, logger);
    sendJson(res, 200, board);
    return true;
  }
  if (url.pathname === "/api/job") {
    const id = (url.searchParams.get("id") || "").trim();
    const detail = await readBoardJobDetail(runsDir, id, logger);
    sendJson(res, 200, detail);
    return true;
  }
  return false;
}

async function handleApiPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  runsDir: string
): Promise<boolean> {
  if (url.pathname !== "/api/cancel" && url.pathname !== "/api/delete") {
    return false;
  }
  const body = await readJsonBody(req);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!JOB_ID_PATTERN.test(id)) {
    sendJson(res, 400, { ok: false, error: `Invalid job id format: ${id || "(empty)"}` });
    return true;
  }

  if (url.pathname === "/api/cancel") {
    const result = await writeCancelRequest(runsDir, id);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const deleted = await deleteCompletedRun(runsDir, id);
  if ("conflict" in deleted) {
    sendJson(res, 409, {
      ok: false,
      conflict: true,
      status: deleted.status,
      error: `Cannot delete active job "${id}" (status=${deleted.status}). Cancel it first.`,
    });
    return true;
  }
  sendJson(res, 200, { ok: true, ...deleted });
  return true;
}

async function dispatchRequest(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  runsDir: string;
  expectedToken: string;
  staticRoutes: Record<string, StaticAssetMeta>;
  logger?: Logger;
}): Promise<void> {
  const { req, res, runsDir, expectedToken, staticRoutes, logger } = params;
  const url = new URL(req.url || "/", `http://${BIND_HOST}`);
  if (url.pathname.startsWith("/api/")) {
    if (!isAuthorizedApiRequest(req, expectedToken)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    try {
      if (req.method === "GET" && (await handleApiGet(res, url, runsDir, logger))) return;
      if (req.method === "POST" && (await handleApiPost(req, res, url, runsDir))) return;
      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      mapActionError(req, res, err);
    }
    return;
  }

  if (req.method === "GET" && url.pathname in staticRoutes) {
    const meta = staticRoutes[url.pathname];
    const body = fs.readFileSync(meta.file, "utf8");
    sendResponse(res, 200, meta.type, body);
    return;
  }
  sendJson(res, 404, { ok: false, error: "Not Found" });
}

export interface StartSidecarOptions {
  port?: number;
  token?: string;
  runsDir?: string;
  webDir?: string;
  quiet?: boolean;
  logger?: Logger;
}

export interface StartedSidecar {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  runsDir: string;
  close: () => Promise<void>;
}

export function startSidecarServer(options: StartSidecarOptions = {}): Promise<StartedSidecar> {
  const cfg = options.runsDir ? undefined : loadConfig();
  const runsDir = options.runsDir ?? ensureRuntimeDirs(cfg!.homeDir).runsDir;
  fs.mkdirSync(runsDir, { recursive: true });

  const listenPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const expectedToken =
    options.token !== undefined
      ? String(options.token)
      : String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "");
  const webDir = options.webDir ?? resolveDefaultWebDir();
  const staticRoutes = buildStaticRoutes(webDir);

  const server = http.createServer((req, res) => {
    void dispatchRequest({
      req,
      res,
      runsDir,
      expectedToken,
      staticRoutes,
      logger: options.logger,
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, BIND_HOST, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : listenPort;
      if (!options.quiet) {
        process.stdout.write(`[sidecar] listening on ${BIND_HOST}:${actualPort}\n`);
      }
      resolve({
        server,
        host: BIND_HOST,
        port: actualPort,
        url: `http://${BIND_HOST}:${actualPort}`,
        runsDir,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function parseCliPortArg(argv: string[]): number | undefined {
  const idx = argv.indexOf("--port");
  if (idx >= 0 && argv[idx + 1] !== undefined) {
    const parsed = Number(argv[idx + 1]);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export async function runSidecarCli(argv: string[] = process.argv.slice(2)): Promise<StartedSidecar> {
  const started = await startSidecarServer({ port: parseCliPortArg(argv) });
  const shutdown = () => {
    void started.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return started;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await runSidecarCli(process.argv.slice(2));
}
