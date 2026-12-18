import { DatabaseSync } from 'node:sqlite';
import {
  HOME,
  cleanTitle,
  isIgnoredSystemPath,
  joinPath,
  pathExists,
  readJsonlLines,
  resolveProjectAttribution,
  safeLstat,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'antigravity';
export const displayName = 'Antigravity';
export const color = '#4F8BFF';

const AGY_HOME = joinPath(HOME, '.gemini', 'antigravity');
const ROOT = joinPath(AGY_HOME, 'brain');
const SUMMARIES_DB = joinPath(AGY_HOME, 'conversation_summaries.db');
const PATH_REGEX = /\/(?:Users|home)\/[^\s"'<>`)\]},;]+/g;

const transcriptCache = new Map(); // filePath -> { size, mtimeMs, parsed }

function collectPathsFromString(text, out) {
  if (typeof text !== 'string' || out.length >= 60) return;
  const matches = text.match(PATH_REGEX);
  if (!matches) return;
  for (const m of matches) {
    if (out.length >= 60) break;
    if (!isIgnoredSystemPath(m)) out.push(m);
  }
}

function cleanUserTitle(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/^<USER_REQUEST>\s*/i, '').replace(/<\/USER_REQUEST>[\s\S]*$/i, '').trim();
  // Remove leading @[/path/to/image] attachment tokens
  s = s.replace(/@\[[^\]]+\]\s*/g, '').trim();
  return cleanTitle(s);
}

function parseWorkspaceUris(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((u) => typeof u === 'string' && u.trim())
      .map((u) => decodeURIComponent(u.replace(/^file:\/\//i, '').trim()));
  } catch {
    return [];
  }
}

function loadSummariesMap() {
  const map = new Map();
  if (!pathExists(SUMMARIES_DB)) return map;
  let db;
  try {
    db = new DatabaseSync(SUMMARIES_DB, { readOnly: true });
    const rows = db.prepare(`
      SELECT
        conversation_id,
        title,
        preview,
        step_count,
        last_modified_time,
        workspace_uris,
        source,
        parent_conversation_id,
        nesting_depth
      FROM conversation_summaries
    `).all();
    for (const r of rows) {
      if (!r.conversation_id) continue;
      map.set(r.conversation_id, {
        conversationId: r.conversation_id,
        title: typeof r.title === 'string' ? r.title.trim() : '',
        preview: typeof r.preview === 'string' ? r.preview.trim() : '',
        stepCount: Number(r.step_count || 0),
        lastModifiedMs: toDateMs(r.last_modified_time),
        workspacePaths: parseWorkspaceUris(r.workspace_uris),
        source: typeof r.source === 'string' ? r.source : '',
        isSubagent: Boolean(r.parent_conversation_id) || Number(r.nesting_depth || 0) > 0,
      });
    }
  } catch {
    // ignore if locked/missing
  } finally {
    try { db?.close(); } catch {}
  }
  return map;
}

async function parseTranscript(filePath, convId, summaryMeta) {
  const st = await safeLstat(filePath);
  if (!st || !st.isFile()) return null;
  const cached = transcriptCache.get(filePath);
  let base;

  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    base = cached.parsed;
  } else {
    let title = '';
    const candidatePaths = [];
    let messageCount = 0;
    let userTurns = 0;
    let startedAt = null;
    let endedAt = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let model = null;

    const { size, mtimeMs } = await readJsonlLines(filePath, (obj) => {
      const ts = toDateMs(obj.created_at ?? obj.timestamp);
      if (ts) {
        if (!startedAt || ts < startedAt) startedAt = ts;
        if (!endedAt || ts > endedAt) endedAt = ts;
      }

      if (obj.type === 'USER_INPUT') {
        messageCount++;
        userTurns++;
        const text = typeof obj.content === 'string' ? obj.content : '';
        if (!title) {
          const cleaned = cleanUserTitle(text);
          if (cleaned) title = cleaned;
        }
        collectPathsFromString(text, candidatePaths);
      } else if (obj.type === 'PLANNER_RESPONSE') {
        messageCount++;
        if (!model && typeof obj.model === 'string') model = obj.model;
        inputTokens += Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0);
        outputTokens += Number(obj.output_tokens || 0);

        if (Array.isArray(obj.tool_calls) && candidatePaths.length < 60) {
          for (const tc of obj.tool_calls) {
            const args = tc?.arguments || tc?.args;
            if (typeof args === 'string') {
              collectPathsFromString(args, candidatePaths);
            } else if (args && typeof args === 'object') {
              for (const key of ['Path', 'path', 'DirectoryPath', 'SearchPath', 'Cwd', 'cwd', 'CommandLine']) {
                if (typeof args[key] === 'string') collectPathsFromString(args[key], candidatePaths);
              }
            }
          }
        }
      }
    });

    base = messageCount > 0 ? {
      title,
      candidatePaths,
      messageCount,
      userTurns,
      startedAt: startedAt || mtimeMs || null,
      endedAt: endedAt || mtimeMs || null,
      inputTokens,
      outputTokens,
      model,
      sizeBytes: size,
    } : null;
    transcriptCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed: base });
  }

  if (!base) return null;

  const isSubagent = base.userTurns === 0 || Boolean(summaryMeta?.isSubagent);
  // Prepend official workspace_uris (duplicated for stronger attribution weight) before text-mined paths
  const wsPaths = summaryMeta?.workspacePaths || [];
  const allCandidates = [...wsPaths, ...wsPaths, ...base.candidatePaths];
  const { projectName, projectRoot } = resolveProjectAttribution(allCandidates);
  const key = `${id}:${shortHash(convId)}`;

  // Prefer user first prompt; fall back to official summary title if missing or just a bare URL
  let finalTitle = base.title;
  if ((!finalTitle || /^https?:\/\/\S+$/i.test(finalTitle)) && summaryMeta?.title) {
    finalTitle = summaryMeta.title;
  }
  if (!finalTitle) {
    finalTitle = isSubagent ? `Antigravity 子任务 ${convId.slice(0, 8)}` : `Antigravity 对话 ${convId.slice(0, 8)}`;
  }

  return {
    id: key,
    agent: id,
    agentName: displayName,
    title: finalTitle,
    projectName,
    cwd: projectRoot || wsPaths[0] || null,
    isSubagent,
    startedAt: base.startedAt,
    endedAt: Math.max(base.endedAt || 0, summaryMeta?.lastModifiedMs || 0) || base.endedAt,
    messageCount: base.messageCount,
    userTurns: base.userTurns,
    inputTokens: base.inputTokens,
    outputTokens: base.outputTokens,
    model: base.model,
    sizeBytes: base.sizeBytes,
    sourcePath: filePath,
  };
}

export async function scan() {
  if (!pathExists(ROOT) && !pathExists(SUMMARIES_DB)) {
    return { id, displayName, color, status: 'missing', rootDir: ROOT, sessions: [] };
  }

  const summariesMap = loadSummariesMap();
  const seenConvIds = new Set();
  const sessions = [];

  if (pathExists(ROOT)) {
    const convDirs = await safeReaddir(ROOT);
    for (const dir of convDirs) {
      if (!dir.isDirectory()) continue;
      const transcript = joinPath(ROOT, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!pathExists(transcript)) continue;
      seenConvIds.add(dir.name);
      const parsed = await parseTranscript(transcript, dir.name, summariesMap.get(dir.name));
      if (parsed) sessions.push(parsed);
    }
  }

  // Recover CLI / archived sessions present in conversation_summaries.db without brain/transcript.jsonl
  for (const meta of summariesMap.values()) {
    if (seenConvIds.has(meta.conversationId)) continue;
    if (meta.stepCount === 0 && !meta.title && !meta.preview) continue;

    const { projectName, projectRoot } = resolveProjectAttribution(meta.workspacePaths);
    const key = `${id}:${shortHash(meta.conversationId)}`;
    const isCli = meta.source.includes('CLI');
    const titleBase = cleanTitle(meta.title) || cleanTitle(meta.preview) || `Antigravity ${isCli ? 'CLI ' : ''}会话 ${meta.conversationId.slice(0, 8)}`;

    sessions.push({
      id: key,
      agent: id,
      agentName: displayName,
      title: titleBase,
      projectName,
      cwd: projectRoot || meta.workspacePaths[0] || null,
      isSubagent: meta.isSubagent,
      startedAt: meta.lastModifiedMs || null,
      endedAt: meta.lastModifiedMs || null,
      messageCount: Math.max(meta.stepCount, 1),
      userTurns: 1,
      inputTokens: 0,
      outputTokens: 0,
      model: null,
      sizeBytes: Buffer.byteLength(meta.preview || meta.title || '', 'utf8'),
      sourcePath: `agy-summary:${SUMMARIES_DB}#${meta.conversationId}`,
    });
  }

  return {
    id,
    displayName,
    color,
    status: sessions.length > 0 ? 'ok' : 'empty',
    rootDir: AGY_HOME,
    sessions,
  };
}

function readSummaryMessages(convId) {
  if (!pathExists(SUMMARIES_DB)) return [];
  let db;
  const messages = [];
  try {
    db = new DatabaseSync(SUMMARIES_DB, { readOnly: true });
    // First try conversations_fts chunks if available
    const ftsRows = db.prepare(`
      SELECT user_body, agent_body, last_modified_time
      FROM conversations_fts
      WHERE conversation_id = ?
      ORDER BY chunk_index ASC
    `).all(convId);

    for (const r of ftsRows) {
      const ts = toDateMs(r.last_modified_time);
      if (r.user_body && String(r.user_body).trim()) {
        messages.push({ role: 'user', text: String(r.user_body).trim(), timestamp: ts, model: null });
      }
      if (r.agent_body && String(r.agent_body).trim()) {
        messages.push({ role: 'assistant', text: String(r.agent_body).trim(), timestamp: ts, model: null });
      }
    }

    if (messages.length === 0) {
      const sum = db.prepare(`
        SELECT title, preview, step_count, last_modified_time, source
        FROM conversation_summaries
        WHERE conversation_id = ?
      `).get(convId);
      if (sum) {
        const ts = toDateMs(sum.last_modified_time);
        if (sum.preview && String(sum.preview).trim()) {
          messages.push({ role: 'user', text: String(sum.preview).trim(), timestamp: ts, model: null });
        }
        messages.push({
          role: 'assistant',
          text: `说明：该会话来自 Antigravity ${String(sum.source || '').includes('CLI') ? 'CLI' : '摘要库'}（共 ${sum.step_count || 0} 步），本地未生成 \`brain/.../transcript.jsonl\` 详细流水，当前展示 \`conversation_summaries.db\` 中保存的元数据与首句预览。`,
          timestamp: ts,
          model: null,
        });
      }
    }
  } catch {
    // ignore
  } finally {
    try { db?.close(); } catch {}
  }
  return messages;
}

export async function readMessages(session) {
  if (typeof session.sourcePath === 'string' && session.sourcePath.startsWith('agy-summary:')) {
    const hashIdx = session.sourcePath.lastIndexOf('#');
    const convId = hashIdx !== -1 ? session.sourcePath.slice(hashIdx + 1) : '';
    return { messages: convId ? readSummaryMessages(convId) : [] };
  }

  const messages = [];
  let toolBucket = [];
  let toolTs = null;
  let toolModel = null;

  const flushTools = () => {
    if (!toolBucket.length) return;
    const uniq = [];
    const counts = new Map();
    for (const name of toolBucket) {
      if (!counts.has(name)) uniq.push(name);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    const summary = uniq
      .slice(0, 8)
      .map((n) => (counts.get(n) > 1 ? `${n}×${counts.get(n)}` : n))
      .join(', ');
    messages.push({
      role: 'assistant',
      text: `[调用工具: ${summary}${uniq.length > 8 ? ` 等 ${uniq.length} 种` : ''}]`,
      timestamp: toolTs,
      model: toolModel,
    });
    toolBucket = [];
    toolTs = null;
    toolModel = null;
  };

  await readJsonlLines(session.sourcePath, (obj) => {
    const ts = toDateMs(obj.created_at ?? obj.timestamp);
    if (obj.type === 'USER_INPUT') {
      const text = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (!text) return;
      flushTools();
      messages.push({
        role: 'user',
        text: text.replace(/^<USER_REQUEST>\s*/i, '').replace(/<\/USER_REQUEST>[\s\S]*$/i, '').trim() || text,
        timestamp: ts,
        model: null,
      });
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const text = typeof obj.response === 'string'
        ? obj.response.trim()
        : typeof obj.content === 'string'
          ? obj.content.trim()
          : '';
      const model = typeof obj.model === 'string' ? obj.model : null;
      if (text) {
        flushTools();
        messages.push({
          role: 'assistant',
          text,
          timestamp: ts,
          model,
        });
      } else if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        if (!toolTs) toolTs = ts;
        if (!toolModel) toolModel = model;
        for (const tc of obj.tool_calls) {
          const name = tc?.name || tc?.tool_name || tc?.function?.name;
          if (name) toolBucket.push(String(name));
        }
      }
    }
  });
  flushTools();
  return { messages };
}
