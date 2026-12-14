# Agent Lens Roadmap

Agent Lens 的演进目标是从「多 Agent 会话统计看板」成长为「本地 AI 工程记忆与效率工作台」，坚持 **Local-First（纯本地优先）、零侵入只读、低依赖** 原则。

## v0.1 — 基础底座（已完成）
- [x] 内置 17 个主流 CLI / IDE Agent 自动探测与自定义扩展（`~/.agent-lens.json`）
- [x] Git 仓库根目录项目归属归一化 & 后台子任务识别过滤
- [x] 终端 CLI 报告（`detect` / `stats` / `list` / `export`）
- [x] 暖纸质感本地 Web 工作台（总览热力图、跨工具时间轴、分栏查阅器、批量 Markdown 导出）

## v0.2 — 跨 Agent 共享记忆总线（已完成）
- [x] 基于 Node 内置 `node:sqlite` 的 **FTS5 增量全文索引**（`~/.agent-lens/index.db`），加速 Web 与 CLI 全文检索
- [x] 零依赖只读 **MCP Server**（`agent-lens mcp`），提供 4 个标准只读工具：
  - `list_sessions`：按项目、Agent、时间范围筛选历史会话
  - `search_sessions`：基于 FTS5 毫秒级全文检索历史排错与方案
  - `get_session_detail`：读取指定会话的精炼对话内容
  - `build_handoff_context`：将指定会话浓缩为跨 Agent 交接上下文
- [x] 提供 Claude Code / Codex / Antigravity / Cursor 一键接入配置指南

## v0.3 — 隐私脱敏 & 可分享协作回放（已完成）
- [x] 本地敏感信息脱敏引擎（正则 + 高熵检测：API Key、JWT、私钥、手机号、邮箱、内网 IP、本机路径）
- [x] 导出前脱敏命中预览与规则开关
- [x] 支持导出脱敏 Markdown 及单文件可交互 HTML 回放页

## v0.4 — AI 协作效率诊断 & Prompt 资产库（已完成）
- [x] 内置主流模型单价表，核算按日 / 项目 / 工具的估算成本
- [x] 高返工 / 连续纠偏会话识别与长对话上下文膨胀诊断
- [x] 阅读器一键收藏优质提问至本地 Prompt 模板库（支持标签检索复用）

## v0.5 — Git 联动工作账本 & 智能周报引擎（已完成）
- [x] 自动关联项目本地 `git log`，在时间轴上对齐「AI 会话」与「Git Commit」
- [x] 接入可选 BYOK（OpenAI 兼容接口 / Claude / Gemini / 本地 Ollama），按「项目 × 周期」生成周报、复盘与简历素材
