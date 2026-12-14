import { readFile } from 'node:fs/promises';
import {
  HOME,
  cleanTitle,
  extractTextFromContent,
  joinPath,
  pathExists,
  safeLstat,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'gemini-cli';
export const displayName = 'Gemini CLI';
export const color = '#4285F4';
export const category = 'CLI';

const ROOT = joinPath(HOME, '.gemini', 'tmp');
export const paths = [ROOT];

export async function scan() {
  if (!pathExists(ROOT)) {
    return { id, displayName, color, category, status: 'missing', rootDir: ROOT, sessions: [] };
  }
  const projectHashes = await safeReaddir(ROOT, 300);
  const sessions = [];

  for (const h of projectHashes) {
    if (!h.isDirectory()) continue;
    const chatsDir = joinPath(ROOT, h.name, 'chats');
    if (!pathExists(chatsDir)) continue;
    const files = await safeReaddir(chatsDir, 300);
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const full = joinPath(chatsDir, f.name);
      const st = await safeLstat(full);
      if (!st || st.size === 0 || st.size > 16 * 1024 * 1024) continue;
      try {
        const data = JSON.parse(await readFile(full, 'utf8'));
        const msgs = Array.isArray(data.messages) ? data.messages : [];
        if (msgs.length === 0) continue;
        const firstUser = msgs.find((m) => m.type === 'user' || m.role === 'user');
        const title = cleanTitle(extractTextFromContent(firstUser?.content ?? firstUser?.text));
        let inputTokens = 0;
        let outputTokens = 0;
        for (const m of msgs) {
          if (m.tokens && typeof m.tokens === 'object') {
            inputTokens += Number(m.tokens.input || 0);
            outputTokens += Number(m.tokens.output || 0);
          }
        }
        sessions.push({
          id: `${id}:${shortHash(full)}`,
          agent: id,
          agentName: displayName,
          title: title || `Gemini CLI ${f.name.slice(0, 12)}`,
          projectName: `gemini-${h.name.slice(0, 8)}`,
          cwd: null,
          startedAt: toDateMs(data.startTime) || st.mtimeMs,
          endedAt: toDateMs(data.lastUpdated) || st.mtimeMs,
          messageCount: msgs.length,
          userTurns: msgs.filter((m) => m.type === 'user' || m.role === 'user').length,
          inputTokens,
          outputTokens,
          model: msgs.find((m) => m.model)?.model || null,
          sizeBytes: st.size,
          sourcePath: full,
        });
      } catch {}
    }
  }

  return {
    id,
    displayName,
    color,
    category,
    status: sessions.length > 0 ? 'ok' : 'empty',
    rootDir: ROOT,
    sessions,
  };
}

export async function readMessages(session) {
  try {
    const data = JSON.parse(await readFile(session.sourcePath, 'utf8'));
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    return {
      messages: msgs
        .map((m) => ({
          role: m.type === 'user' || m.role === 'user' ? 'user' : 'assistant',
          text: extractTextFromContent(m.content ?? m.text),
          timestamp: toDateMs(m.timestamp),
          model: m.model || null,
        }))
        .filter((m) => m.text),
    };
  } catch {
    return { messages: [] };
  }
}
