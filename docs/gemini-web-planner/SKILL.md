---
name: gemini-web-planner
description: |
  Use this workflow when offloading heavy planning, architecture design, code/plan review, or Nano Banana image generation from Antigravity to Gemini Web via Antigravity's built-in browser (primary) or the local gemini-web MCP CDP track.
---

# Antigravity + Gemini Web 双轨协同工作流

核心分工：**Antigravity** 擅长本地上下文整理、脱敏筛选、改代码与跑测试验证；**Gemini Web** 承接高额度消耗的核心文件规划、架构设计、改后代码 Review 与 Nano Banana 网页生图。

## 轨道选择（方案 A 双轨制）

- **首选主轨（Antigravity 内置浏览器原生操作）**：当在 Antigravity 中协作（或项目本身也在使用浏览器需要互不干扰时），优先调用 `gemini_prepare_context` 准备结构化提示词与单段文件名上传素材，再委派 **独立 Role 的 `browser` 子代理** 新开隔离标签页访问 `https://gemini.google.com/app`，通过**模拟点击与 DOM 审查**直接完成对话/任务交互与下载（自带隔离 tab，与项目页面并行不冲突）。
- **兼容备选轨（本地 Chrome CDP `9222`）**：在其他无内置浏览器的宿主（Claude Code / Codex / Cursor）或需要后台异步排队批处理时，继续使用 `gemini_open` + `gemini_send` + `gemini_result` + `gemini_cancel`。

---

## 主轨：Antigravity 内置浏览器协同四步闭环

### 1. 本地定位核心文件并调用 `gemini_prepare_context` 暂存上下文
- 先明确目标 `intent`（`"plan"` / `"architecture"` / `"review"` / `"light_edit"` / `"qa"` / `"image"`）与核心文件/Git 改动范围，**避免直接手动大段粘贴源码或泄露密钥**。
- 调用 MCP 工具 `gemini_prepare_context`（复用与 `gemini_send` 相同的敏感情报过滤、Git 改动采集、Diff 提取与 Markdown 上下文包打包逻辑）：
  - 传入 `stage_uploads_dir: "<Artifact Directory>/browser_sandbox/uploads"`（正斜杠路径）；
  - 返回结果包含脱敏/打包后的**完整结构化提示词**、已转为**无路径冲突单段文件名**的 `staged_uploads` 清单（自动写入上述 `uploads/` 目录）以及可执行的 `built_in_browser_guide`。

### 2. 委派独立 `browser` 子代理（隔离标签页 + 模拟点击 + DOM 审查）
- 使用 `invoke_subagent(TypeName="browser", Role="Gemini Web Assistant", Model="flash", ...)` 创建独立身份的浏览器子代理；每次委派都自带隔离的 `agent-tab-*` 标签页，不干扰主项目正在访问的本地预览页或文档页。
- **内置浏览器实测关键操作准则**：
  - 打开 `https://gemini.google.com/app`；若未登录（页面出现右上角 `登录` / `Sign in`）或出现人机验证，**立即暂停并请主人在可见浏览器标签页手动完成后再 `send_message` 恢复**（严禁绕过登录或验证码）。
  - **模式与模型设置顺序（Task 先切 Chat 设 `Neon` + `高`，再进 `任务`）**：
    - `plan` / `architecture` / `review` / `light_edit` 默认走 **`任务`（`task`）** 模式；新建 `task` 会话时若当前无模型选择器，先确保在 `对话` 模式下把模型选为 **`Neon`**、思考程度选为 **`高`**，再点工具栏 `任务`（`task`）进入任务模式并核对。
    - `qa` 与 `image` 严格保持在 **`对话`（`chat`）** 模式。
  - **输入与上传技巧**：
    - 若窄屏视口下直接点击输入框 `textbox "为 Gemini 输入提示"` 偶发 `no_own_hit_point` 报错，优先改用 `.fill(prompt)` 写入提示词；
    - 上传 `staged_uploads` 中的文件时，仅传单段文件名（例如 `bundle.md` 或 `screen.png`），配合 `+`（`上传和工具`）→ `上传文件` 触发 `fileChooser.setFiles`。
  - **Nano Banana 网页生图与下载链路**：
    - 确保处于 **`对话`** 模式 → 点击 `+`（`上传和工具`）→ 点击 **`制作图片`** → 确认输入框上方出现 **`图片`** 激活标签（`close 图片`）→ 若有参考图则上传，再用 `.fill()` 填入生图提示词并发送；
    - 等待 `<generated-image>` → `<single-image>` → `img.image.loaded` 渲染完成；
    - 优先点击生成图卡片上的 `更多选项`（`aria-label="更多选项"`）→ `下载` 获取原图（注意：内置浏览器首次下载会弹出 `DOWNLOAD_NEEDS_PERMISSION` 权限确认，需请主人批准；无原图下载入口时再对图片元素截图兜底）。

### 3. Antigravity 本地改码与验证
- 读取 `browser` 子代理返回的详细方案，在本地修改源码并运行构建、Lint 与单元测试验证。

### 4. 改后代码一键送 Gemini Review
- 改完后再次调用 `gemini_prepare_context(intent="review", base_dir=..., include_changed_files=true, include_git_diff=true, stage_uploads_dir="<Artifact Directory>/browser_sandbox/uploads")`，继续通过 `send_message` 唤醒同一个 Gemini `browser` 子代理在原会话线程中上传改动文件与 Diff 进行 Review。

---

## 备选轨：本地 Chrome CDP（`9222`）工作流

### 1. 默认模式、模型与 Nano Banana 生图路由
- `intent: "plan"` / `"architecture"` / `"review"` / `"light_edit"`（默认）自动启用 **`mode: "task"`** + **`Neon`** + 思考 **`high`（`高`）**；`task_reason` 为可选字段。
- `intent: "qa"` 严格硬锁定 **`mode: "chat"`**（加 `task` 会报错 `MODE_GUARD_BLOCKED`）。
- `intent: "image"`（**Nano Banana 网页生图**）：
  - 严格锁定 **`mode: "chat"`**，自动跳过结构化规划封套，并按页面默认 Nano Banana 模型流程点击 `+` → `制作图片` 发送提示词；
  - 支持可选参数 `image_output_dir` 指定保存目录（不传则保存在该次运行的 `.gemini-mcp/runs/<job_id>/images/` 下），结果返回 `saved_images`（含本地路径、字节数与 `download` / `screenshot` 来源）。

### 2. 异步轮询与人工边界
- 返回 `status: "pending"` / `"queued"` 时**不要重复发送**，改用 `gemini_result(job_id, wait_seconds=60)` 获取结果。
- 返回 `CDP_UNREACHABLE` → 调用 `gemini_open()`；返回 `LOGIN_REQUIRED` / `HUMAN_VERIFICATION_REQUIRED` → **立即停下请用户在可见 Chrome 窗口手动完成操作后再试**。

