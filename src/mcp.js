import { createInterface } from 'node:readline';
import { scanAll, readSessionDetail } from './scanner.js';
import { syncIndex, searchIndex } from './index-db.js';

const SERVER_INFO = { name: 'agent-lens', version: '0.2.0' };
const SUPPORTED_PROTOCOL = '2024-11-05';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const TOOLS = [
  {
    name: 'list_sessions',
    annotations: READ_ONLY_ANNOTATIONS,
    description:
      'List local AI coding agent sessions across all detected tools (Claude Code, Codex, Antigravity, OpenCode, Cursor, Copilot, etc.) with optional filtering by project, agent, or date range.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Filter by normalized project name (case-insensitive substring match)' },
        agent: { type: 'string', description: 'Filter by agent id (e.g. claude-code, codex, antigravity, opencode, cursor)' },
        since_days: { type: 'number', description: 'Only include sessions active within the last N days' },
        start_date: { type: 'string', description: 'Start date inclusive (YYYY-MM-DD)' },
        end_date: { type: 'string', description: 'End date inclusive (YYYY-MM-DD)' },
        include_subagents: { type: 'boolean', description: 'Include background subagent sessions (default false)' },
        limit: { type: 'number', description: 'Maximum sessions to return (default 25, max 100)' },
      },
    },
  },
  {
    name: 'search_sessions',
    annotations: READ_ONLY_ANNOTATIONS,
    description:
      'Fast full-text search across all local AI agent conversation histories (backed by SQLite FTS5 incremental index). Great for finding past debugging solutions, architectural decisions, or discussions from other agents.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search keyword or phrase (supports English and Chinese)' },
        project: { type: 'string', description: 'Optional exact project name filter' },
        agent: { type: 'string', description: 'Optional agent id filter' },
        since_days: { type: 'number', description: 'Optional recency filter in days' },
        include_subagents: { type: 'boolean', description: 'Include subagent sessions (default false)' },
        limit: { type: 'number', description: 'Max results to return (default 15, max 50)' },
      },
    },
  },
  {
    name: 'get_session_detail',
    annotations: READ_ONLY_ANNOTATIONS,
    description:
      'Read conversation messages from a specific local session by its session_id (obtained from list_sessions or search_sessions).',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'The session id (e.g. antigravity:xxxx or claude-code:xxxx)' },
        role_filter: {
          type: 'string',
          enum: ['all', 'user', 'assistant'],
          description: 'Filter messages by role (default all)',
        },
        max_messages: { type: 'number', description: 'Max messages to return from the session (default 40)' },
        tail: { type: 'boolean', description: 'If true, return the most recent max_messages instead of the earliest (default false)' },
        max_chars_per_message: { type: 'number', description: 'Truncate individual messages beyond this char count (default 1500)' },
      },
    },
  },
  {
    name: 'build_handoff_context',
    annotations: READ_ONLY_ANNOTATIONS,
    description:
      'Distill a specific session into a compact Markdown handoff brief (metadata, chronological user prompts, and latest assistant conclusions) so another AI agent can seamlessly continue the work.',
    inputSchema: {
      type: 'object',
      required: ['session_id'],
      properties: {
        session_id: { type: 'string', description: 'The session id to summarize into a handoff brief' },
        max_prompts: { type: 'number', description: 'Max user prompts to include (default 20)' },
        recent_turns: { type: 'number', description: 'Number of most recent assistant conclusions to include (default 4)' },
      },
    },
  },
];

let cachedScan = null;
let lastScanAt = 0;
const SCAN_TTL_MS = 15_000;

async function getFreshScan(force = false) {
  const now = Date.now();
  if (!force && cachedScan && now - lastScanAt < SCAN_TTL_MS) {
    return cachedScan;
  }
  cachedScan = await scanAll({ includeSubagents: true });
  lastScanAt = now;
  return cachedScan;
}

function fmtIso(ms) {
  return ms ? new Date(ms).toISOString() : null;
}

async function handleToolCall(name, args = {}) {
  if (name === 'list_sessions') {
    const data = await getFreshScan();
    let list = data.sessions;
    if (!args.include_subagents) list = list.filter((s) => !s.isSubagent);
    if (args.agent) list = list.filter((s) => s.agent === args.agent);
    if (args.project) {
      const pq = String(args.project).toLowerCase();
      list = list.filter((s) => (s.projectName || '').toLowerCase().includes(pq));
    }
    if (args.since_days && Number(args.since_days) > 0) {
      const cutoff = Date.now() - Number(args.since_days) * 86400000;
      list = list.filter((s) => (s.endedAt || s.startedAt || 0) >= cutoff);
    }
    if (args.start_date) {
      const startMs = new Date(`${args.start_date}T00:00:00`).getTime();
      if (Number.isFinite(startMs)) list = list.filter((s) => (s.endedAt || s.startedAt || 0) >= startMs);
    }
    if (args.end_date) {
      const endMs = new Date(`${args.end_date}T23:59:59.999`).getTime();
      if (Number.isFinite(endMs)) list = list.filter((s) => (s.endedAt || s.startedAt || 0) <= endMs);
    }
    const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
    const items = list.slice(0, limit).map((s) => ({
      id: s.id,
      agent: s.agent,
      agentName: s.agentName,
      projectName: s.projectName,
      cwd: s.cwd,
      title: s.title,
      model: s.model,
      messageCount: s.messageCount,
      userTurns: s.userTurns,
      startedAt: fmtIso(s.startedAt),
      endedAt: fmtIso(s.endedAt),
    }));
    return JSON.stringify({ totalMatched: list.length, returned: items.length, sessions: items }, null, 2);
  }

  if (name === 'search_sessions') {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query is required');
    const data = await getFreshScan();
    await syncIndex({ sessions: data.sessions });
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));
    const res = await searchIndex({
      query,
      agent: args.agent || null,
      project: args.project || null,
      sinceDays: args.since_days ? Number(args.since_days) : null,
      includeSubagents: Boolean(args.include_subagents),
      limit,
    });
    return JSON.stringify(
      {
        query: res.query,
        durationMs: res.durationMs,
        totalReturned: res.matches.length,
        matches: res.matches.map((m) => ({
          ...m,
          startedAt: fmtIso(m.startedAt),
          endedAt: fmtIso(m.endedAt),
        })),
      },
      null,
      2
    );
  }

  if (name === 'get_session_detail') {
    const sid = String(args.session_id || '').trim();
    if (!sid) throw new Error('session_id is required');
    const data = await getFreshScan();
    const session = data.sessions.find((s) => s.id === sid || s.id.endsWith(sid));
    if (!session) throw new Error(`Session not found: ${sid}`);
    const { messages } = await readSessionDetail(session);
    const roleFilter = args.role_filter || 'all';
    let filtered = roleFilter === 'all' ? messages : messages.filter((m) => m.role === roleFilter);
    const maxMsgs = Math.min(200, Math.max(1, Number(args.max_messages) || 40));
    const maxChars = Math.min(20000, Math.max(200, Number(args.max_chars_per_message) || 1500));
    const sliced = args.tail ? filtered.slice(-maxMsgs) : filtered.slice(0, maxMsgs);

    return JSON.stringify(
      {
        session: {
          id: session.id,
          agent: session.agent,
          agentName: session.agentName,
          projectName: session.projectName,
          cwd: session.cwd,
          title: session.title,
          model: session.model,
          startedAt: fmtIso(session.startedAt),
          endedAt: fmtIso(session.endedAt),
          totalMessages: messages.length,
        },
        returnedMessages: sliced.length,
        messages: sliced.map((m) => ({
          role: m.role,
          timestamp: fmtIso(m.timestamp),
          text: m.text.length > maxChars ? `${m.text.slice(0, maxChars)}… [truncated ${m.text.length - maxChars} chars]` : m.text,
        })),
      },
      null,
      2
    );
  }

  if (name === 'build_handoff_context') {
    const sid = String(args.session_id || '').trim();
    if (!sid) throw new Error('session_id is required');
    const data = await getFreshScan();
    const session = data.sessions.find((s) => s.id === sid || s.id.endsWith(sid));
    if (!session) throw new Error(`Session not found: ${sid}`);
    const { messages } = await readSessionDetail(session);

    const maxPrompts = Math.min(60, Math.max(1, Number(args.max_prompts) || 20));
    const recentTurns = Math.min(10, Math.max(1, Number(args.recent_turns) || 4));
    const userPrompts = messages
      .filter((m) => m.role === 'user')
      .map((m) => m.text.replace(/\s+/g, ' ').trim())
      .filter((t) => t && t !== '/compact');
    const recentAsst = messages
      .filter((m) => m.role === 'assistant')
      .slice(-recentTurns)
      .map((m) => m.text.trim());

    const lines = [
      `# Cross-Agent Handoff Context`,
      '',
      `- **Source Agent**: ${session.agentName} (\`${session.id}\`)`,
      `- **Project**: ${session.projectName}${session.cwd ? ` (\`${session.cwd}\`)` : ''}`,
      `- **Title**: ${session.title}`,
      `- **Time Span**: ${fmtIso(session.startedAt) || '-'} → ${fmtIso(session.endedAt) || '-'}`,
      `- **Volume**: ${messages.length} text messages (${userPrompts.length} user turns)`,
      '',
      `## Key User Goals & Prompts (${Math.min(maxPrompts, userPrompts.length)} / ${userPrompts.length})`,
      ...userPrompts.slice(0, maxPrompts).map((p, i) => `${i + 1}. ${p.slice(0, 260)}${p.length > 260 ? '…' : ''}`),
      '',
      `## Latest Conclusions & State (Last ${recentAsst.length} Assistant Responses)`,
      ...recentAsst.map((a, i) => `### Response ${i + 1}\n${a.slice(0, 1200)}${a.length > 1200 ? '…' : ''}`),
    ];
    return lines.join('\n');
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export async function startMcpServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const { id, method, params } = req;
    // JSON-RPC notifications have no id and expect no response
    if (id === undefined || id === null) {
      return;
    }

    try {
      if (method === 'initialize') {
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || SUPPORTED_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
        return;
      }

      if (method === 'ping') {
        sendMessage({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const text = await handleToolCall(toolName, toolArgs);
          sendMessage({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }] },
          });
        } catch (toolErr) {
          sendMessage({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: toolErr instanceof Error ? toolErr.message : String(toolErr) }],
            },
          });
        }
        return;
      }

      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  });
}
