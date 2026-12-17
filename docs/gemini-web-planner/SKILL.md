---
name: gemini-web-planner
description: |
  Use this workflow when offloading heavy planning, architecture design, code/plan review, or Nano Banana image generation from Antigravity to Gemini Web via Antigravity's built-in browser (primary) or the local gemini-web MCP CDP track.
---

# Antigravity + Gemini Web 双轨协同工作流

核心分工：**Antigravity** 擅长本地上下文整理、脱敏筛选、改代码与跑测试验证；**Gemini Web** 承接高额度消耗的核心文件规划、架构设计、改后代码 Review 与 Nano Banana 网页生图。

## 轨道选择（方案 A 双轨智能分流）

- **首选主轨（Antigravity 内置浏览器 —— 免上传文本内联 / 纯文生图）**：
  - 实测确认 Antigravity 内置浏览器宿主会将 `https://gemini.google.com` 归类为**受保护认证域**，硬拦截浏览器子代理的 `setInputFiles` 文件上传 API（`NAVIGATION_NEEDS_PERMISSION`）。
  - 因此 `gemini_prepare_context` 默认启用 **`inline_text: true`**（上限 `max_inline_context_bytes: 120000`，约 120 KiB）：自动把多文件目录树、`sha256` 清单、带行号源代码块与脱敏 Diff 直接内联嵌入 `final_prompt`，返回 **`recommended_track: "built_in_browser"`** 与 `requires_cdp_upload: false`，让独立 `browser` 子代理在新开隔离标签页中仅用 `.fill(final_prompt)` + 模拟点击即可零上传完成交互，与主项目正在使用的内置浏览器完全互不干扰。
  - 纯文生图（`intent="image"` 且不带参考图）也直接在内置浏览器隔离标签页运行。
- **自动切轨（Chrome `9222` CDP 轨 —— 原生文件/媒体/超大图包上传）**：
  - 当包含图片/PDF/Nano Banana 参考图、非文本二进制文件或合并文本超出 `max_inline_context_bytes` 时，`gemini_prepare_context` 会自动返回 **`recommended_track: "cdp"`** 与 **`requires_cdp_upload: true`** 并给出明确 `warnings` 提示；此时（以及其他无内置浏览器的宿主如 Claude Code / Codex / Cursor、或需要后台排队批处理时）直接改用 Chrome `9222` CDP 工具 **`gemini_open` + `gemini_send` + `gemini_result` + `gemini_cancel`** 完成原生附件上传。

---

## 主轨：Antigravity 内置浏览器协同四步闭环

### 1. 本地定位核心文件并调用 `gemini_prepare_context`（默认 `inline_text: true` 免上传）
- 先明确目标 `intent`（`"plan"` / `"architecture"` / `"review"` / `"light_edit"` / `"qa"` / `"image"`）与核心文件/Git 改动范围，**避免手动复制大段未经脱敏过滤的代码或泄露密钥**。
- 调用 MCP 工具 `gemini_prepare_context`（复用与 `gemini_send` 相同的敏感文件拦截、Git 改动采集、Diff 提取与 Markdown 打包逻辑）：
  - 默认 `inline_text: true` 时无需传上传目录，文本上下文会直接内联进 `final_prompt`，并返回 `recommended_track: "built_in_browser"`、`inlined_text: true`、`inlined_text_bytes`、`requires_cdp_upload: false` 与 `built_in_browser_guide`。
  - 若返回值提示 **`recommended_track: "cdp"`**（说明含无法内联的媒体/参考图/PDF，或文本包超出 `max_inline_context_bytes`），请**不要**强行在内置浏览器调 `setInputFiles`，直接改调 `gemini_send(...)` 走 Chrome `9222` CDP 轨上传。

### 2. 委派独立 `browser` 子代理（隔离标签页 + `.fill()` 零上传提交 + DOM 审查）
- 使用 `invoke_subagent(TypeName="browser", Role="Gemini Web Assistant", Model="flash", ...)` 创建独立身份的浏览器子代理；每次委派都自带隔离的 `agent-tab-*` 标签页，不干扰主项目正在访问的本地预览页或文档页。
- **内置浏览器实测关键操作准则**：
  - 打开 `https://gemini.google.com/app`；若未登录（页面出现右上角 `登录` / `Sign in`）或出现人机验证，**立即暂停并请主人在可见浏览器标签页手动完成后再 `send_message` 恢复**（严禁绕过登录或验证码）。
  - **模式与模型设置顺序（Task 先切 Chat 设 `Neon` + `高`，再进 `任务`）**：
    - `plan` / `architecture` / `review` / `light_edit` 默认走 **`任务`（`task`）** 模式；新建 `task` 会话时若当前无模型选择器，先确保在 `对话` 模式下把模型选为 **`Neon`**、思考程度选为 **`高`**，再点工具栏 `任务`（`task`）进入任务模式并核对。
    - `qa` 与 `image` 严格保持在 **`对话`（`chat`）** 模式。
  - **提示词输入与上传边界**：
    - 若窄屏视口下直接点击输入框 `textbox "为 Gemini 输入提示"` 偶发 `no_own_hit_point` 报错，直接用 **`.fill(final_prompt)`** 填入内联后的完整提示词；
    - **严禁在内置浏览器子代理里对 `https://gemini.google.com` 调用 `setInputFiles`**（宿主安全策略会报 `NAVIGATION_NEEDS_PERMISSION` 拦截）；凡需传文件/图片参考图/PDF 附件的任务一律交由 Chrome `9222` CDP `gemini_send`。
  - **Nano Banana 网页生图与下载链路**：
    - 确保处于 **`对话`** 模式 → 点击 `+`（`上传和工具`）→ 点击 **`制作图片`** → 确认输入框上方出现 **`图片`** 激活标签（`close 图片`）→ 用 `.fill()` 填入纯文生图提示词并发送（需要传参考图垫图时走 Chrome `9222` CDP `gemini_send(intent="image", files=[...])`）；
    - 等待 `<generated-image>` → `<single-image>` → `img.image.loaded` 渲染完成；
    - 优先点击生成图卡片上的 `更多选项`（`aria-label="更多选项"`）→ `下载` 获取原图（注意：内置浏览器首次下载会弹出 `DOWNLOAD_NEEDS_PERMISSION` 权限确认，需请主人批准；无原图下载入口时再对图片元素截图兜底）。

### 3. Antigravity 本地改码与验证
- 读取 `browser` 子代理返回的详细方案，在本地修改源码并运行构建、Lint 与单元测试验证。

### 4. 改后代码一键送 Gemini Review
- 改完后再次调用 `gemini_prepare_context(intent="review", base_dir=..., include_changed_files=true, include_git_diff=true)`：若返回 `recommended_track: "built_in_browser"`，通过 `send_message` 唤醒同一个 Gemini `browser` 子代理在原会话线程用 `.fill(final_prompt)` 提交改动代码与 Diff；若超出 `max_inline_context_bytes` 导致 `recommended_track: "cdp"`，则切回 `gemini_send(intent="review", continue_last=true, include_changed_files=true, include_git_diff=true)` 走 9222 上传打包后的 `context-bundle.md`。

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

