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

export const id = 'claude-code';
export const displayName = 'Claude Code';
export const color = '#D97757';

const ROOT = joinPath(HOME, '.claude', 'projects');

async function parseSessionFile(filePath, projectDirName) {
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
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
    const ts = toDateMs(obj.timestamp ?? obj.ts);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }

    const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj;
    const role = msg.role || obj.type;
    if (role === 'user' || role === 'assistant') {
      messageCount++;
      if (role === 'user') {
        userTurns++;
        if (!title) {
          const text = extractTextFromContent(msg.content ?? obj.content ?? obj.text);
          const cleaned = cleanTitle(text);
          if (cleaned) title = cleaned;
        }
      } else if (role === 'assistant') {
        if (!model && typeof msg.model === 'string') model = msg.model;
        const usage = msg.usage || obj.usage;
        if (usage && typeof usage === 'object') {
          inputTokens += Number(usage.input_tokens || 0) + Number(usage.cache_read_input_tokens || 0);
          outputTokens += Number(usage.output_tokens || 0);
        }
      }
    }
  });

  if (messageCount === 0) return null;
  const { projectName, projectRoot } = resolveProjectAttribution([cwd, projectDirName]);
  const key = `${id}:${shortHash(filePath)}`;
  return {
    id: key,
    agent: id,
    agentName: displayName,
    title: title || `Claude 会话 ${key.slice(-6)}`,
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
  if (!pathExists(ROOT)) {
    return { id, displayName, color, status: 'missing', rootDir: ROOT, sessions: [] };
  }
  const projectDirs = await safeReaddir(ROOT);
  const sessions = [];

  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const projPath = joinPath(ROOT, dir.name);
    const files = await safeReaddir(projPath);
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.startsWith('agent-')) continue;
      const full = joinPath(projPath, f.name);
      const st = await safeLstat(full);
      if (!st || !st.isFile()) continue;
      const parsed = await parseSessionFile(full, dir.name);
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
    const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj;
    const role = msg.role || obj.type;
    if (role !== 'user' && role !== 'assistant') return;
    const text = extractTextFromContent(msg.content ?? obj.content ?? obj.text);
    if (!text) return;
    messages.push({
      role,
      text,
      timestamp: toDateMs(obj.timestamp ?? obj.ts),
      model: typeof msg.model === 'string' ? msg.model : null,
    });
  });
  return { messages };
}
