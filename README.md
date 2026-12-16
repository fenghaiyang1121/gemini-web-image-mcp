# Gemini Web Image MCP

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue.svg)](https://www.python.org/)
[![MCP](https://img.shields.io/badge/Protocol-MCP-purple.svg)](https://modelcontextprotocol.io/)
[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3%20Extension-orange.svg)](chrome_extension/manifest.json)

> Drive your logged-in `https://gemini.google.com` web session (**Nano Banana 3**) directly from Antigravity / Cursor / Claude Desktop / Windsurf via a local MCP server + Chrome MV3 extension. Zero extra API billing, native RGBA transparent PNGs, multi-reference image-to-image, up to 10-way concurrency, and 1-to-1 session binding.

通过「**本地 MCP Server + Chrome MV3 扩展**」直接驱动本机已登录的 `https://gemini.google.com` 网页版全自动生图（Nano Banana 3）：支持原生透明背景（RGBA）直出、多张本地参考图垫图、最高 10 路并发、1 对 1 对话持久化绑定，以及自动下载 `=s0` 原分辨率图片并无损封装为标准 PNG 保存至本地。

---

## Architecture / 工作原理

```text
AI Client (Antigravity / Cursor / Claude Desktop / Windsurf)
        │  stdio (JSON-RPC / MCP)
        ▼
server.py (FastMCP + aiohttp Bridge @ 127.0.0.1:18923)
   ├── Leader / Follower 自动多窗口共享（零端口冲突）
   ├── 后台任务表防 MCP 180s 超时（150s 先返 pending + job_id）
   └── Pillow 无损 PNG 容器封装（严禁改动任何 RGBA 像素）
        │  Local WebSocket (ws://127.0.0.1:18923/ws)
        ▼
Chrome MV3 Extension (chrome_extension/)
   ├── Service Worker 无冻结轮询 + 全局瞬时激活互斥锁
   ├── webRequest 监控 push.clients6.google.com/upload/ 防重复贴图
   └── 真实已登录 https://gemini.google.com 独立标签页池
```

> **安全与隐私**：所有 Google 登录凭据与 Cookie 仅存在于你本机 Chrome 浏览器中，服务仅监听 `127.0.0.1` 回环地址，绝不向任何第三方服务器上报数据。

---

## Companion Project / 配套开源项目

需要 **Google Flow 独占的 Nano Banana 3 工具**（`Image Extract` 一键分图层、`Grid Architect` 批量格网图标、`Sticker Maker` 透明贴纸、`Parallax Poster` 2.5D 视差层、`Mask Magic` SMART 局部精准重绘）？欢迎同时搭配使用：

👉 **[google-flow-mcp](https://github.com/fenghaiyang1121/google-flow-mcp)**

---

## Installation / 详细安装步骤

### Step 1. 克隆仓库并安装 Python 依赖（Python 3.10+）

```bash
git clone https://github.com/fenghaiyang1121/gemini-web-image-mcp.git
cd gemini-web-image-mcp
pip install -r requirements.txt
```

> 建议使用虚拟环境（`venv` / `conda`），避免污染系统 Python。依赖仅包含 `mcp`、`aiohttp`、`Pillow`。

### Step 2. 安装 Chrome MV3 扩展

1. 打开已登录 Google 账号且可正常访问 `https://gemini.google.com/app` 的 **Chrome 浏览器**；
2. 地址栏输入并打开 `chrome://extensions/`；
3. 打开右上角 **开发者模式（Developer mode）**；
4. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选择本仓库内的 `chrome_extension` 文件夹；
5. 建议将扩展固定到浏览器工具栏，方便随时查看连接状态（绿色 **`ON`** 表示已连接）。

### Step 3. 在 AI 客户端配置 MCP

将以下配置加入客户端的 `mcp_config.json`（请将路径替换为你的实际绝对路径，Windows 路径建议用双反斜杠 `\\` 或正斜杠 `/`）：

```json
{
  "mcpServers": {
    "gemini-web-image": {
      "command": "python",
      "args": ["/absolute/path/to/gemini-web-image-mcp/server.py"]
    }
  }
}
```

> 若使用虚拟环境，请将 `"command"` 改为虚拟环境的 Python 绝对路径（如 `C:/path/to/venv/Scripts/python.exe`）。

保存后**重载 MCP / 重启客户端**，Chrome 扩展图标出现绿色 **`ON`** 即安装成功！可以先让 AI 调用 `gemini_web_status` 验证连接。

---

## MCP Tools Reference / 工具与参数详解

### 1. `gemini_web_status`
检查本地 Bridge（Leader/Follower）、扩展版本、连接状态、并发任务数以及当前打开的 Gemini 标签页列表。

### 2. `gemini_web_generate_image`
核心文生图 / 图生图工具，自动下载 `=s0` 原图并无损保存为标准 PNG。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | `string` | ✅ | - | 生图提示词（中英文均可，推荐英文更稳定） |
| `output_path` | `string` | ✅ | - | 输出文件绝对路径（如 `/out/hero.png`；多图自动追加 `_2`、`_3`） |
| `reference_images` | `string[]` | ❌ | `None` | 本地参考图绝对路径列表（用于垫图、锁画风、改局部） |
| `session_id` | `string` | ❌ | 自动推导 | **强烈建议传入当前会话/任务 ID**，实现 1 对 1 固定对话复用 |
| `new_chat` | `boolean` | ❌ | `False` | `False` 复用已绑定对话；设为 `True` 强制新建干净对话 |
| `use_image_tool` | `boolean` | ❌ | `True` | 自动激活 Gemini 的「制作图片 / Create image」模式 |
| `timeout_seconds` | `integer` | ❌ | `150` | 最大等待秒数（30 ~ 300） |
| `keep_tab` | `boolean` | ❌ | `False` | 仅在无 `session_id` 的临时模式下是否保留标签页 |

### 3. `gemini_web_get_result`
当生图耗时超过 150 秒时，`gemini_web_generate_image` 为避开客户端 180s MCP 超时会先行返回 `{"ok": false, "pending": true, "jobId": "job_xxx"}`。等待 20~40 秒后调用 `gemini_web_get_result(job_id="job_xxx")` 即可拿到落盘结果。

### 4. `gemini_web_probe_dom`
只读诊断当前 Gemini 页面输入框、发送按钮、附件预览与遮罩状态，便于排查前端改版问题。

---

## Usage Guidelines & Best Practices / 使用规范与最佳实践

### 1. 1 对 1 会话绑定规范（严防刷屏新建对话）
- **同一主题/同一 AI 对话连续生图或改图**：始终传入**相同的 `session_id`**（如当前对话 ID 或项目模块名）且保持 `new_chat=False`，这样扩展会始终在 Gemini 的同一个专属对话里续写，既保持画风记忆又不会在左侧栏刷出几十个垃圾对话。
- **跨角色/跨无关任务**：为不同并行任务分配不同 `session_id`（如 `hero_knight`、`ui_shop_icon`），最多支持 **10 路并发互不串图**。
- **单对话附件上限提示**：Gemini 单条对话累计上传参考图过多后可能触发上限，遇到时传一次 `new_chat=True` 或换一个新 `session_id` 即可。

### 2. 原生透明背景（RGBA）出图规范
Nano Banana 3 原生支持直出真透明底（Alpha 通道），**不要先生成白底再用代码抠图**（容易白边发灰）：
- 在 `prompt` 末尾明确加上：
  ```text
  isolated on a pure transparent background, PNG with true alpha channel, no background, no drop shadow, no checkerboard pattern
  ```
- 若极少数情况模型画出了棋盘格或实色底，直接调整提示词重出即可。

### 3. 垫图与画风锁定规范（`reference_images`）
- 传入 1~3 张本地参考图绝对路径（PNG/JPG/WEBP 均可），路径建议使用不含特殊控制字符的完整路径；
- 扩展已内置网络层防重锁（监控 `push.clients6.google.com/upload/`），会自动等待参考图云端上传完毕再点击发送，**不会出现同一张参考图被重复粘贴多次的问题**；
- 如果短时间内高强度连续上传大量参考图（例如 15 分钟内上传超过 20~30 张），Google 账号可能触发**短时传图频控**（表现为纯文生图正常、带图发送被前端静默拦截），扩展会**第 1 次就精准识别并自动关闭失败空页**，通常等待 10~15 分钟自动恢复。

### 4. 处理 `pending: true` 规范（避免重复提交）
- 收到 `pending: true` 与 `jobId` **绝不是失败**，只是防止 MCP 客户端 180 秒断连的保护机制；
- **严禁收到 `pending` 后立刻重调 `gemini_web_generate_image`**！请等待 20~40 秒后调用 `gemini_web_get_result(job_id)` 获取最终落盘路径。

### 5. 给 AI 代理写系统提示词的推荐模板（可直接复制到你的 Rules / Prompt）

```markdown
## 使用 gemini-web-image MCP 生图规范
1. 生图调用 `gemini_web_generate_image` 时，务必传入 `session_id`（当前对话或任务名）与 `new_chat=false` 复用专属对话；并行批量生图时给每张图分配独立 `session_id`（并发上限 10）。
2. 需要透明底的游戏角色、道具、图标素材，Prompt 必须明确要求 `pure transparent background, PNG with true alpha channel, no checkerboard`。
3. 返回 `pending: true` 时必须等待 30 秒后调用 `gemini_web_get_result(job_id)` 取图，禁止重复发起生图请求。
```

---

## Configuration / 环境变量（可选）

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_WEB_IMAGE_PORT` | `18923` | 本地 WebSocket / HTTP Bridge 监听端口 |
| `GEMINI_WEB_IMAGE_MAX_CONCURRENCY` | `10` | 全局最大并发数 |
| `GEMINI_WEB_IMAGE_TOOL_BUDGET` | `150` | 单次工具等待预算秒数（超出自动转 `pending` 后台任务） |

---

## FAQ / 常见问题排查

1. **Chrome 扩展图标一直显示灰色 `OFF`？**
   - 确认 AI 客户端已正确加载 `gemini-web-image` MCP（端口 `18923` 处于监听状态）；
   - 点击 Chrome 扩展图标 → 点击「重新连接」，或在 `chrome://extensions/` 点击刷新扩展。
2. **提示「参考图上传疑似触发账号短时频控」？**
   - 这是 Google 账号侧对短时高频传图的临时保护（通常 10~15 分钟自动解除）；期间纯文生图和同对话文字续写仍可正常使用，带参考图任务可稍等或临时改用 `google-flow-mcp`。
3. **多开好几个 AI 客户端窗口会端口冲突吗？**
   - 不会！内置 Leader / Follower 模式：首个启动的进程独占 `18923` 端口连扩展，其余窗口自动切换为 Follower 通过本地 HTTP 转发共享同一连接。
4. **Windows 下 Chrome 标签页后台被冻结不出图？**
   - 扩展已内置「瞬时激活刷新队列」与全局激活互斥锁，后台久未见图时会自动短暂切前台刷新并立刻还原你正在看的窗口，无需人工点切标签页。

---

## Disclaimer & License

This project automates your own local browser session for personal productivity, prototyping, and game/art development workflows. All credentials remain strictly inside your local Chrome browser. Please use responsibly and comply with Google's Terms of Service.

Licensed under the [MIT License](LICENSE).
