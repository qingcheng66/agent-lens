#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { runStatsCommand, runListCommand, runExportCommand, runDetectCommand } from '../src/cli.js';
import { startWebServer } from '../src/server.js';
import { startMcpServer } from '../src/mcp.js';
import { syncIndex, searchIndex } from '../src/index-db.js';
import { scanAll } from '../src/scanner.js';
import { collectProjectCommits, buildWorklogDigest } from '../src/worklog.js';

function printHelp() {
  console.log(`
Agent Lens — 本地多 Agent AI 会话统计与查看工具（纯本地只读）

用法:
  agent-lens [web] [--port <端口>] [--no-open]   启动本地 Web 统计看板（默认）
  agent-lens mcp                                 启动本地只读 MCP Server (stdio)
  agent-lens search <关键词> [--project <名>] [--agent <名>] [--days <天数>]
                                                 基于本地 FTS5 索引全文检索对话正文
  agent-lens index [--force]                     增量同步（或强制重建）本地 FTS5 索引
  agent-lens worklog [--project <名>] [--days <天数>] [--out <文件>]
                                                 生成「AI 会话 + Git 提交」联动工作账本素材（Markdown）
  agent-lens detect [--json]                     自动探测本机已安装的所有主流 Agent
  agent-lens stats [--days <天数>] [--agent <名称>] [--json]
                                                 在终端输出统计报告
  agent-lens list [--days <天数>] [--agent <名称>] [--query <关键词>] [--limit <数量>]
                                                 列出最近的本地会话
  agent-lens export <session-id> [--redact] [--format md|html] [--out <文件>]
                                                 导出会话为 Markdown 或单文件 HTML 协作回放（支持本地隐私脱敏）
  agent-lens help                                显示帮助

内置支持 17 个主流 Agent（自动探测），并支持 ~/.agent-lens.json 自定义扩展。
`);
}

function parseFlags(argv) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--days' && argv[i + 1]) {
      opts.days = Number(argv[++i]);
    } else if (a === '--agent' && argv[i + 1]) {
      opts.agent = argv[++i];
    } else if ((a === '--query' || a === '-q') && argv[i + 1]) {
      opts.query = argv[++i];
    } else if (a === '--limit' && argv[i + 1]) {
      opts.limit = Number(argv[++i]);
    } else if (a === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if ((a === '--out' || a === '-o') && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (a === '--format' && argv[i + 1]) {
      opts.format = argv[++i];
    } else if (a === '--redact') {
      opts.redact = true;
    } else if (a === '--project' && argv[i + 1]) {
      opts.project = argv[++i];
    } else if (a === '--force') {
      opts.force = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--no-open') {
      opts.noOpen = true;
    } else if (!a.startsWith('-')) {
      positional.push(a);
    }
  }
  return { opts, positional };
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'web';
  const rest = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
  const { opts, positional } = parseFlags(rest);

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }
  if (cmd === 'mcp') {
    await startMcpServer();
    return;
  }
  if (cmd === 'index') {
    const res = await syncIndex({ force: Boolean(opts.force) });
    console.log(
      `索引同步完成 (${res.durationMs}ms)：总计 ${res.total} 条，新增/更新 ${res.indexed} 条，跳过未变更 ${res.skipped} 条，清理 ${res.removed} 条\n索引位置：${res.dbPath}`
    );
    return;
  }
  if (cmd === 'search') {
    const q = positional.join(' ').trim();
    if (!q) {
      console.error('请提供检索关键词，例如: agent-lens search "错题本"');
      process.exitCode = 2;
      return;
    }
    await syncIndex();
    const res = await searchIndex({
      query: q,
      project: opts.project || null,
      agent: opts.agent || null,
      sinceDays: opts.days || null,
      limit: opts.limit || 20,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`\n全文检索 "${res.query}"：命中 ${res.matches.length} 条会话 (${res.durationMs}ms)\n`);
    for (const m of res.matches) {
      const dt = m.endedAt ? new Date(m.endedAt).toLocaleString('zh-CN', { hour12: false }) : '-';
      console.log(`• ${m.id}  [${m.agentName} · ${m.projectName}]  ${dt}  (${m.hitCount} 处命中)`);
      console.log(`  ${m.title}`);
      if (m.snippet && m.snippet !== m.title) console.log(`  > ${m.snippet}`);
    }
    console.log('');
    return;
  }
  if (cmd === 'worklog') {
    const days = opts.days || 7;
    const data = await scanAll({ sinceDays: days, agentFilter: opts.agent || null });
    let sessions = data.sessions;
    if (opts.project) {
      const pq = opts.project.toLowerCase();
      sessions = sessions.filter((s) => (s.projectName || '').toLowerCase().includes(pq));
    }
    const startDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const commits = await collectProjectCommits({ sessions, startDate });
    const digest = await buildWorklogDigest({
      sessions,
      commits,
      periodLabel: `最近 ${days} 天${opts.project ? ` · ${opts.project}` : ''}`,
    });
    if (opts.out) {
      writeFileSync(opts.out, digest, 'utf8');
      console.log(`已生成工作账本至: ${opts.out} (${sessions.length} 会话 + ${commits.length} Git 提交)`);
    } else {
      process.stdout.write(digest);
    }
    return;
  }
  if (cmd === 'detect') {
    await runDetectCommand(opts);
    return;
  }
  if (cmd === 'stats') {
    await runStatsCommand(opts);
    return;
  }
  if (cmd === 'list') {
    await runListCommand(opts);
    return;
  }
  if (cmd === 'export') {
    const id = positional[0];
    if (!id) {
      console.error('请提供会话 ID，例如: agent-lens export claude-code:xxxx');
      process.exitCode = 2;
      return;
    }
    await runExportCommand(id, opts);
    return;
  }
  if (cmd === 'web') {
    await startWebServer({ port: opts.port || 0, noOpen: Boolean(opts.noOpen) });
    return;
  }

  console.error(`未知命令: ${cmd}`);
  printHelp();
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
