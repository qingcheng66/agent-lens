import {
  HOME,
  cleanTitle,
  extractTextFromContent,
  inferProjectName,
  joinPath,
  pathExists,
  readJsonlLines,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'copilot';
export const displayName = 'Copilot CLI';
export const color = '#F59E0B';

const ROOT = joinPath(HOME, '.copilot', 'session-state');

async function parseEventsFile(filePath, sessionDirName) {
  let title = '';
  let cwd = null;
  let messageCount = 0;
  let userTurns = 0;
  let startedAt = null;
  let endedAt = null;

  const { size, mtimeMs } = await readJsonlLines(filePath, (obj) => {
    const ts = toDateMs(obj.timestamp ?? obj.ts ?? obj.createdAt);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }
    if (!cwd) {
      const c = obj.cwd ?? obj.data?.cwd ?? obj.workspace;
      if (typeof c === 'string' && c) cwd = c;
    }
    const type = String(obj.type || '');
    const isUser = /^user\./.test(type) || obj.role === 'user';
    const isAssistant = /^(assistant|agent|model)\./.test(type) || obj.role === 'assistant';
    if (isUser || isAssistant) {
      messageCount++;
      if (isUser) {
        userTurns++;
        if (!title) {
          const text = extractTextFromContent(obj.data?.content ?? obj.content ?? obj.text ?? obj.message);
          const cleaned = cleanTitle(text);
          if (cleaned) title = cleaned;
        }
      }
    }
  });

  if (messageCount === 0) return null;
  const key = `${id}:${shortHash(filePath)}`;
  return {
    id: key,
    agent: id,
    agentName: displayName,
    title: title || `Copilot 会话 ${sessionDirName.slice(0, 8)}`,
    projectName: inferProjectName(cwd),
    cwd: cwd || null,
    startedAt: startedAt || mtimeMs || null,
    endedAt: endedAt || mtimeMs || null,
    messageCount,
    userTurns,
    inputTokens: 0,
    outputTokens: 0,
    model: null,
    sizeBytes: size,
    sourcePath: filePath,
  };
}

export async function scan() {
  if (!pathExists(ROOT)) {
    return { id, displayName, color, status: 'missing', rootDir: ROOT, sessions: [] };
  }
  const entries = await safeReaddir(ROOT);
  const sessions = [];

  for (const e of entries) {
    if (e.isDirectory()) {
      const subPath = joinPath(ROOT, e.name);
      const subFiles = await safeReaddir(subPath);
      for (const f of subFiles) {
        if (f.isFile() && f.name.endsWith('.jsonl')) {
          const parsed = await parseEventsFile(joinPath(subPath, f.name), e.name);
          if (parsed) sessions.push(parsed);
        }
      }
    } else if (e.isFile() && e.name.endsWith('.jsonl')) {
      const parsed = await parseEventsFile(joinPath(ROOT, e.name), e.name);
      if (parsed) sessions.push(parsed);
    }
  }

  return {
    id,
    displayName,
    color,
    status: sessions.length > 0 ? 'ok' : 'empty',
    rootDir: ROOT,
    sessions,
  };
}

export async function readMessages(session) {
  const messages = [];
  await readJsonlLines(session.sourcePath, (obj) => {
    const type = String(obj.type || '');
    const isUser = /^user\./.test(type) || obj.role === 'user';
    const isAssistant = /^(assistant|agent|model)\./.test(type) || obj.role === 'assistant';
    if (!isUser && !isAssistant) return;
    const text = extractTextFromContent(obj.data?.content ?? obj.content ?? obj.text ?? obj.message);
    if (!text) return;
    messages.push({
      role: isUser ? 'user' : 'assistant',
      text,
      timestamp: toDateMs(obj.timestamp ?? obj.ts ?? obj.createdAt),
      model: null,
    });
  });
  return { messages };
}
