#!/usr/bin/env node
import { runStatsCommand, runListCommand, runExportCommand, runDetectCommand } from '../src/cli.js';
import { startWebServer } from '../src/server.js';

function printHelp() {
  console.log(`
Agent Lens — 本地多 Agent AI 会话统计与查看工具（纯本地只读）

用法:
  agent-lens [web] [--port <端口>] [--no-open]   启动本地 Web 统计看板（默认）
  agent-lens detect [--json]                     自动探测本机已安装的所有主流 Agent
  agent-lens stats [--days <天数>] [--agent <名称>] [--json]
                                                 在终端输出统计报告
  agent-lens list [--days <天数>] [--agent <名称>] [--query <关键词>] [--limit <数量>]
                                                 列出最近的本地会话
  agent-lens export <session-id> [--out <文件>]  将指定会话导出为 Markdown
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
    await runExportCommand(id, opts.out);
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
