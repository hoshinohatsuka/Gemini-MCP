# Gemini-MCP (`gemini-web`)

让 **Antigravity** 专注最擅长的本地上下文搜集、文件编辑与测试执行，将最消耗思考配额的**方案规划、架构设计与代码审查**通过本地 `stdio` MCP 交给 **Gemini 网页端**（`https://gemini.google.com/app`）。

> 本项目对你的工程目录保持**只读**，不侵入 Antigravity 本体代码，也不窃取/解密浏览器 Cookie、篡改客户端程序或绕过登录与人机验证。

---

## 为什么做这个工具？

1. **Antigravity 在本地整理清楚上下文**：梳理目录结构、需求和相关文件。
2. **MCP 一键批量发送给 Gemini 网页端（默认锁定对话模式）**：实测 Gemini 网页端的“任务（Agent）”模式会自动调用多代理自行分析、规划并反复校验，面对明确目标时很容易偏离原意。`gemini-web` 将 `plan` / `architecture` / `review` 意图**硬锁定为普通对话模式（`chat`）**，只在真正需要网页端做轻量文件编辑时才允许显式传入 `intent="light_edit"` + `mode="task"`。
3. **拿回结构化方案在 Antigravity 落地**：取回 Markdown 方案后在本地实现，并可复用同一个 `conversation_url` 将 `git diff` 与修改文件发回 Gemini 做最终审查。

## 架构流程

```mermaid
flowchart LR
    AG["Antigravity (上下文整理 & 本地执行)"] -->|"MCP stdio (6 个工具)"| Server["Gemini-MCP Server"]
    Server --> Guard["模式护栏 (plan/arch/review 锁定 chat)"]
    Server --> Bundler["批量文件规划 (敏感过滤 + sha256 去重 + auto/attach/bundle)"]
    Server --> Envelope["结构化封套 (plan/review 小节 & diff)"]
    Guard --> Queue["单 Worker 串行队列 + 磁盘持久化"]
    Bundler --> Queue
    Envelope --> Queue
    Queue -->|"%USERPROFILE%\.gemini-mcp\runs\<job_id>\"| Store[("prompt.md, manifest.json, response.md, meta.json")]
    Queue --> CDP["Playwright CDP (无剪贴板 / 无焦点抢占)"]
    CDP -->|"http://127.0.0.1:9222 (可切 chrome channel)"| Chrome["可见 Chrome (gemini.google.com/app)"]
```

## 核心特性

- **默认独立持久化 Chrome 配置（非无痕模式，只需登录一次）**：默认连接 `http://127.0.0.1:9222` 并使用独立持久目录 `%LOCALAPPDATA%\Gemini-MCP\chrome-profile`——首次登录 Google 账号后永久保留登录态，**日常重启无需重复授权或开远程调试开关**，也不抢前台焦点、不污染系统剪贴板；也支持通过 `GEMINI_CDP_URL="chrome"` 切换直连日常浏览器。
- **严密防跑偏模式护栏**：默认 `mode="chat"`；`plan` / `architecture` / `review` 硬锁定禁止 `task`（拦截返回 `MODE_GUARD_BLOCKED`）；切换 `task` 必须提供具体 `task_reason` 且受全局开关 `allowTaskMode` 控制；点击发送前会对页面激活芯片做 fail-closed 核验。
- **批量文件混合自适应上传（`auto` / `attach` / `bundle`）**：支持 `files` 与 `directories` 递归扫描、自动跳过 `node_modules`/`.git` 等噪声目录、拦截或跳过 `.env*`/`*.key`/`*.pem` 等敏感文件、`sha256` 内容去重、大小超限快速失败（`FILES_TOO_LARGE` 列出最大文件，不静默截断）；图片/PDF 始终原生上传，超 10 个文件或含非原生兼容后缀（如 `.tsx`、`.ps1`、`Dockerfile`）时自动打包成带目录树与 `sha256` 清单的 Markdown 上下文附件。
- **异步队列与跨重启续取**：单 Worker FIFO 串行执行，支持最长阻塞等待 `wait_seconds`（默认 60 秒，超时返回 `pending`），后台持续运行并用 `gemini_result(job_id)` 取回结果；遇到登录或人机验证立刻暂停并返回 `LOGIN_REQUIRED` / `HUMAN_VERIFICATION_REQUIRED` 交由用户在可见窗口手动处理。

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

### 4. 可选：安装配套协同 Skill

将仓库中的 [docs/gemini-web-planner/SKILL.md](docs/gemini-web-planner/SKILL.md) 复制到你的全局技能目录：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\skills\gemini-web-planner" | Out-Null
Copy-Item ".\docs\gemini-web-planner\SKILL.md" "$env:USERPROFILE\.gemini\config\skills\gemini-web-planner\SKILL.md"
```

---

## 日常使用示例

在 Antigravity 对话中按三步法直接发指令即可：

1. **本地梳理 + 网页端出方案（锁定 `chat` 模式）**：
   > “先帮我梳理这个项目的目录和核心模块，然后用 `gemini_send`（`intent="plan"`、`mode="chat"`）把 `src/` 目录传给 Gemini 网页端输出改造方案。”
2. **本地落地执行**：
   > “按 Gemini 返回的方案在本地修改代码，并运行单元测试验证。”
3. **同一线程提交复审（传入 `conversation_url`）**：
   > “把刚才的 `git diff` 和改动文件通过 `gemini_send`（`intent="review"`、`mode="chat"`）发回刚才的 `conversation_url` 做审查，确认没有阻断问题。”
4. **仅轻量文件任务才允许切换 `task` 模式**：
   > “这里只需要网页端协助起草一份轻量文档，用 `gemini_send`（`intent="light_edit"`、`mode="task"`、`task_reason="生成独立说明文档草稿"`）。”

---

## 暴露的 MCP 工具（共 6 个）

| 工具 | 作用 | 常用参数 |
| :--- | :--- | :--- |
| `gemini_status` | 检查 CDP 连通性、Gemini 登录态、当前模式/模型、队列状态 | 无 |
| `gemini_open` | 连接或自动拉起持久化可见 Chrome 窗口 | `start_if_needed`, `wait_seconds`, `browser` |
| `gemini_send` | 发送结构化需求与批量文件/目录，默认等待 60s | `prompt`, `intent`, `mode`, `task_reason`, `diff`, `files`, `directories`, `base_dir`, `upload_strategy`, `conversation_url`, `wait_seconds` |
| `gemini_result` | 查询或继续等待异步任务结果（支持服务端重启后读盘/URL 恢复） | `job_id`, `wait_seconds` |
| `gemini_cancel` | 取消排队任务，或点击页面停止按钮并保留已生成的局部文本 | `job_id` |
| `gemini_inspect_ui` | 只读导出当前页面的按钮标签、激活芯片、选择器命中数与截图 | 无 |

### `gemini_send` 关键参数说明

- `intent`：`"plan" | "architecture" | "review" | "qa" | "light_edit"`（默认 `"plan"`；前 3 项硬锁定为 `chat` 模式）。
- `mode`：`"chat" | "task"`（默认 `"chat"`）。
- `files` / `directories` / `base_dir`：批量传路径列表与工作区根目录，MCP 自动读盘处理，避免挤占 Antigravity 上下文。
- `upload_strategy`：`"auto" | "attach" | "bundle"`（默认 `"auto"`）。
- `diff`：配合 `intent="review"` 注入补丁内容。
- `conversation_url` / `reuse_current`：默认每次新开会话避免历史串味；传入上次返回的 `conversation_url` 即可精准回到原线程继续追问或复审。
- `wait_seconds`：同步等待上限（默认 `60`，传 `0` 立即返回 `queued`/`pending`）。

---

## 配置与选择器校准

所有限额、上传后缀白名单与中英双语 DOM 选择器集中在 [config/default.json](config/default.json)。当 Gemini 网页版改版或界面语言变化时：

1. 调用 `gemini_inspect_ui`，查看 `%USERPROFILE%\.gemini-mcp\probe\<timestamp>\ui-dump.json` 与 `screenshot.png`。
2. 调整 `config/default.json` 中对应的 `selectors` 字段（或通过 `GEMINI_CONFIG_PATH` 指向自定义 JSON 覆盖配置），无需修改源码。

常用环境变量：

- `GEMINI_CDP_URL`：CDP 地址或通道名（默认 `http://127.0.0.1:9222`；可选 `"chrome"` / `"msedge"`）
- `GEMINI_MCP_HOME`：运行产物、断点文件与日志目录（默认 `%USERPROFILE%\.gemini-mcp`）
- `GEMINI_CHROME_PROFILE`：持久化 Chrome 配置目录（默认 `%LOCALAPPDATA%\Gemini-MCP\chrome-profile`）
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
| `MODE_GUARD_BLOCKED` / `TASK_MODE_DISABLED` | 规划/架构/审查禁止使用 `task` 模式，或切 `task` 未填写有效 `task_reason` |
| `MODE_VERIFICATION_FAILED` | 发送前页面模式芯片核验不通过（安全中止不发送）；用 `gemini_inspect_ui` 校准选择器 |
| `SENSITIVE_FILE_BLOCKED` | `files` 显式包含了 `.env` / `*.key` / `*.pem` 等敏感文件 |
| `FILES_TOO_LARGE` | 超出单文件或总字节上限；请精简文件列表或显式传 `truncate_large_files=true` |
| `COMPOSER_BUSY` | 输入框内已有未发送草稿；清空后重试或传 `force=true` |
| `RATE_LIMITED_LOCAL` / `RATE_LIMITED_REMOTE` | 触发本地节流保护或 Gemini 网页端频控提示 |

---

## 开发与测试

```powershell
pnpm typecheck
pnpm build
pnpm test
```

## 安全与免责声明

- **工作区只读**：本 MCP 仅读取用户指定文件并向网页端提交只读上下文，不修改用户工程目录内任何文件。
- **不绕过认证与风控**：严格基于官方 CDP 协议操作用户自己启动的可见浏览器；遇到登录、人机验证或风控提示时立即停止并交还用户处理。
- **使用边界**：本项目仅供个人单账号交互式开发辅助使用，功能表现依赖 Gemini 网页端当前 DOM 结构，请自觉遵守相关服务条款。
