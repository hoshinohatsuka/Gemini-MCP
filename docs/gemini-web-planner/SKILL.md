---
name: gemini-web-planner
description: |
  Use this workflow when offloading heavy planning, architecture design, or code/plan review from Antigravity to Gemini Web via the gemini-web MCP server, then executing the returned plan locally in Antigravity.
---

# Antigravity + Gemini Web 协同工作流

核心分工：**Antigravity** 擅长本地上下文搜集、文件改写与验证执行；**Gemini Web** 承接高额度消耗的方案规划、架构设计与审查校对。

## 三步工作流

### 1. 在 Antigravity 本地整理上下文
- 先明确任务目标、约束条件、涉及模块和具体文件路径（避免大段手贴代码进对话正文中）。
- 如需审查改动，先用命令获取精简的 `git diff`。

### 2. 通过 `gemini_send` 批量发送给 Gemini Web
- **默认模式规则（按意图分流）**：
  - `intent: "light_edit"`（默认）、`"architecture"`、`"review"` 默认启用 **`mode: "task"`**（需要纯对话时可传 `mode: "chat"` 覆盖；若在已有的 `chat` 线程续聊需传 `mode: "chat"` 或新开会话）。
  - `intent: "plan"` 与 `"qa"` 严格硬锁定 **`mode: "chat"`**，禁止传入 `mode: "task"`（会触发 `MODE_GUARD_BLOCKED`）。
  - `task_reason` 为可选字段（不传也能直接发送，传入后会自动透传进提示词并记录在 `meta.json` 与 `JobResult` 中）。
- 直接传 `files` / `directories` 与 `base_dir`：
  - `upload_strategy` 默认 `"auto"`（10 个以内常见源码及图片/PDF 原生上传；超限或遇到非原生后缀时自动生成带目录树与 `sha256` 清单的 Markdown 上下文包上传）。
- 若返回 `status: "pending"` 或 `"queued"`：
  - **不要重复发送**，改用 `gemini_result(job_id, wait_seconds=60)` 继续取结果。
- 异常自愈边界：
  - 返回 `CDP_UNREACHABLE` → 调用 `gemini_open()` 启动或连接持久化 Chrome，或请用户运行 `scripts/launch-chrome.cmd`。
  - 返回 `LOGIN_REQUIRED` 或 `HUMAN_VERIFICATION_REQUIRED` → **立即停下并告知用户**在可见 Chrome 窗口中手动完成登录/验证后再重试（严禁绕过）。

### 3. 拿回方案在 Antigravity 落地并复审
- 按 `gemini_send` 返回的 `response_markdown` 在本地编辑代码并运行测试验证。
- 若需继续追问或提交实现后的改动做终审，可带上 `continue_last=true`、`continue_job_id` 或 `conversation_url` 调用 `gemini_send(intent="review", ...)` 复用同一会话线程（注意：既有线程会沿用首轮创建的 `chat` / `task` 属性，若在 `plan` 线程复审需显式传 `mode: "chat"` 或新开线程）。
