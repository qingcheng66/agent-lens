import { writeFileSync } from 'node:fs';
import { scanAll, readSessionDetail, sessionToMarkdown } from './scanner.js';
import { redactSessionData } from './redactor.js';
import { generateHtmlReplay } from './replay.js';
import { formatNumber } from './utils.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
};

function bar(value, max, width = 22) {
  if (!max) return '░'.repeat(width);
  const filled = Math.max(value > 0 ? 1 : 0, Math.round((value / max) * width));
  return '█'.repeat(Math.min(width, filled)) + '░'.repeat(Math.max(0, width - filled));
}

function pad(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

export async function runStatsCommand(opts = {}) {
  const data = await scanAll({
    sinceDays: opts.days || null,
    agentFilter: opts.agent || null,
  });

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  const { stats, sources, durationMs } = data;
  const scopeLabel = opts.days ? `最近 ${opts.days} 天` : '全部历史';

  console.log(`\n${C.bold}${C.cyan}📊 Agent Lens — 本地 AI 会话全景统计${C.reset}  ${C.dim}(${scopeLabel} · 扫描耗时 ${durationMs}ms)${C.reset}`);
  console.log(`${C.dim}${'─'.repeat(72)}${C.reset}`);
  console.log(
    `  总会话: ${C.bold}${stats.totalSessions}${C.reset}    ` +
    `总消息: ${C.bold}${formatNumber(stats.totalMessages)}${C.reset}    ` +
    `用户轮次: ${C.bold}${formatNumber(stats.totalUserTurns)}${C.reset}    ` +
    `活跃天数: ${C.bold}${stats.activeDays}${C.reset}    ` +
    `Tokens: ${C.bold}${formatNumber(stats.totalTokens)}${C.reset}    ` +
    `估算成本: ${C.bold}${C.yellow}~$${(stats.estimatedCostUsd || 0).toFixed(2)}${C.reset}`
  );
  if (stats.efficiency) {
    const t = stats.efficiency.tiers;
    console.log(
      `  ${C.dim}效率分布: 高效聚焦 ${t.focused} · 常规迭代 ${t.moderate} · 超长拉锯 ${t.heavy} (平均 ${stats.efficiency.avgTurnsPerSession} 轮/会话)${C.reset}`
    );
  }
  console.log(`${C.dim}${'─'.repeat(72)}${C.reset}\n`);

  // Agent breakdown
  console.log(`${C.bold}1. 按 Agent 分布${C.reset}`);
  const maxAgentSessions = Math.max(1, ...stats.agents.map((a) => a.sessions));
  if (stats.agents.length === 0) {
    console.log(`  ${C.dim}(未发现符合条件的会话)${C.reset}`);
  } else {
    for (const a of stats.agents) {
      const pct = ((a.sessions / Math.max(1, stats.totalSessions)) * 100).toFixed(1);
      console.log(
        `  ${pad(a.name, 14)} ${C.cyan}${bar(a.sessions, maxAgentSessions, 20)}${C.reset} ` +
        `${String(a.sessions).padStart(4)} 会话 (${pct.padStart(5)}%)  ` +
        `${C.dim}消息 ${formatNumber(a.messages).padStart(6)} · Tokens ${formatNumber(a.inputTokens + a.outputTokens).padStart(7)}${C.reset}`
      );
    }
  }

  // Top projects
  console.log(`\n${C.bold}2. Top 10 活跃项目${C.reset}`);
  const topProjects = stats.projects.slice(0, 10);
  const maxProj = Math.max(1, ...topProjects.map((p) => p.sessions));
  for (const p of topProjects) {
    console.log(
      `  ${pad(p.name, 22)} ${C.green}${bar(p.sessions, maxProj, 16)}${C.reset} ` +
      `${String(p.sessions).padStart(4)} 会话  ${C.dim}[${p.agents.join(', ')}]${C.reset}`
    );
  }

  // Recent 14 days trend
  console.log(`\n${C.bold}3. 近 14 天活跃趋势${C.reset}`);
  const recentDays = stats.daily.slice(-14);
  const maxDay = Math.max(1, ...recentDays.map((d) => d.sessions));
  for (const d of recentDays) {
    console.log(
      `  ${d.date}  ${C.blue}${bar(d.sessions, maxDay, 24)}${C.reset} ${String(d.sessions).padStart(3)} 会话 ${C.dim}(${d.messages} 条消息)${C.reset}`
    );
  }

  // Data sources probe (compact: only show installed/detected)
  const detected = sources.filter((s) => s.status !== 'missing');
  const missingCount = sources.length - detected.length;
  console.log(`\n${C.bold}4. 本地已探测到的 Agent (${detected.length} / ${sources.length}，另有 ${missingCount} 个内置工具未安装)${C.reset}`);
  for (const src of detected) {
    const badge =
      src.status === 'ok'
        ? `${C.green}● ${String(src.count).padStart(3)} 会话${C.reset}`
        : src.status === 'empty'
          ? `${C.yellow}○ 暂无会话${C.reset}`
          : `${C.magenta}! 读取异常${C.reset}`;
    console.log(`  ${pad(src.displayName, 20)} ${badge}  ${C.dim}${src.rootDir}${C.reset}`);
  }
  console.log(`  ${C.dim}提示：运行 "agent-lens detect" 查看全部 ${sources.length} 个内置 Agent 探测详情。${C.reset}\n`);
}

export async function runDetectCommand(opts = {}) {
  const data = await scanAll();
  if (opts.json) {
    console.log(JSON.stringify(data.sources, null, 2));
    return;
  }
  const ok = data.sources.filter((s) => s.status === 'ok');
  const empty = data.sources.filter((s) => s.status === 'empty');
  const missing = data.sources.filter((s) => s.status === 'missing');
  const errored = data.sources.filter((s) => s.status === 'error');

  console.log(`\n${C.bold}${C.cyan}🔎 Agent Lens — 本机 AI Agent 自动探测报告${C.reset}  ${C.dim}(内置 + 自定义共 ${data.sources.length} 个 · 耗时 ${data.durationMs}ms)${C.reset}`);
  console.log(`${C.dim}${'─'.repeat(76)}${C.reset}\n`);

  console.log(`${C.bold}${C.green}● 已检测到会话 (${ok.length})${C.reset}`);
  for (const s of ok) {
    console.log(`  ${pad(s.displayName, 22)} ${pad(s.id, 16)} ${String(s.count).padStart(4)} 会话  ${C.dim}${s.rootDir}${C.reset}`);
  }

  if (empty.length) {
    console.log(`\n${C.bold}${C.yellow}○ 目录存在但暂无会话 (${empty.length})${C.reset}`);
    for (const s of empty) {
      console.log(`  ${pad(s.displayName, 22)} ${pad(s.id, 16)} ${C.dim}${s.rootDir}${C.reset}`);
    }
  }

  if (errored.length) {
    console.log(`\n${C.bold}${C.magenta}! 读取异常 (${errored.length})${C.reset}`);
    for (const s of errored) {
      console.log(`  ${pad(s.displayName, 22)} ${pad(s.id, 16)} ${C.dim}${s.error}${C.reset}`);
    }
  }

  console.log(`\n${C.bold}${C.dim}· 未安装 / 未探测到 (${missing.length})${C.reset}`);
  for (const s of missing) {
    console.log(`  ${C.dim}${pad(s.displayName, 22)} ${pad(s.id, 16)} (${s.category})  ${s.rootDir}${C.reset}`);
  }

  console.log(`\n${C.dim}如需扩展其他私有/小众 Agent，可在 ~/.agent-lens.json 中配置 customAgents。${C.reset}\n`);
}

export async function runListCommand(opts = {}) {
  const data = await scanAll({
    sinceDays: opts.days || null,
    agentFilter: opts.agent || null,
  });
  let list = data.sessions;
  if (opts.query) {
    const q = opts.query.toLowerCase();
    list = list.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.agentName.toLowerCase().includes(q)
    );
  }
  const limit = opts.limit || 20;
  console.log(`\n${C.bold}最近会话列表 (显示 ${Math.min(limit, list.length)} / ${list.length})${C.reset}\n`);
  for (const s of list.slice(0, limit)) {
    const dt = s.endedAt ? new Date(s.endedAt).toLocaleString('zh-CN', { hour12: false }) : '-';
    console.log(
      `${C.cyan}${s.id}${C.reset}  ${C.dim}[${s.agentName} · ${s.projectName}]${C.reset}  ${dt}\n` +
      `  ${s.title}  ${C.dim}(${s.messageCount} 条消息)${C.reset}`
    );
  }
  console.log('');
}

export async function runExportCommand(sessionId, opts = {}) {
  const data = await scanAll({ includeSubagents: true });
  const target = data.sessions.find((s) => s.id === sessionId || s.id.endsWith(sessionId));
  if (!target) {
    console.error(`未找到会话 ID: ${sessionId}`);
    process.exitCode = 1;
    return;
  }
  const { messages } = await readSessionDetail(target);
  let outSession = target;
  let outMessages = messages;
  let report = null;
  if (opts.redact) {
    const red = redactSessionData(target, messages);
    outSession = red.session;
    outMessages = red.messages;
    report = red.report;
  }
  const format = opts.format === 'html' ? 'html' : 'md';
  const content = format === 'html'
    ? generateHtmlReplay(outSession, outMessages, report)
    : sessionToMarkdown(outSession, outMessages);

  if (opts.out) {
    writeFileSync(opts.out, content, 'utf8');
    const redNote = report ? `，已脱敏 ${report.totalHits} 处敏感信息` : '';
    console.log(`已导出 ${format.toUpperCase()} 至: ${opts.out} (${outMessages.length} 条消息${redNote})`);
  } else {
    process.stdout.write(content);
  }
}
