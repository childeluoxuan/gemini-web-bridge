# Gemini Web Bridge v1.2.0

> 零第三方依赖的极简本地桥接方案：将长文起草、深度调研、多参考图生图等重活派发给本地 Chrome 中已登录的 `gemini.google.com` 网页端，并将 Markdown 与高清原图自动落盘返回给 AI Agent 或本地脚本。

[English](README_EN.md) | 简体中文

[![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-blue.svg)](#快速上手)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)](#核心特性)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-orange.svg)](#1-加载-chrome-扩展)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## 为什么做这个项目？

在使用 AI Coding / Agent 工具时，经常遇到两类痛点：
1. **高倍率文本/调研消耗大**：万字长文起草、Deep Research 多轮网页检索、初步分析如果在 Agent 主会话中反复搜网生成，容易消耗大量 API 额度。
2. **网页端生图与参考图工作流割裂**：很多创作者（如漫剧关键帧、设计分镜）需要频繁携带角色三视图 + 场景空镜去生图并保存到本地，手动切窗口复制粘贴和另存图片效率极低。

**Gemini Web Bridge** 通过「本地 Python 标准库 HTTP 服务 + 轻量 Chrome MV3 扩展」，直接复用你日常已登录的 Chrome，**无需开启 Chrome 远程调试端口，无需安装任何 Python/Node 依赖**，就能通过 CLI、MCP 或 Agent Skill 自动化派发任务并把产物落盘。

---

## 架构概览

```mermaid
flowchart LR
    A["AI Agent / 终端"] --> B["bridge_cli.py (零 Token 后台等待)"]
    A --> C["bridge_mcp.py (stdio MCP)"]
    B --> D["bridge_server.py (127.0.0.1:18765)"]
    C --> D
    D --> E["jobs/<job_id>/ (Markdown / 参考图 / 生成图)"]
    D <-->|"Bearer Token + 长轮询"| F["Chrome MV3 扩展 (background.js)"]
    F <-->|"Shadow DOM 适配 + 附件注入"| G["单一 Gemini 工作标签页 (content.js)"]
    G <--> H["gemini.google.com (已登录)"]
```

---

## 核心特性

- **零第三方依赖**：仅需 Python 3.11+ 标准库与原生 Chrome MV3 扩展，无需 `pip install`、无需 Node.js、无需给 Chrome 加 `--remote-debugging-port`。
- **零 Token 后台等待**：Agent 通过单次后台 `bridge_cli.py submit ... --wait --json` 静默挂起，等待期间 **0 次中间模型推理**，Gemini 完成落盘后自动唤醒。
- **多参考图上传（`--image` / `--attach`）**：支持携带最多 10 张本地参考图（`.png/.jpg/.jpeg/.webp/.gif`），注入后严格校验缩略图与上传完成状态，失败直接报错、绝不静默漏图。
- **四模式 + 续聊 + 模型回退**：支持 `text`、`image`、`deep_research` 与零额度历史回捞 `fetch`；支持传入 `conversation_url` 续聊及 `--model-tier` 模型档位指定/回退。
- **严格串行 + 安全边界**：
  - 仅绑定 `127.0.0.1` + 随机 Bearer Token + `chrome-extension://` Origin 校验；
  - 严格串行 FIFO 队列 + 单工作标签页复用 + 心跳看门狗 + 实时取消信号；
  - 遇登录失效或人机验证立即挂起为 `blocked_user_action` 并提示人工处理，绝不尝试绕过。
- **双接口**：提供命令行 `bridge_cli.py` 与零依赖 stdio MCP Server `bridge_mcp.py`，并附带现成的 Agent [SKILL.md](skill/gemini-web-bridge/SKILL.md)。

---

## 快速上手（仅首次配置一次）

### 1. 加载 Chrome 扩展
1. 克隆或下载本仓库到本地目录（下文以 `<BRIDGE_DIR>` 表示）。
2. 打开 Chrome 访问 `chrome://extensions`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择 `<BRIDGE_DIR>/extension`。

### 2. 启动本地桥接服务

**Windows (PowerShell)：**
```powershell
cd <BRIDGE_DIR>
.\start_bridge.ps1
# 或后台静默运行：
.\start_bridge.ps1 -Background
# 停止服务：
.\stop_bridge.ps1
```

**macOS / Linux：**
```bash
cd <BRIDGE_DIR>
chmod +x start_bridge.sh stop_bridge.sh
./start_bridge.sh
# 或后台静默运行：
./start_bridge.sh 18765 --background
# 停止服务：
./stop_bridge.sh
```

也可以直接跨平台启动：`python bridge_server.py --host 127.0.0.1 --port 18765`。

### 3. 在扩展 Popup 中填入本地 Token
获取首次启动自动生成的随机 Token：
```bash
python bridge_cli.py token
```
点击 Chrome 工具栏的 **Gemini Web Bridge** 图标，粘贴 Token → 点击 **保存配置** → 点击 **测试连接**，确认显示 **已连接 · 空闲** 即可。

---

### 从 v1.1 升级

先等正在运行的任务结束，停止旧服务，再启动新版服务。到 `chrome://extensions` 重新加载扩展。旧版服务未注册实例标识，首次切换时请在原终端用 Ctrl+C 停止，或仅停止已确认属于旧服务的进程。原来的 Token 和任务目录可继续使用。

v1.2 每个任务目录只允许一个服务实例。停止脚本仅通知本项目默认 `jobs/` 目录的实例。自定义目录使用 `python bridge_server.py --jobs-dir <目录> --stop`。

## 使用示例

### CLI 用法

```bash
# 检查服务与 Chrome 扩展在线状态
python bridge_cli.py --json health

# 1. 纯文本 / 长文起草（支持 --prompt-file 传长文 Markdown）
python bridge_cli.py --json submit \
  --mode text \
  --model-tier pro \
  --prompt "起草一份本地事件驱动桥接架构的对比分析" \
  --wait

# 2. 生图并额外导出到指定目录
python bridge_cli.py --json submit \
  --mode image \
  --prompt "极简蓝白几何风格机器人图标，1:1 居中构图" \
  --output-dir ./out_demo \
  --wait

# 3. 携带多张本地参考图（如角色定妆三视图 + 场景空镜），保证关键帧一致性
python bridge_cli.py --json submit \
  --mode image \
  --image ./assets/char_turnaround.png \
  --image ./assets/scene_empty.webp \
  --prompt "严格参考图1角色造型与图2场景光影，生成镜头3中景关键帧" \
  --output-dir ./out_kf03 \
  --wait

# 4. 深度调研（默认超时 900s）
python bridge_cli.py --json submit \
  --mode deep_research \
  --prompt "对比主流本地大模型推理框架的吞吐与显存占用" \
  --wait

# 5. 基于已有对话 URL 续聊
python bridge_cli.py --json submit \
  --mode text \
  --conversation-url "https://gemini.google.com/app/xxxxxxxx" \
  --prompt "把第二部分扩写成详细实施清单" \
  --wait

# 6. 零额度回捞已有对话中的文本与生成图（不发新消息）
python bridge_cli.py --json submit \
  --mode fetch \
  --conversation-url "https://gemini.google.com/app/xxxxxxxx" \
  --wait

# 查看历史任务与正文
python bridge_cli.py list
python bridge_cli.py result <job_id>

# 单独重试导出，可省略 --output-dir 沿用原路径，不重新请求 Gemini
python bridge_cli.py --json export <job_id> --output-dir ./recovered
```

### v1.2 任务结果与异常处理

- `submit --wait` 到达等待期限后会取消本次仍未完成的任务。显式 `--timeout` 同时限定本次等待时长和领取后的执行时长。未指定时，等待期限为模式默认超时加 30 秒。单独执行 `wait <job_id> --timeout ...` 仅结束等待，保留原任务。
- `status` 记录生成结果。生图需要至少一张通过格式检查的图片，文本和调研需要非空正文，回捞需要正文或图片。终态不受迟到回报影响。取消无法撤回已发往 Gemini 的内容。
- 成功任务会按需导出。CLI 与 MCP 的相对输出路径基于客户端工作目录。请按任务使用独立目录，同名文件可能被覆盖。检查 `export_status` 和 `export_error`，导出失败时原始产物仍保留在 `jobs/`。单独执行 `export` 失败时返回非零退出码。
- 续聊时若无法确认历史记录加载完毕，扩展会中止发送。附件逐张确认预览，缺失或重复会中止发送。图片回传超过单次请求限制时自动分片，暂存图片合计上限 256 MiB。
- “暂停接单”保留当前任务。登录失效、需要人工验证或回传重试仍未获确认时，扩展暂停接单并保留工作页。点击“打开 Gemini 页”检查情况，必要时保存回答并核对任务状态，处理后点击“恢复接单”。已结束任务不会自动重发。

### 落盘目录结构

默认落盘在 `<BRIDGE_DIR>/jobs/<job_id>/`（传入 `--output-dir` 时会同步复制过去）：

```text
jobs/<job_id>/
├── prompt.md      # 发送的原始提示词
├── result.md      # 提取的 Markdown 回复
├── meta.json      # 状态、耗时、实际模型档位、conversation_url、附件/图片路径、warnings、诊断信息
├── attachments/   # 本次任务上传的本地参考图副本（01_xxx.png 等）
└── images/        # 生成的高清原图（img_01.webp / img_01.png 等）
```

### 可选：接入 MCP Server

支持 stdio MCP 客户端（单次 `wait_sec` 上限 45s，不暴露 Token 读取工具）。`gemini_web_submit` 使用 `mode=fetch` 时提供 `conversation_url` 即可，其他模式需要 `prompt`。

```json
{
  "mcpServers": {
    "gemini-web-bridge": {
      "command": "python",
      "args": ["/absolute/path/to/gemini-web-bridge/bridge_mcp.py"]
    }
  }
}
```

### 可选：作为 Agent Skill 使用

仓库内置 [skill/gemini-web-bridge/SKILL.md](skill/gemini-web-bridge/SKILL.md)，复制到你的 Agent 技能目录并将 `<BRIDGE_DIR>` 替换为实际路径即可启用「零 Token 后台等待」自动调度流程。

---

## 测试与排障

### 运行自动化测试
```bash
python -m unittest discover -s tests -v
# 扩展行为测试仅开发时需要 Node.js 22，无需安装 npm 包
node --test tests/extension.test.js
```

### Gemini 网页改版如何快速适配？
所有 `gemini.google.com` 的 DOM 选择器与中英文关键词集中在 [`extension/selectors.js`](extension/selectors.js) 一处维护。
若某次任务出现按钮未命中或上传失败，查看 `jobs/<job_id>/meta.json` 中的 `warnings` 与 `diagnostics`（含页面自定义标签、可见按钮与上传尝试记录），即可快速定位并更新 `selectors.js`。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 免责声明与安全说明

- 本工具仅供个人本地自动化与学习研究使用，请遵守 Google 服务条款及合理使用规范。
- 桥接服务强制仅监听本机回环地址（`127.0.0.1`），并校验随机 Bearer Token 与扩展 `Origin`。
- 请勿将 `.bridge_token` 或包含个人对话内容的 `jobs/` 目录提交至公开仓库（已默认加入 `.gitignore`）。

## License

[MIT](LICENSE)
