# Agent Lens

纯本地只读的多 Agent AI 会话**自动探测、统计分析、时间轴回溯与全文查阅归档**工作台（**零外部依赖、零联网上传，数据 100% 留在本地**）。

## 核心特性

- **17+ 主流 AI Agent 自动探测**：开箱即用，自动识别本机已安装的 CLI 与 IDE Agent 数据源，并按 Git 仓库根目录精准归一化项目归属、自动过滤后台子任务噪音。
- **零外部依赖**：基于 Node.js 22.5+ 原生 ESM 与内置 `node:sqlite`（只读模式），无需编译任何 C++ 原生扩展。
- **暖纸质感本地 Web 工作台**：
  - **统计总览**：会话/消息/Token 全景指标、近 24 周活跃热力矩阵、近 30 日趋势、24 小时工作节律、工具与项目排行（支持点击穿透筛选）。
  - **跨工具时间轴**：支持「按日期」与「按项目 × 日期」回溯多 Agent 交替协作轨迹。
  - **分栏会话查阅器**：支持标题与**全文对话正文穿透检索**、Markdown/表格/代码块渲染与一键复制、长会话「提问目录」快速跳转、单条或批量勾选合并导出 Markdown。
- **终端 CLI 报告**：一行命令在终端输出可视化统计报表、探测清单或导出单条对话。

## 内置支持的 Agent

| 类别 | 已预置自动探测的 Agent |
| --- | --- |
| **CLI Agent** | Claude Code、Codex、OpenCode、Copilot CLI、Gemini CLI、Qwen Code、Kimi Code / CLI、Qoder CLI、OpenClaw、WorkBuddy / CodeBuddy |
| **IDE / 桌面端** | Antigravity、Cursor、VS Code Copilot、TRAE、Claude Desktop |
| **IDE 插件** | Cline、Roo Code |

## 安装与快速开始

需要 **Node.js ≥ 22.5.0**。

```bash
git clone https://github.com/qingcheng66/agent-lens.git
cd agent-lens

# 注册全局命令 agent-lens（可选）
npm link

# 启动本地 Web 工作台（默认仅监听 127.0.0.1 并自动打开浏览器）
agent-lens
```

如果不安装全局命令，也可直接运行或双击 macOS 启动脚本 `启动看板.command`：

```bash
node ./bin/agent-lens.js           # 启动本地 Web 工作台
node ./bin/agent-lens.js detect    # 自动探测本机已安装的所有 Agent
node ./bin/agent-lens.js stats     # 终端查看全景统计报告（支持 --days 7 / --agent claude-code）
node ./bin/agent-lens.js list -q "关键词"
node ./bin/agent-lens.js export <session-id> -o session.md
node ./bin/agent-lens.js export <session-id> --redact --format html -o replay.html
node ./bin/agent-lens.js worklog --days 7 -o weekly-digest.md
```

## 效率诊断、Prompt 库与 Git 工作账本（v0.4 – v0.5）

- **成本与效率诊断**：内置主流模型参考单价表核算估算花费，在总览页「效率与成本」标签中按轮次自动识别高效聚焦 / 常规迭代 / 超长拉锯会话；
- **个人 Prompt 资产库**：在会话阅读器任意提问右上角点击「收藏」，即可沉淀到 `~/.agent-lens/prompts.json`，支持标签与检索复用；
- **Git 联动工作账本 & 可选智能周报**：在「时间轴」支持一键叠加项目真实 `git commit`；在「工作账本」或 CLI `agent-lens worklog` 中可零 API 依赖提取「AI 会话 + Git 提交」结构化素材，并支持配置本地 Ollama 或 OpenAI 兼容 API（仅存本地 `~/.agent-lens/llm-config.json`）按「周报 / 技术复盘 / 简历 STAR」一键成稿。

## 本地隐私脱敏与单文件 HTML 协作回放（v0.3）

在 Web 端会话阅读器点击 **「安全导出 / 回放」** 或使用 CLI `--redact` 参数，即可在纯本地完成 7 类敏感信息扫描与替换（API Key/私钥/Token、JWT、高熵密码赋值、本机用户路径、邮箱、手机号、内网 IP）：
- 导出前支持逐项开关规则并实时查看**脱敏前后对照样本**；
- 支持一键导出**单文件离线 HTML 协作回放页**（零外链、自带暖纸主题、页内搜索、仅看提问与逐轮回放模式），可直接发给同事或挂在个人博客。

## 作为跨 Agent 共享记忆 MCP Server 接入（v0.2）

`Agent Lens` 内置零依赖只读 MCP Server（`agent-lens mcp`），可接入 **Claude Code、Codex、Antigravity、Cursor** 等任意支持 MCP 的客户端，让不同 Agent 之间共享历史排错与架构决策记忆：

```json
{
  "mcpServers": {
    "agent-lens": {
      "command": "agent-lens",
      "args": ["mcp"]
    }
  }
}
```

提供的只读工具：
- `list_sessions`：按项目、Agent、日期范围筛选历史会话
- `search_sessions`：基于本地 SQLite FTS5 索引毫秒级全文搜索历史对话
- `get_session_detail`：读取指定会话的精炼对话记录
- `build_handoff_context`：一键提炼某条会话的跨工具交接上下文（Markdown）

## 自定义扩展更多 Agent（免改代码）

创建 `~/.agent-lens.json` 即可追加任意基于 JSONL 的自定义 Agent：

```json
{
  "customAgents": [
    {
      "id": "my-agent",
      "displayName": "My Custom Agent",
      "color": "#c6613f",
      "category": "Custom",
      "paths": ["~/.my-agent/sessions"]
    }
  ]
}
```
