import {
  cleanTitle,
  extractTextFromContent,
  inferProjectName,
  joinPath,
  pathExists,
  readJsonlLines,
  safeLstat,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

async function collectJsonlFiles(dir, maxDepth = 3, depth = 0, out = []) {
  if (depth > maxDepth || out.length >= 1500) return out;
  const entries = await safeReaddir(dir, 500);
  for (const e of entries) {
    const full = joinPath(dir, e.name);
    if (e.isDirectory()) {
      await collectJsonlFiles(full, maxDepth, depth + 1, out);
    } else if (e.isFile() && e.name.endsWith('.jsonl') && !e.name.startsWith('agent-')) {
      out.push({ path: full, parentDir: dir.split(/[\\/]/).filter(Boolean).pop() || '' });
    }
  }
  return out;
}

async function parseGenericJsonl(filePath, parentDir, meta) {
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
    if (!cwd) {
      const c = obj.cwd ?? obj.workDir ?? obj.project ?? obj.workspace ?? obj.payload?.cwd;
      if (typeof c === 'string' && c) cwd = c;
    }
    const ts = toDateMs(obj.timestamp ?? obj.ts ?? obj.created_at ?? obj.createdAt ?? obj.time);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }
    if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string' && !title) {
      title = cleanTitle(obj.aiTitle);
    }

    const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;
    const role = String(msg.role || obj.role || obj.type || '').toLowerCase();
    const isUser = role === 'user' || role.startsWith('user.');
    const isAssistant = role === 'assistant' || role === 'model' || role.startsWith('assistant.') || role.startsWith('agent.');

    if (isUser || isAssistant) {
      messageCount++;
      if (isUser) {
        userTurns++;
        if (!title) {
          const text = extractTextFromContent(msg.content ?? obj.content ?? msg.text ?? obj.text ?? obj.prompt);
          const cleaned = cleanTitle(text);
          if (cleaned) title = cleaned;
        }
      } else if (isAssistant) {
        if (!model && typeof (msg.model || obj.model) === 'string') model = msg.model || obj.model;
        const usage = msg.usage || obj.usage;
        if (usage && typeof usage === 'object') {
          inputTokens += Number(usage.input_tokens || usage.prompt_tokens || 0);
          outputTokens += Number(usage.output_tokens || usage.completion_tokens || 0);
        }
      }
    }
  });

  if (messageCount === 0) return null;
  const key = `${meta.id}:${shortHash(filePath)}`;
  return {
    id: key,
    agent: meta.id,
    agentName: meta.displayName,
    title: title || `${meta.displayName} 会话 ${key.slice(-6)}`,
    projectName: inferProjectName(cwd || parentDir),
    cwd: cwd || null,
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

export function createJsonlAdapter({ id, displayName, color, category = 'CLI', paths, maxDepth = 3 }) {
  return {
    id,
    displayName,
    color,
    category,
    paths,
    async scan() {
      const existing = paths.filter(pathExists);
      if (existing.length === 0) {
        return { id, displayName, color, category, status: 'missing', rootDir: paths[0] || '', sessions: [] };
      }
      const sessions = [];
      const seen = new Set();
      for (const root of existing) {
        const st = await safeLstat(root);
        if (!st || !st.isDirectory()) continue;
        const files = await collectJsonlFiles(root, maxDepth);
        for (const f of files) {
          const parsed = await parseGenericJsonl(f.path, f.parentDir, { id, displayName });
          if (parsed && !seen.has(parsed.id)) {
            seen.add(parsed.id);
            sessions.push(parsed);
          }
        }
      }
      return {
        id,
        displayName,
        color,
        category,
        status: sessions.length > 0 ? 'ok' : 'empty',
        rootDir: existing[0],
        sessions,
      };
    },
    async readMessages(session) {
      const messages = [];
      await readJsonlLines(session.sourcePath, (obj) => {
        const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;
        const role = String(msg.role || obj.role || obj.type || '').toLowerCase();
        const isUser = role === 'user' || role.startsWith('user.');
        const isAssistant = role === 'assistant' || role === 'model' || role.startsWith('assistant.') || role.startsWith('agent.');
        if (!isUser && !isAssistant) return;
        const text = extractTextFromContent(msg.content ?? obj.content ?? msg.text ?? obj.text ?? obj.prompt);
        if (!text) return;
        messages.push({
          role: isUser ? 'user' : 'assistant',
          text,
          timestamp: toDateMs(obj.timestamp ?? obj.ts ?? obj.created_at ?? obj.createdAt),
          model: typeof (msg.model || obj.model) === 'string' ? msg.model || obj.model : null,
        });
      });
      return { messages };
    },
  };
}
