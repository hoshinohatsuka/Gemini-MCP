---
name: gemini-web-planner
description: |
  Use this workflow when offloading heavy planning, architecture design, or code/plan review from Antigravity to Gemini Web via the gemini-web MCP server, then executing the returned plan locally in Antigravity.
---

# Antigravity + Gemini Web 协同工作流

核心分工：**Antigravity** 擅长本地上下文整理、改代码与跑测试验证；**Gemini Web** 承接高额度消耗的核心文件方案规划、架构设计与改后代码 Review。

## 三步闭环工作流

### 1. 在 Antigravity 本地定位核心文件
- 先明确任务目标、约束条件、涉及模块和核心文件路径（避免大段手贴代码进对话正文）。

### 2. 送核心文件给 Gemini 出计划（默认 `task` 模式 + `Neon` + 思考等级 `高`）
- **默认模式、模型与思考等级**：
  - `intent: "plan"`、`"architecture"`、`"review"`、`"light_edit"`（未传 `intent` 时的默认值）默认启用 **`mode: "task"`**（需要纯对话时可显式传 `mode: "chat"` 覆盖）。
  - 仅 `intent: "qa"` 严格硬锁定 **`mode: "chat"`**，禁止传 `mode: "task"`（会触发 `MODE_GUARD_BLOCKED`）。
  - 默认自动选用模型 **`Neon`** 与思考等级 **`high`（`高`）**（新建 `task` 会话时驱动会自动先在对话菜单确认 `Neon` + `高` 再切入 `任务` 模式并二次核验；可通过 `model` / `thinking_level` 或 `defaultModel` / `defaultThinkingLevel` 覆盖）。
  - `task_reason` 为可选字段（不传也能直接发送；传入后会自动透传进提示词并记录在 `meta.json` 与 `JobResult` 中）。
- 传 `files` / `directories` 与 `base_dir` 提交核心文件制定计划：
  - `upload_strategy` 默认 `"auto"`（10 个以内常见源码及图片/PDF 原生上传；超限或含非原生后缀时自动生成带目录树与 `sha256` 清单的 Markdown 上下文包上传）。
- 若返回 `status: "pending"` 或 `"queued"`：
  - **不要重复发送**，改用 `gemini_result(job_id, wait_seconds=60)` 继续取结果。
- 异常自愈边界：
  - 返回 `CDP_UNREACHABLE` → 调用 `gemini_open()` 启动或连接持久化 Chrome，或请用户运行 `scripts/launch-chrome.cmd`。
  - 返回 `LOGIN_REQUIRED` 或 `HUMAN_VERIFICATION_REQUIRED` → **立即停下并告知用户**在可见 Chrome 窗口中手动完成登录/验证后再重试（严禁绕过）。

### 3. 本地改代码并把改动后的文件发回 Gemini Review（默认 `task` 模式）
- 按 `gemini_send(intent="plan", ...)` 返回的 `response_markdown` 在本地编辑代码并运行测试验证。
- 改完后，推荐带上 `continue_last=true`（或 `continue_job_id` / `conversation_url`）在原 Task 线程调用 `gemini_send(intent="review", base_dir=..., include_changed_files=true, include_git_diff=true)`：
  - `include_changed_files=true` 会自动通过 Git 发现工作区内修改/暂存/未追踪的非敏感源码并上传完整改动后代码（自动跳过 `.env*`/`*.key`、`node_modules`/`dist` 与二进制文件）；
  - `include_git_diff=true` 会自动提取脱敏后的 `git diff`（支持可选 `git_base` 如 `HEAD~1` / `main`），也可手动传入 `files` / `diff` 精细指定。
