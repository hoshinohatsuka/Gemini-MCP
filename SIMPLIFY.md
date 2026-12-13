# Simplification & Anti-Bloat Guide (`SIMPLIFY.md`)

> **The best code is the code you never wrote.**
> [`eslint.config.mjs`](eslint.config.mjs) enforces mechanical caps (`<= 600` lines/file, `<= 120` lines/fn, `<= 4` depth, `<= 20` complexity, acyclic unidirectional DAG). This guide governs the **semantic simplicity** linters cannot verify.

## 1. The Simplicity Ladder

Stop at the earliest rung that solves the verified requirement:
1. **Skip (YAGNI)**: Do not add speculative abstractions, extra MCP tool names, or unrequested flags.
2. **Reuse In-Repo Modules**: Reuse `job-store.ts`, `file-safety.ts`, `fs-utils.ts`, `observation.ts`, `cdp-dom.ts`, `stream-outcome.ts`, `launcher.ts`.
3. **Prefer `node:` Built-ins**: Use `node:fs`, `node:http`, `node:crypto`, `node:timers/promises`, `node:path` without adding new runtime dependencies.
4. **Prefer Native Host/Web Primitives**: Use `document.visibilitychange`, `IntersectionObserver`, and standard DOM APIs (`textContent`) rather than custom frameworks or bundlers.
5. **Smallest Explicit Helper**: Split only along true responsibility or layer boundaries.

## 2. Never Simplify Away

- Fail-closed mode guards (`LOCKED_CHAT_INTENTS`), login/CAPTCHA stop gates, or path boundary checks (`allowedRoots` & sensitive file filters).
- Explicit config JSON syntax errors (never silently fall back to defaults when user config fails to parse).
- Sidecar `timingSafeEqual` token auth, `413` size limits, `history.replaceState` token stripping, `event.source === window.parent` checks, and `cancel.request` protections.
- Windows async FS retry resilience (`EPERM`, `EBUSY`, `EACCES`).

## 3. Process & Lock Budget

- Do not introduce background watchdogs, extra TCP IPC ports, or periodic OS process polling (`ps` / `powershell`).
- `Gemini-MCP` communicates cross-process with the Antigravity Sidecar strictly via durable workspace-external job artifacts (`runs/<jobId>/{meta,status,progress}.json`, `response.md`, and `cancel.request`) and `StartupGate` directory locks.
