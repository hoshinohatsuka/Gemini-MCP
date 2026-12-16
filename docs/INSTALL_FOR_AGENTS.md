# Installing Gemini Web MCP Across Agent Hosts

Gemini Web MCP exposes the same core MCP server (`dist/src/index.js`), planner skill (`gemini-web-planner`), zero-token diagnostics (`doctor`), and Antigravity Sidecar job board across **Antigravity (`agy`)**, **Claude Code (`claude`)**, and **OpenAI Codex (`codex`)**.

## Prerequisites

1. Build the project once:
   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   ```
2. Run a zero-token local health check:
   ```bash
   node dist/src/doctor.js --check
   ```
   Optional JSON output:
   ```bash
   node dist/src/doctor.js --check --json
   ```

## Automated Cross-Host Installation

Preview what will be installed without writing any files:

```bash
node dist/src/install.js --host all --dry-run
```

Install the plugin bundle for a specific host (or all hosts):

```bash
# Antigravity (skills + Sidecar board)
node dist/src/install.js --host agy --update-mcp

# Claude Code
node dist/src/install.js --host claude

# OpenAI Codex
node dist/src/install.js --host codex

# All three hosts + update Antigravity mcp_config.json safely
node dist/src/install.js --host all --update-mcp
```

### Safe `mcp_config.json` Merging

Passing `--update-mcp` reads your Antigravity `mcp_config.json` (by default `~/.gemini/antigravity/mcp_config.json`), validates it is valid JSON, merges only `mcpServers["gemini-web"]` while keeping all other configured MCP servers intact, and writes UTF-8 without BOM atomically. If `mcp_config.json` contains malformed JSON, installation aborts with an explicit error without modifying the file.

## Host Locations Installed

| Host | Bundle Destination | Contents |
| :--- | :--- | :--- |
| Antigravity (`agy`) | `~/.gemini/config/plugins/gemini-web/` | `plugin.json`, `skills/gemini-web-planner/SKILL.md`, `sidecars/gemini-web-board/sidecar.json` |
| Claude Code (`claude`) | `~/.claude/plugins/gemini-web/` | `.claude-plugin/plugin.json`, `.mcp.json`, `skills/gemini-web-planner/SKILL.md` |
| Codex (`codex`) | `~/.codex/plugins/gemini-web/` | `.codex-plugin/plugin.json`, `.mcp.json`, `skills/gemini-web-planner/SKILL.md` |

## Configuration Layers

Settings are merged in order:
1. Built-in `config/default.json`
2. Optional user overrides at `~/.gemini-mcp/config.json` (or `$GEMINI_MCP_HOME/config.json`)
3. Optional explicit file from `GEMINI_CONFIG_PATH`
4. Environment overrides (`GEMINI_CDP_URL`, `GEMINI_BASE_URL`, `GEMINI_ALLOW_TASK_MODE`, `GEMINI_DEFAULT_MODEL`, `GEMINI_DEFAULT_THINKING_LEVEL`, `GEMINI_ALLOWED_ROOTS`, `GEMINI_MCP_HOME`, `GEMINI_CHROME_PROFILE`)

Call `gemini_status` or `node dist/src/doctor.js --check --json` to inspect active `config_layers` and `config_provenance`.
