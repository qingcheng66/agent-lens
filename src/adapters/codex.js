import {
  HOME,
  cleanTitle,
  extractTextFromContent,
  joinPath,
  pathExists,
  readJsonlLines,
  resolveProjectAttribution,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'codex';
export const displayName = 'Codex';
export const color = '#10A37F';

const SESSIONS_ROOT = joinPath(HOME, '.codex', 'sessions');

async function collectRolloutFiles(root) {
  const results = [];
  const years = await safeReaddir(root);
  for (const y of years) {
    if (!y.isDirectory()) continue;
    const yPath = joinPath(root, y.name);
    const months = await safeReaddir(yPath);
    for (const m of months) {
      if (!m.isDirectory()) continue;
      const mPath = joinPath(yPath, m.name);
      const days = await safeReaddir(mPath);
      for (const d of days) {
        if (!d.isDirectory()) continue;
        const dPath = joinPath(mPath, d.name);
        const files = await safeReaddir(dPath);
        for (const f of files) {
          if (f.isFile() && f.name.endsWith('.jsonl')) {
            results.push(joinPath(dPath, f.name));
          }
        }
      }
    }
  }
  return results;
}

async function parseRollout(filePath) {
  let title = '';
  let cwd = null;
  let messageCount = 0;
  let userTurns = 0;
  let startedAt = null;
  let endedAt = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let model = null;

  const { size, mtimeMs } = await readJsonlLines(filePath, (obj) => {
    const ts = toDateMs(obj.timestamp);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }

    if (obj.type === 'session_meta' && obj.payload) {
      if (!cwd && typeof obj.payload.cwd === 'string') cwd = obj.payload.cwd;
      if (!model && typeof obj.payload.model === 'string') model = obj.payload.model;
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

  if (messageCount === 0) return null;
  const { projectName, projectRoot } = resolveProjectAttribution([cwd]);
  const key = `${id}:${shortHash(filePath)}`;
  return {
    id: key,
    agent: id,
    agentName: displayName,
    title: title || `Codex 会话 ${key.slice(-6)}`,
    projectName,
    cwd: projectRoot || cwd || null,
    isSubagent: false,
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
}

export async function scan() {
  if (!pathExists(SESSIONS_ROOT)) {
    return { id, displayName, color, status: 'missing', rootDir: SESSIONS_ROOT, sessions: [] };
  }
  const files = await collectRolloutFiles(SESSIONS_ROOT);
  const sessions = [];
  for (const f of files) {
    const parsed = await parseRollout(f);
    if (parsed) sessions.push(parsed);
  }
  return {
    id,
    displayName,
    color,
    status: sessions.length > 0 ? 'ok' : 'empty',
    rootDir: SESSIONS_ROOT,
    sessions,
  };
}

export async function readMessages(session) {
  const messages = [];
  await readJsonlLines(session.sourcePath, (obj) => {
    if (obj.type !== 'response_item' || obj.payload?.type !== 'message') return;
    const role = obj.payload.role;
    if (role !== 'user' && role !== 'assistant') return;
    const text = extractTextFromContent(obj.payload.content);
    if (!text) return;
    messages.push({
      role,
      text,
      timestamp: toDateMs(obj.timestamp),
      model: null,
    });
  });
  return { messages };
}
