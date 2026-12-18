import { DatabaseSync } from 'node:sqlite';
import {
  HOME,
  cleanTitle,
  extractTextFromContent,
  joinPath,
  pathExists,
  readJsonlLines,
  resolveProjectAttribution,
  safeLstat,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'codex';
export const displayName = 'Codex';
export const color = '#10A37F';

const CODEX_HOME = joinPath(HOME, '.codex');
const SESSIONS_ROOT = joinPath(CODEX_HOME, 'sessions');
const ARCHIVED_ROOT = joinPath(CODEX_HOME, 'archived_sessions');
const STATE_DB = joinPath(CODEX_HOME, 'state_5.sqlite');
const HISTORY_DB = joinPath(CODEX_HOME, 'thread_history_1.sqlite');
const SESSION_INDEX_FILE = joinPath(CODEX_HOME, 'session_index.jsonl');

const rolloutCache = new Map(); // filePath -> { size, mtimeMs, parsed }

function extractThreadIdFromFilename(filePath) {
  const m = filePath.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]+)?\.jsonl(?:\.zst)?$/i);
  return m ? m[1] : null;
}

function isCodexSubagent(source, title) {
  if (typeof source === 'string' && source.includes('"subagent"')) return true;
  if (typeof title === 'string' && /^Guardian review\b/i.test(title.trim())) return true;
  return false;
}

async function loadSessionIndexNames() {
  const map = new Map();
  if (!pathExists(SESSION_INDEX_FILE)) return map;
  await readJsonlLines(SESSION_INDEX_FILE, (obj) => {
    if (obj.id && typeof obj.thread_name === 'string' && obj.thread_name.trim()) {
      map.set(obj.id, obj.thread_name.trim());
    }
  });
  return map;
}

async function collectRolloutFiles(root) {
  const results = [];
  if (!pathExists(root)) return results;

  async function walk(dir, depth) {
    if (depth > 4) return;
    const entries = await safeReaddir(dir);
    for (const e of entries) {
      const full = joinPath(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isFile() && (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst'))) {
        results.push(full);
      }
    }
  }

  await walk(root, 0);
  return results;
}

async function parseRollout(filePath) {
  const st = await safeLstat(filePath);
  if (!st || !st.isFile()) return null;
  const cached = rolloutCache.get(filePath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.parsed;
  }

  let title = '';
  let cwd = null;
  let messageCount = 0;
  let userTurns = 0;
  let startedAt = null;
  let endedAt = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let model = null;
  let threadId = extractThreadIdFromFilename(filePath);
  let subagentFlag = false;

  const { size, mtimeMs } = await readJsonlLines(filePath, (obj) => {
    const ts = toDateMs(obj.timestamp);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }

    if (obj.type === 'session_meta' && obj.payload) {
      if (!threadId && typeof obj.payload.id === 'string') threadId = obj.payload.id;
      if (!cwd && typeof obj.payload.cwd === 'string') cwd = obj.payload.cwd;
      if (!model && typeof obj.payload.model === 'string') model = obj.payload.model;
      if (obj.payload.source && isCodexSubagent(JSON.stringify(obj.payload.source), '')) {
        subagentFlag = true;
      }
      const metaTs = toDateMs(obj.payload.timestamp);
      if (metaTs && (!startedAt || metaTs < startedAt)) startedAt = metaTs;
      return;
    }

    if (obj.type === 'turn_context' && obj.payload) {
      if (!cwd && typeof obj.payload.cwd === 'string') cwd = obj.payload.cwd;
      if (!model && typeof obj.payload.model === 'string') model = obj.payload.model;
      return;
    }

    if (obj.type === 'event_msg' && obj.payload?.type === 'token_count') {
      const info = obj.payload.info?.total_token_usage;
      if (info && typeof info === 'object') {
        inputTokens = Math.max(inputTokens, Number(info.input_tokens || 0));
        outputTokens = Math.max(outputTokens, Number(info.output_tokens || 0));
      }
      return;
    }

    if (obj.type === 'response_item' && obj.payload?.type === 'message') {
      const role = obj.payload.role;
      if (role === 'user' || role === 'assistant') {
        messageCount++;
        if (role === 'user') {
          userTurns++;
          if (!title) {
            const text = extractTextFromContent(obj.payload.content);
            const cleaned = cleanTitle(text);
            if (cleaned) title = cleaned;
          }
        }
      }
    }
  });

  if (messageCount === 0) {
    rolloutCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed: null });
    return null;
  }

  const { projectName, projectRoot } = resolveProjectAttribution([cwd]);
  const key = `${id}:${shortHash(threadId || filePath)}`;
  const parsed = {
    id: key,
    threadId,
    agent: id,
    agentName: displayName,
    title: title || `Codex 会话 ${key.slice(-6)}`,
    projectName,
    cwd: projectRoot || cwd || null,
    isSubagent: subagentFlag || isCodexSubagent('', title),
    startedAt: startedAt || mtimeMs || null,
    endedAt: endedAt || mtimeMs || null,
    messageCount,
    userTurns,
    inputTokens,
    outputTokens,
    model,
    sizeBytes: size,
    sourcePath: filePath,
  };
  rolloutCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed });
  return parsed;
}

function scanSqliteThreads(indexNames) {
  const byThreadId = new Map();

  // 1. Read thread metadata from state_5.sqlite
  if (pathExists(STATE_DB)) {
    let db;
    try {
      db = new DatabaseSync(STATE_DB, { readOnly: true });
      const rows = db.prepare(`
        SELECT id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, tokens_used, archived
        FROM threads
      `).all();
      for (const r of rows) {
        if (!r.id) continue;
        byThreadId.set(r.id, {
          threadId: r.id,
          rolloutPath: r.rollout_path || null,
          createdAt: toDateMs(r.created_at),
          updatedAt: toDateMs(r.updated_at),
          source: r.source || '',
          cwd: r.cwd || null,
          rawTitle: r.title || '',
          tokensUsed: Number(r.tokens_used || 0),
          archived: Boolean(r.archived),
          userTurns: 0,
          assistantMsgs: 0,
          toolMsgs: 0,
          firstItemMs: null,
          lastItemMs: null,
          approxBytes: 0,
          hasHistoryItems: false,
        });
      }
    } catch {
      // ignore if locked/missing
    } finally {
      try { db?.close(); } catch {}
    }
  }

  // 2. Aggregate full message history from thread_history_1.sqlite
  if (pathExists(HISTORY_DB)) {
    let hdb;
    try {
      hdb = new DatabaseSync(HISTORY_DB, { readOnly: true });
      const stats = hdb.prepare(`
        SELECT
          thread_id,
          SUM(CASE WHEN item_type = 'userMessage' THEN 1 ELSE 0 END) AS user_turns,
          SUM(CASE WHEN item_type = 'agentMessage' THEN 1 ELSE 0 END) AS agent_msgs,
          SUM(CASE WHEN item_type IN ('commandExecution', 'fileChange', 'mcpToolCall') THEN 1 ELSE 0 END) AS tool_msgs,
          MIN(created_at_ms) AS min_ts,
          MAX(created_at_ms) AS max_ts,
          SUM(LENGTH(item_json)) AS approx_bytes
        FROM thread_items
        GROUP BY thread_id
      `).all();

      const firstUserStmt = hdb.prepare(`
        SELECT item_json FROM thread_items
        WHERE thread_id = ? AND item_type = 'userMessage'
        ORDER BY rollout_ordinal ASC
        LIMIT 3
      `);

      for (const st of stats) {
        if (!st.thread_id) continue;
        let rec = byThreadId.get(st.thread_id);
        if (!rec) {
          rec = {
            threadId: st.thread_id,
            rolloutPath: null,
            createdAt: null,
            updatedAt: null,
            source: '',
            cwd: null,
            rawTitle: '',
            tokensUsed: 0,
            archived: false,
            userTurns: 0,
            assistantMsgs: 0,
            toolMsgs: 0,
            firstItemMs: null,
            lastItemMs: null,
            approxBytes: 0,
            hasHistoryItems: false,
          };
          byThreadId.set(st.thread_id, rec);
        }
        rec.userTurns = Number(st.user_turns || 0);
        rec.assistantMsgs = Number(st.agent_msgs || 0);
        rec.toolMsgs = Number(st.tool_msgs || 0);
        rec.firstItemMs = toDateMs(st.min_ts);
        rec.lastItemMs = toDateMs(st.max_ts);
        rec.approxBytes = Number(st.approx_bytes || 0);
        rec.hasHistoryItems = (rec.userTurns + rec.assistantMsgs + rec.toolMsgs) > 0;

        // If title missing, extract from first userMessage
        if (!cleanTitle(rec.rawTitle)) {
          try {
            const uRows = firstUserStmt.all(st.thread_id);
            for (const ur of uRows) {
              const obj = JSON.parse(ur.item_json);
              const text = extractTextFromContent(obj.content ?? obj.text);
              const cleaned = cleanTitle(text);
              if (cleaned) {
                rec.rawTitle = cleaned;
                break;
              }
            }
          } catch {}
        }
      }
    } catch {
      // ignore
    } finally {
      try { hdb?.close(); } catch {}
    }
  }

  const sessions = [];
  for (const rec of byThreadId.values()) {
    const msgCount = rec.userTurns + rec.assistantMsgs;
    if (msgCount === 0 && !rec.rawTitle && !indexNames.has(rec.threadId)) continue;

    const indexTitle = indexNames.get(rec.threadId);
    const cleanedTitle = cleanTitle(indexTitle || '') || cleanTitle(rec.rawTitle) || `Codex 会话 ${rec.threadId.slice(0, 8)}`;
    const { projectName, projectRoot } = resolveProjectAttribution([rec.cwd]);
    const isSubagent = isCodexSubagent(rec.source, rec.rawTitle);
    const key = `${id}:${shortHash(rec.threadId)}`;

    const startedAt = rec.firstItemMs || rec.createdAt || rec.updatedAt || null;
    const endedAt = Math.max(rec.lastItemMs || 0, rec.updatedAt || 0, startedAt || 0) || null;
    // Estimate input/output split when only total tokens_used is stored in state_5.sqlite
    const inputTokens = rec.tokensUsed > 0 ? Math.round(rec.tokensUsed * 0.85) : 0;
    const outputTokens = rec.tokensUsed > 0 ? Math.max(0, rec.tokensUsed - inputTokens) : 0;

    sessions.push({
      id: key,
      threadId: rec.threadId,
      agent: id,
      agentName: displayName,
      title: cleanedTitle,
      projectName,
      cwd: projectRoot || rec.cwd || null,
      isSubagent,
      startedAt,
      endedAt,
      messageCount: Math.max(msgCount, rec.hasHistoryItems ? 1 : 0),
      userTurns: rec.userTurns,
      inputTokens,
      outputTokens,
      model: null,
      sizeBytes: rec.approxBytes,
      sourcePath: rec.hasHistoryItems
        ? `sqlite:${HISTORY_DB}#${rec.threadId}`
        : (rec.rolloutPath || `sqlite:${STATE_DB}#${rec.threadId}`),
    });
  }

  return sessions;
}

export async function scan() {
  const hasRoot = pathExists(CODEX_HOME) && (
    pathExists(SESSIONS_ROOT) || pathExists(ARCHIVED_ROOT) || pathExists(STATE_DB) || pathExists(HISTORY_DB)
  );
  if (!hasRoot) {
    return { id, displayName, color, status: 'missing', rootDir: SESSIONS_ROOT, sessions: [] };
  }

  const indexNames = await loadSessionIndexNames();
  const sqliteSessions = scanSqliteThreads(indexNames);
  const byThreadId = new Map();
  for (const s of sqliteSessions) {
    byThreadId.set(s.threadId, s);
  }

  // Also scan sessions/ and archived_sessions/ (both .jsonl and .jsonl.zst)
  const files = [
    ...(await collectRolloutFiles(SESSIONS_ROOT)),
    ...(await collectRolloutFiles(ARCHIVED_ROOT)),
  ];

  for (const f of files) {
    const tid = extractThreadIdFromFilename(f);
    const existing = tid ? byThreadId.get(tid) : null;
    if (existing) {
      // Enrich model / exact tokens from uncompressed .jsonl when cheap, or update size if missing
      if (!existing.model && f.endsWith('.jsonl')) {
        const parsed = await parseRollout(f);
        if (parsed) {
          if (parsed.model) existing.model = parsed.model;
          if (parsed.inputTokens > existing.inputTokens) existing.inputTokens = parsed.inputTokens;
          if (parsed.outputTokens > existing.outputTokens) existing.outputTokens = parsed.outputTokens;
          if (parsed.cwd && !existing.cwd) {
            existing.cwd = parsed.cwd;
            existing.projectName = parsed.projectName;
          }
        }
      }
      continue;
    }

    const parsed = await parseRollout(f);
    if (parsed) {
      if (parsed.threadId && indexNames.has(parsed.threadId)) {
        const better = cleanTitle(indexNames.get(parsed.threadId));
        if (better) parsed.title = better;
      }
      byThreadId.set(parsed.threadId || parsed.id, parsed);
    }
  }

  const sessions = [...byThreadId.values()].map(({ threadId: _tid, ...rest }) => rest);
  return {
    id,
    displayName,
    color,
    status: sessions.length > 0 ? 'ok' : 'empty',
    rootDir: CODEX_HOME,
    sessions,
  };
}

function summarizeCodexTools(toolBucket) {
  if (!toolBucket.length) return '';
  let cmds = 0;
  let files = 0;
  let mcps = 0;
  const highlights = [];
  for (const t of toolBucket) {
    if (t.kind === 'cmd') {
      cmds++;
      if (highlights.length < 3 && t.label) highlights.push(`\`${t.label.slice(0, 70)}\``);
    } else if (t.kind === 'file') {
      files++;
      if (highlights.length < 3 && t.label) highlights.push(`修改 \`${t.label}\``);
    } else if (t.kind === 'mcp') {
      mcps++;
      if (highlights.length < 3 && t.label) highlights.push(`MCP:${t.label}`);
    }
  }
  const parts = [];
  if (cmds) parts.push(`执行 ${cmds} 次命令`);
  if (files) parts.push(`变更 ${files} 处文件`);
  if (mcps) parts.push(`调用 ${mcps} 次 MCP`);
  const detail = highlights.length ? `（${highlights.join('；')}）` : '';
  return `[工具轨迹: ${parts.join('、')}${detail}]`;
}

function readMessagesFromSqlite(threadId) {
  if (!pathExists(HISTORY_DB)) return [];
  let hdb;
  const messages = [];
  try {
    hdb = new DatabaseSync(HISTORY_DB, { readOnly: true });
    const rows = hdb.prepare(`
      SELECT item_type, item_json, created_at_ms
      FROM thread_items
      WHERE thread_id = ?
      ORDER BY rollout_ordinal ASC
    `).all(threadId);

    let toolBucket = [];
    let toolTs = null;
    const flushTools = () => {
      if (toolBucket.length === 0) return;
      messages.push({
        role: 'assistant',
        text: summarizeCodexTools(toolBucket),
        timestamp: toolTs,
        model: null,
      });
      toolBucket = [];
      toolTs = null;
    };

    for (const r of rows) {
      let obj;
      try { obj = JSON.parse(r.item_json); } catch { continue; }
      const ts = toDateMs(r.created_at_ms);

      if (r.item_type === 'userMessage') {
        flushTools();
        const text = extractTextFromContent(obj.content ?? obj.text);
        if (!text) continue;
        messages.push({ role: 'user', text, timestamp: ts, model: null });
      } else if (r.item_type === 'agentMessage') {
        flushTools();
        const text = typeof obj.text === 'string' ? obj.text.trim() : extractTextFromContent(obj.content);
        if (!text) continue;
        messages.push({ role: 'assistant', text, timestamp: ts, model: null });
      } else if (r.item_type === 'commandExecution') {
        if (!toolTs) toolTs = ts;
        const cmd = typeof obj.command === 'string' ? obj.command.replace(/^\/bin\/(?:zsh|bash)\s+-c\s+/, '').trim() : '';
        toolBucket.push({ kind: 'cmd', label: cmd });
      } else if (r.item_type === 'fileChange') {
        if (!toolTs) toolTs = ts;
        const firstPath = Array.isArray(obj.changes) && obj.changes[0]?.path ? obj.changes[0].path.split('/').pop() : '';
        toolBucket.push({ kind: 'file', label: firstPath });
      } else if (r.item_type === 'mcpToolCall') {
        if (!toolTs) toolTs = ts;
        const label = [obj.server, obj.tool].filter(Boolean).join('/');
        toolBucket.push({ kind: 'mcp', label });
      }
    }
    flushTools();
  } catch {
    // ignore
  } finally {
    try { hdb?.close(); } catch {}
  }
  return messages;
}

export async function readMessages(session) {
  if (typeof session.sourcePath === 'string' && session.sourcePath.startsWith('sqlite:')) {
    const hashIdx = session.sourcePath.lastIndexOf('#');
    const threadId = hashIdx !== -1 ? session.sourcePath.slice(hashIdx + 1) : '';
    if (threadId) {
      return { messages: readMessagesFromSqlite(threadId) };
    }
    return { messages: [] };
  }

  const messages = [];
  let toolNames = [];
  let toolTs = null;
  const flushTools = () => {
    if (!toolNames.length) return;
    messages.push({
      role: 'assistant',
      text: `[调用工具: ${toolNames.slice(0, 8).join(', ')}${toolNames.length > 8 ? ` 等 ${toolNames.length} 项` : ''}]`,
      timestamp: toolTs,
      model: null,
    });
    toolNames = [];
    toolTs = null;
  };

  await readJsonlLines(session.sourcePath, (obj) => {
    const ts = toDateMs(obj.timestamp);
    if (obj.type === 'response_item' && obj.payload?.type === 'message') {
      const role = obj.payload.role;
      if (role !== 'user' && role !== 'assistant') return;
      const text = extractTextFromContent(obj.payload.content, { includeTools: true });
      if (!text) return;
      flushTools();
      messages.push({ role, text, timestamp: ts, model: null });
    } else if (obj.type === 'response_item' && (obj.payload?.type === 'function_call' || obj.payload?.type === 'custom_tool_call')) {
      if (!toolTs) toolTs = ts;
      if (obj.payload.name) toolNames.push(String(obj.payload.name));
    }
  });
  flushTools();
  return { messages };
}
