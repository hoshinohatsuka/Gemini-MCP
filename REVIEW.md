# Code Review Guide (`REVIEW.md`)

> `REVIEW.md` answers one question: **can this change safely merge, and what evidence proves it?**
> For architectural simplicity and anti-bloat rules, see [`SIMPLIFY.md`](SIMPLIFY.md).

## 1. Observable Impact First

Before judging style, verify the real caller contract:
1. Does the diff actually solve the concrete bug or requirement?
2. Could a caller (human user or coding agent) receive a wrong, silently swallowed, bloated, or stale result?
3. Are `stdout` (pure MCP JSON-RPC), `status.json`, `meta.json`, and `response.md` mutually consistent?

## 2. Four Mandatory Review Lenses

1. **MCP Agent-Loop & Browser State Fidelity**
   - `plan`, `architecture`, and `review` intents remain strictly locked to `mode="chat"` (`LOCKED_CHAT_INTENTS`).
   - `LOGIN_REQUIRED` and `HUMAN_VERIFICATION_REQUIRED` must stop immediately and surface `status: "attention"` (`isError: false`), `needs_user_action`, and actionable `recovery` — never bypass auth or CAPTCHA.
   - Streaming verdicts go through `StreamOutcome`; progress snapshots stay strictly `<= 8 KiB`; inline responses respect `maxInlineResponseBytes` while preserving full text in `response.md`.
2. **Windows & Cross-Platform Safety**
   - Never use blocking `Atomics.wait` or synchronous `powershell.exe` polling in runtime loops.
   - Use async `timers/promises` retries for transient Windows file locks (`EPERM`, `EBUSY`, `EACCES`).
   - All JSON outputs (especially MCP configs and plugin manifests) must be UTF-8 **without BOM**.
3. **Security, Privacy & Host Boundaries**
   - Public repository commits must contain zero personal home paths, local usernames, secrets, or internal scratch notes.
   - Sidecar routes bind strictly to `127.0.0.1`, verify `X-Sidecar-Token` via `crypto.timingSafeEqual`, enforce `64 KiB` body caps (`413`), strip `?token=` from browser URLs via `history.replaceState`, verify `event.source === window.parent` on `postMessage`, and never delete active `queued`/`running` job directories (`409`).
   - Installer operations never mutate repository source files, never drop unrelated MCP servers, and throw loudly if a target config JSON is malformed.
4. **Modularity, Layering & Cost**
   - Respect the unidirectional DAG enforced by [`eslint.config.mjs`](eslint.config.mjs) (`L0 -> L1 -> L2 -> L3 -> L4`) and `<= 600` line module caps across `src/**/*.ts` and `web/**/*.js`.
   - Zero hidden/collapsed UI polling (`visibilitychange` + `IntersectionObserver`).
   - Never emit non-JSON bytes on `stdout` from `src/index.ts`.

## 3. Convergence & Finding Tiers

- **Blocker**: Correctness bug, silent failure, mode-guard bypass, security/auth boundary breach, BOM or privacy leak, or broken test/lint gate.
- **Should Fix**: Missing unit regression test for changed behavior, layer violation, or doc/contract drift.
- **Note**: Non-blocking polish or future improvement outside the change scope.

Verify after final edits with:
`pnpm typecheck; pnpm lint; pnpm build; pnpm test`
