# Gemini-MCP (`gemini-web`)

让 **Antigravity** 专注最擅长的本地上下文搜集、文件编辑与测试执行，将最消耗思考配额的**方案规划、架构设计、代码审查与 Nano Banana 网页生图**，通过**方案 A 双轨智能分流架构**交给 **Gemini 网页端**（`https://gemini.google.com/app`）：
- **Antigravity 主轨（内置浏览器隔离标签页 · 免上传直交）**：实测确认 Antigravity 内置浏览器对受保护认证域 `https://gemini.google.com` 禁止浏览器子代理调用 `setInputFiles` 上传附件，因此 `gemini_prepare_context` 默认启用 **`inline_text=true`**（自动将带目录树、`sha256` 清单与行号的文本上下文内联进 `final_prompt`），让独立 `browser` 子代理在隔离标签页中仅靠 `.fill()` 与模拟点击即可完成文本规划/Review/纯文生图（完全不干扰项目自身的浏览器页面）。
- **CDP 原生附件轨（Chrome `9222` 持久化窗口）**：当包含图片/参考图/PDF 或文本包超出 `max_inline_context_bytes`（默认 `120000` 字节）时，`gemini_prepare_context` 自动返回 `recommended_track="cdp"`，一键切换至 Playwright CDP 持久化 Chrome 完成**原生附件上传**、后台队列与 Nano Banana 全图自动下载（同时兼容 Claude Code / Codex / Cursor 等客户端）。

> 本项目对你的工程目录保持**只读**，不侵入 Antigravity 本体代码，也不窃取/解密浏览器 Cookie、篡改客户端程序或绕过登录与人机验证。

---

## 为什么做这个工具？

1. **Antigravity 在本地定位核心文件**：梳理目录结构、需求和核心文件路径。
2. **核心文件送 Gemini 出计划（默认 `task` 模式 + `Neon` + 思考等级 `高`）**：`plan` / `architecture` / `review` / `light_edit` 默认启用 `mode="task"`、模型 `Neon` 与思考等级 `high`（`高`），仅日常轻问答 `qa` 硬锁定 `mode="chat"`，避免日常闲聊误进自主任务。
3. **本地落地并上传改动后代码复审**：取回结构化 Markdown 计划后在本地修改代码与运行测试，再复用 `continue_last=true` / `conversation_url` 并开启 `include_changed_files=true` + `include_git_diff=true`，一键将工作区修改后的源码与脱敏 Diff 发回原 Task 线程由 Gemini Review。

## 架构流程

```mermaid
flowchart LR
    AG["Antigravity (核心文件整理 & 本地改码测试)"] -->|"MCP stdio (7 个工具)"| Server["Gemini-MCP Server"]
    Server --> Guard["模式/模型默认路由 (plan/arch/review 默认 task + Neon + 高; qa/image 锁 chat)"]
    Server --> Bundler["核心文件 & Git 改动自动采集 (敏感过滤 + sha256 去重 + bundle)"]
    Bundler -->|"gemini_prepare_context"| Route{"inline_text<=120KiB 且无媒体?"}
    Route -->|"是: recommended_track=built_in_browser"| BuiltIn["Antigravity 内置浏览器隔离 Tab (免上传 .fill + 审查)"]
    Route -->|"否: recommended_track=cdp"| Queue["CDP 原生上传轨：单 Worker 串行队列"]
    Bundler --> Envelope["结构化封套 (plan / review + diff; image 直出原提示词)"]
    Guard --> Queue
    Envelope --> Queue
    Queue -->|"%USERPROFILE%\.gemini-mcp\runs\<job_id>\"| Store[("prompt.md, manifest.json, response.md, images/, meta.json")]
    Queue --> CDP["Playwright CDP (无剪贴板 / 无焦点抢占)"]
    CDP -->|"http://127.0.0.1:9222 (可切 chrome channel)"| Chrome["可见 Chrome (gemini.google.com/app)"]
```

## 核心特性

- **方案 A 双轨智能分流（Antigravity 内置浏览器内联免上传 + Chrome `9222` 原生附件上传）**：针对 Antigravity 内置浏览器宿主对 `https://gemini.google.com` 限制 `setInputFiles` 的安全边界，`gemini_prepare_context` 默认启用 **`inline_text=true`**（自动将带目录树与 `sha256` 清单的源码/Diff 内联嵌入 `final_prompt`，最高 `120000` 字节），返回 `recommended_track="built_in_browser"`，由独立 `browser` 子代理在隔离标签页零上传完成交互；若含图片/参考图/PDF 或超大文本，则自动标记 `recommended_track="cdp"` 交由持久化 Chrome `9222`（独立目录 `%LOCALAPPDATA%\Gemini-MCP\chrome-profile`，支持 `GEMINI_CDP_URL="chrome"`）完成原生附件上传。
- **按意图分流、默认 `Neon` + 思考 `高`，以及 Nano Banana 网页生图**：`plan`、`architecture`、`review`、`light_edit` 默认启用 `mode="task"` + **`Neon`** + 思考 **`high`（`高`）**（新建 Task 会话前自动先在对话菜单确认 `Neon` + `高` 再切回 `任务` 并二次校验；`task_reason` 可选透传）。`qa` 严格锁定 `mode="chat"`；新增 **`intent="image"`（Nano Banana 网页生图）**，同样锁定 `chat`、跳过规划封套、在页面触发 `+` → `制作图片` 并优先通过 `更多选项` → `下载` 保存全尺寸原图（支持 `image_output_dir` 与元素截图兜底）。
- **核心文件规划 → 改动文件一键 Review 闭环**：除手动传 `files` / `directories` 外，支持 `include_changed_files=true` 与 `include_git_diff=true`（及可选 `git_base`），通过 Git 自动发现工作区内修改/暂存/未追踪的非敏感代码并自动脱敏过滤（跳过 `.env*`/`*.key`、`node_modules`/`dist` 与二进制文件）；支持超 10 个文件自动打包，也可设 `inline_text=false` + `stage_uploads_dir` 导出单段文件名暂存清单。
- **异步队列、多宿主安装与 Antigravity Sidecar 看板**：单 Worker FIFO 串行执行，默认等待 `60s`（超时返回 `pending` 与 `<=8 KiB` 进度快照），支持 `continue_job_id` / `continue_last` 续写线程、`node dist/src/doctor.js --check` 零额度体检、`node dist/src/install.js --host agy|claude|codex|all` 一键多宿主打包与 Antigravity Sidecar 实时任务看板。

---

## 快速开始

### 1. 克隆并构建

要求 **Node.js >= 20**、**pnpm** 与本机已安装的 **Google Chrome**（使用 `playwright-core`，无需下载内置 Chromium）。

```powershell
git clone https://github.com/hoshinohatsuka/Gemini-MCP.git
cd Gemini-MCP
pnpm install
pnpm build
```

### 2. 启动持久化 Chrome 窗口并登录一次

双击运行 `scripts\launch-chrome.cmd`，或在终端执行：

```powershell
.\scripts\launch-chrome.cmd
```

在弹出的 Chrome 窗口里登录一次你的 Google 账号并确认能打开 `https://gemini.google.com/app` 即可。以后直接调 Antigravity 里的 `gemini_open` 即可自动唤醒，不再需要重新登录，也不会每次弹出授权确认框。

> **端口冲突提示**：如果你之前在日常 Chrome 的 `chrome://inspect/#remote-debugging` 勾选过 *“Allow remote debugging for this browser instance”*，该实例会占用 `127.0.0.1:9222`。请先在日常 Chrome 取消勾选以释放 `9222` 端口，或者将 `GEMINI_CDP_URL` 改用其他端口（如 `http://127.0.0.1:9223` 并传 `-Port 9223`）。

> **备选模式（直连日常已登录浏览器）**：如果不想多开一个独立持久化浏览器，也可以把 `GEMINI_CDP_URL` 设为 `"chrome"`（或 `"msedge"`），并在日常浏览器打开 `chrome://inspect/#remote-debugging` 勾选允许远程调试，再用 `scripts\launch-chrome.cmd -Daily` 弹出新窗口。

### 3. 注册到 Antigravity

编辑 Antigravity 全局 MCP 配置 `~/.gemini/config/mcp_config.json`（Windows 下为 `%USERPROFILE%\.gemini\config\mcp_config.json`，请使用无 BOM 的 UTF-8 保存），在 `mcpServers` 中加入：

```json
{
  "mcpServers": {
    "gemini-web": {
      "command": "node",
      "args": ["C:\\path\\to\\Gemini-MCP\\dist\\src\\index.js"],
      "env": {
        "GEMINI_CDP_URL": "http://127.0.0.1:9222",
        "GEMINI_MCP_HOME": "C:\\Users\\<YourName>\\.gemini-mcp"
      }
    }
  }
}
```

保存后重启或重载 Antigravity（在面板 **Additional Options (...) > MCP Servers** 可查看已加载的工具），建议先调用一次 `gemini_status` 与 `gemini_inspect_ui` 确认连接与页面选择器状态。

### 4. 一键安装多宿主插件、Skill 与 Sidecar 看板

无需手工复制 Skill，直接运行内置安装器即可打包写入 Antigravity / Claude Code / Codex 插件与实时 Sidecar 看板（详参 [docs/INSTALL_FOR_AGENTS.md](docs/INSTALL_FOR_AGENTS.md)）：

```powershell
node dist/src/install.js --host agy
# 或同时安全合并 mcp_config.json（自动保留其他既有 MCP 服务）
node dist/src/install.js --host agy --update-mcp
```

如需单独复制独立 Skill，也可将 [docs/gemini-web-planner/SKILL.md](docs/gemini-web-planner/SKILL.md) 复制到 `%USERPROFILE%\.gemini\config\skills\gemini-web-planner\SKILL.md`。

---

## 日常使用示例

在 Antigravity 对话中按四步闭环直接协同：

1. **上传核心文件给 Gemini 出计划（默认 `task` 模式 + `Neon` + 思考等级 `高`）**：
   > “先把核心文件 `files=["package.json", "src/core.ts"]` 通过 `gemini_send`（`intent="plan"`，自动进 `task` 模式 + `Neon` + `高`）传给 Gemini 网页端输出实施方案。”
2. **本地按计划改代码并跑测试**：
   > “根据 Gemini 返回的方案在本地修改源码并运行单元测试确认通过。”
3. **自动上传改好后的项目文件与 Diff 给 Gemini Review（复用同一 Task 线程）**：
   > “调用 `gemini_send`（`intent="review"`、`continue_last=true`、`base_dir="H:\\My-Project"`、`include_changed_files=true`、`include_git_diff=true`）把本次改动的文件和 Diff 发回给 Gemini Review。”
4. **日常轻问答锁定普通对话模式（`qa` → `chat`）**：
   > “简单问题通过 `gemini_send`（`intent="qa"`）发送，会自动锁定在 `chat` 模式、保留 `Neon` + 思考等级 `高`。”
5. **在 Antigravity 内置浏览器新开隔离标签页协同（默认 `inline_text=true` 免上传）**：
   > “调用 `gemini_prepare_context` 把核心文件或 Git 改动安全内联到 `final_prompt`，确认 `recommended_track="built_in_browser"` 后让独立 `browser` 子代理在隔离标签页用 `.fill()` 直接提交交互；若返回 `recommended_track="cdp"`（含媒体或超大上下文）则自动改走 `gemini_send`。”
6. **调用 Nano Banana 网页端生成并保存图片（`intent="image"`）**：
   > “通过 `gemini_send`（`intent="image"`、`prompt="画一个极简扁平风格的蓝白纸飞机图标"`、`image_output_dir="H:\\My-Project\\assets"`）或在内置浏览器中选 `对话` → `+` → `制作图片` 生成并下载原图（带参考图垫图走 Chrome `9222` `gemini_send`）。”

---

## 暴露的 MCP 工具（共 7 个）

| 工具 | 作用 | 常用参数 |
| :--- | :--- | :--- |
| `gemini_status` | 检查 CDP 连通性、Gemini 登录态、当前/默认模式、模型与思考等级、队列与配置来源 | `recent_limit` |
| `gemini_open` | 连接或自动拉起持久化可见 Chrome 窗口 | `start_if_needed`, `wait_seconds`, `browser` |
| `gemini_prepare_context` | **内置浏览器主轨上下文准备（默认 `inline_text=true` 免上传）**：敏感过滤、Git 改动采集、默认把打包文本内联进 `final_prompt`；若含媒体/超上限则标记 `recommended_track="cdp"` | `prompt`, `intent`, `mode`, `files`, `directories`, `include_changed_files`, `include_git_diff`, `git_base`, `base_dir`, `inline_text`, `max_inline_context_bytes`, `stage_uploads_dir` |
| `gemini_send` | **CDP 原生附件/生图轨**：发送结构化需求、原生附件/核心与改动文件、`diff` 或 Nano Banana 生图提示词 | `prompt`, `intent`, `mode`, `task_reason`, `model`, `thinking_level`, `files`, `directories`, `include_changed_files`, `include_git_diff`, `git_base`, `base_dir`, `image_output_dir`, `continue_last`, `conversation_url`, `wait_seconds` |
| `gemini_result` | 查询或继续等待异步任务结果（省略 `job_id` 查最新任务，支持 `observe_only` 进度快照） | `job_id`, `wait_seconds`, `observe_only` |
| `gemini_cancel` | 取消排队任务，或点击页面停止按钮并保留已生成的局部文本 | `job_id` |
| `gemini_inspect_ui` | 只读导出当前页面的按钮标签、激活芯片、选择器命中数与截图 | 无 |

### `gemini_send` / `gemini_prepare_context` 关键参数说明

- `intent`：`"plan" | "architecture" | "review" | "qa" | "light_edit" | "image"`（默认 `"light_edit"`；`plan`/`architecture`/`review`/`light_edit` 默认 `task`，`qa` 与 `image` 严格硬锁定 `chat`）。
- `mode`：`"chat" | "task"`（非 `qa`/`image` 默认 `"task"`，可传 `"chat"` 覆盖；`qa` 与 `image` 硬锁定 `"chat"`）。
- `model` / `thinking_level`：非 `image` 意图默认自动选用 **`"Neon"`** 与 **`"high"`（`"高"`）**；`image` 意图默认不强制覆盖，保持页面 Nano Banana（`制作图片`）工作态；传 `model="default"` / `thinking_level="default"` 可跳过切换，亦支持 `"low"`(`"低"`)、`"medium"`(`"中"`)。
- `files` / `directories` / `base_dir`：批量传核心文件/目录与工作区根目录，MCP 自动读盘处理。
- `include_changed_files` / `include_git_diff` / `git_base`：自动通过 Git 发现工作区修改/暂存/未追踪的非敏感代码并提取脱敏 `git diff`，一键上传给 Gemini Review。
- `inline_text` / `max_inline_context_bytes`（仅 `gemini_prepare_context`）：默认 `inline_text=true`、`max_inline_context_bytes=120000`（约 120 KiB），把打包后的文本代码直接嵌入 `final_prompt` 规避内置浏览器对 `gemini.google.com` 的 `setInputFiles` 宿主限制；超出上限或含媒体文件时自动设 `recommended_track="cdp"`、`requires_cdp_upload=true`。
- `stage_uploads_dir`（仅 `gemini_prepare_context`）：仅当关闭内联（`inline_text=false`）或存在无法内联的媒体文件时将其复制为单段文件名；请注意 Antigravity 内置浏览器对受保护认证域禁止 `setInputFiles`，此时建议走 CDP `gemini_send`。
- `image_output_dir`（仅 `gemini_send` 且 `intent="image"` 时）：可选生成图保存目录（不传时保存在 `.gemini-mcp/runs/<job_id>/images/`），结果通过 `saved_images` 返回。
- `upload_strategy`：`"auto" | "attach" | "bundle"`（默认 `"auto"`）。
- `conversation_url` / `continue_job_id` / `continue_last` / `reuse_current`（仅 `gemini_send`）：默认每次新开会话；传入 `continue_last=true` 或 `conversation_url` 即可在同一线程继续规划或 Review。
- `wait_seconds`（仅 `gemini_send`）：同步等待上限（默认 `60`，传 `0` 立即返回 `queued`/`pending`）。

---

## 配置与选择器校准

所有限额、默认模型/思考等级（`defaultModel`、`defaultThinkingLevel`）、上传后缀白名单与中英双语 DOM 选择器集中在 [config/default.json](config/default.json)，按内置 → `%USERPROFILE%\.gemini-mcp\config.json` → `GEMINI_CONFIG_PATH` → 环境变量四层合并：

1. 调用 `gemini_inspect_ui`，查看 `%USERPROFILE%\.gemini-mcp\probe\<timestamp>\ui-dump.json` 与 `screenshot.png`。
2. 调整 `config/default.json` 中对应的 `selectors` 字段（或通过 `GEMINI_CONFIG_PATH` 指向自定义 JSON 覆盖配置），无需修改源码。

常用环境变量：

- `GEMINI_CDP_URL`：CDP 地址或通道名（默认 `http://127.0.0.1:9222`；可选 `"chrome"` / `"msedge"`）
- `GEMINI_MCP_HOME`：运行产物、断点文件与日志目录（默认 `%USERPROFILE%\.gemini-mcp`）
- `GEMINI_CHROME_PROFILE`：持久化 Chrome 配置目录（默认 `%LOCALAPPDATA%\Gemini-MCP\chrome-profile`）
- `GEMINI_DEFAULT_MODEL`：默认选用的模型标签（默认 `"Neon"`，设为 `"default"` 可跳过自动切换）
- `GEMINI_DEFAULT_THINKING_LEVEL`：默认思考等级（默认 `"high"` / `"高"`，可选 `"low"` / `"medium"` / `"high"` / `"default"`）
- `GEMINI_CONFIG_PATH`：可选自定义覆盖配置 JSON 路径
- `GEMINI_ALLOWED_ROOTS`：可选允许访问的工作区根目录白名单（使用系统路径分隔符分隔）
- `GEMINI_ALLOW_TASK_MODE`：设为 `"false"` 可全局禁用 `mode="task"`

---

## 常见错误码

| 错误码 | 含义与处理方式 |
| :--- | :--- |
| `CDP_UNREACHABLE` | Chrome 调试端口未就绪或端口被占用；调用 `gemini_open`、运行 `scripts\launch-chrome.cmd`，或按提示释放端口冲突 |
| `LOGIN_REQUIRED` | 尚未登录 Google 账号；请在可见 Chrome 窗口手动完成登录 |
| `HUMAN_VERIFICATION_REQUIRED` | 触发人机验证 / CAPTCHA；请直接在可见 Chrome 窗口手动完成，工具不会绕过 |
| `MODE_GUARD_BLOCKED` / `TASK_MODE_DISABLED` | 试图对 `qa` 传 `mode="task"`，或全局禁用了 `task` 模式（`allowTaskMode=false`） |
| `MODE_VERIFICATION_FAILED` | 发送前页面模式芯片核验不通过（安全中止不发送，如既有线程不可跨模式切换）；用 `gemini_inspect_ui` 校准选择器 |
| `MODEL_SWITCH_FAILED` | 未能找到指定模型（如 `Neon`）或显式指定的思考等级子菜单 |
| `SENSITIVE_FILE_BLOCKED` | `files` 显式包含了 `.env` / `*.key` / `*.pem` 等敏感文件（Git 自动发现与目录扫描会自动跳过） |
| `FILES_TOO_LARGE` | 超出单文件或总字节上限；请精简文件列表或显式传 `truncate_large_files=true` |
| `COMPOSER_BUSY` | 输入框内已有未发送草稿；清空后重试或传 `force=true` |
| `RATE_LIMITED_LOCAL` / `RATE_LIMITED_REMOTE` | 触发本地节流保护或 Gemini 网页端频控提示 |

---

## 开发与测试

```powershell
pnpm check
node dist/src/doctor.js --check --json
```

## 安全与免责声明

- **工作区只读**：本 MCP 仅读取用户指定文件并向网页端提交只读上下文，不修改用户工程目录内任何文件。
- **不绕过认证与风控**：严格基于官方 CDP 协议操作用户自己启动的可见浏览器；遇到登录、人机验证或风控提示时立即停止并交还用户处理。
- **使用边界**：本项目仅供个人单账号交互式开发辅助使用，功能表现依赖 Gemini 网页端当前 DOM 结构，请自觉遵守相关服务条款。
