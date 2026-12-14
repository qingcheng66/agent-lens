import { readFile } from 'node:fs/promises';
import {
  HOME,
  cleanTitle,
  extractTextFromContent,
  inferProjectName,
  joinPath,
  pathExists,
  safeLstat,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export function appSupportDir(appName, ...rest) {
  if (process.platform === 'darwin') {
    return joinPath(HOME, 'Library', 'Application Support', appName, ...rest);
  }
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || joinPath(HOME, 'AppData', 'Roaming');
    return joinPath(base, appName, ...rest);
  }
  const base = process.env.XDG_CONFIG_HOME || joinPath(HOME, '.config');
  return joinPath(base, appName, ...rest);
}

/**
 * VS Code Copilot Chat: <AppSupport>/Code/User/workspaceStorage/<hash>/chatSessions/*.json
 */
export function createVsCodeCopilotAdapter() {
  const id = 'vscode-copilot';
  const displayName = 'VS Code Copilot';
  const color = '#38BDF8';
  const category = 'IDE';
  const wsRoot = appSupportDir('Code', 'User', 'workspaceStorage');

  return {
    id,
    displayName,
    color,
    category,
    paths: [wsRoot],
    async scan() {
      if (!pathExists(wsRoot)) {
        return { id, displayName, color, category, status: 'missing', rootDir: wsRoot, sessions: [] };
      }
      const dirs = await safeReaddir(wsRoot, 500);
      const sessions = [];
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const chatDir = joinPath(wsRoot, d.name, 'chatSessions');
        if (!pathExists(chatDir)) continue;
        let cwd = null;
        try {
          const wsJson = JSON.parse(await readFile(joinPath(wsRoot, d.name, 'workspace.json'), 'utf8'));
          if (typeof wsJson.folder === 'string') {
            cwd = decodeURIComponent(wsJson.folder.replace(/^file:\/\//, ''));
          }
        } catch {}

        const files = await safeReaddir(chatDir, 200);
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith('.json')) continue;
          const full = joinPath(chatDir, f.name);
          const st = await safeLstat(full);
          if (!st || st.size === 0 || st.size > 16 * 1024 * 1024) continue;
          try {
            const data = JSON.parse(await readFile(full, 'utf8'));
            const reqs = Array.isArray(data.requests) ? data.requests : [];
            if (reqs.length === 0) continue;
            const firstText = reqs[0]?.message?.text || reqs[0]?.message?.parts?.[0]?.text || '';
            const startedAt = toDateMs(data.creationDate) || st.mtimeMs;
            const endedAt = toDateMs(data.lastMessageDate) || st.mtimeMs;
            sessions.push({
              id: `${id}:${shortHash(full)}`,
              agent: id,
              agentName: displayName,
              title: cleanTitle(data.customTitle || firstText) || `Copilot Chat ${f.name.slice(0, 8)}`,
              projectName: inferProjectName(cwd),
              cwd,
              startedAt,
              endedAt,
              messageCount: reqs.length * 2,
              userTurns: reqs.length,
              inputTokens: 0,
              outputTokens: 0,
              model: null,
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
        rootDir: wsRoot,
        sessions,
      };
    },
    async readMessages(session) {
      try {
        const data = JSON.parse(await readFile(session.sourcePath, 'utf8'));
        const reqs = Array.isArray(data.requests) ? data.requests : [];
        const messages = [];
        for (const r of reqs) {
          const uText = r?.message?.text || (Array.isArray(r?.message?.parts) ? r.message.parts.map((p) => p?.text || '').join('\n') : '');
          if (uText.trim()) messages.push({ role: 'user', text: uText.trim(), timestamp: toDateMs(r.timestamp), model: null });
          const respParts = Array.isArray(r?.response) ? r.response : [];
          const aText = respParts.map((p) => (typeof p?.value === 'string' ? p.value : '')).filter(Boolean).join('\n').trim();
          if (aText) messages.push({ role: 'assistant', text: aText, timestamp: toDateMs(r.timestamp), model: null });
        }
        return { messages };
      } catch {
        return { messages: [] };
      }
    },
  };
}

/**
 * Cursor / TRAE SQLite state.vscdb composer sessions (read-only via built-in node:sqlite)
 */
export function createCursorLikeAdapter({ id, displayName, color, appName }) {
  const category = 'IDE';
  const dbPath = appSupportDir(appName, 'User', 'globalStorage', 'state.vscdb');

  return {
    id,
    displayName,
    color,
    category,
    paths: [dbPath],
    async scan() {
      if (!pathExists(dbPath)) {
        return { id, displayName, color, category, status: 'missing', rootDir: dbPath, sessions: [] };
      }
      let db;
      try {
        const { DatabaseSync } = await import('node:sqlite');
        db = new DatabaseSync(dbPath, { readOnly: true });
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
        const sessions = [];

        if (tables.has('cursorDiskKV')) {
          const rows = db
            .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT 500")
            .all();
          for (const row of rows) {
            try {
              const obj = JSON.parse(typeof row.value === 'string' ? row.value : Buffer.from(row.value).toString('utf8'));
              const conv = Array.isArray(obj.conversation) ? obj.conversation : Array.isArray(obj.fullConversationHeadersOnly) ? obj.fullConversationHeadersOnly : [];
              if (conv.length === 0 && !obj.name) continue;
              const startedAt = toDateMs(obj.createdAt);
              const endedAt = toDateMs(obj.lastUpdatedAt) || startedAt;
              sessions.push({
                id: `${id}:${shortHash(row.key)}`,
                nativeKey: row.key,
                agent: id,
                agentName: displayName,
                title: cleanTitle(obj.name || obj.text) || `${displayName} 会话 ${row.key.slice(-8)}`,
                projectName: inferProjectName(obj.workspaceUri || obj.cwd),
                cwd: obj.cwd || null,
                startedAt,
                endedAt,
                messageCount: conv.length || 1,
                userTurns: Math.max(1, Math.ceil(conv.length / 2)),
                inputTokens: 0,
                outputTokens: 0,
                model: null,
                sizeBytes: typeof row.value === 'string' ? Buffer.byteLength(row.value) : 0,
                sourcePath: `${dbPath}#${row.key}`,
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
          rootDir: dbPath,
          sessions,
        };
      } catch (err) {
        return {
          id,
          displayName,
          color,
          category,
          status: 'error',
          rootDir: dbPath,
          sessions: [],
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        try {
          db?.close();
        } catch {}
      }
    },
    async readMessages(session) {
      if (!session.nativeKey || !pathExists(dbPath)) return { messages: [] };
      let db;
      try {
        const { DatabaseSync } = await import('node:sqlite');
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(session.nativeKey);
        if (!row) return { messages: [] };
        const obj = JSON.parse(typeof row.value === 'string' ? row.value : Buffer.from(row.value).toString('utf8'));
        const conv = Array.isArray(obj.conversation) ? obj.conversation : [];
        const messages = [];
        for (const m of conv) {
          const role = m.type === 1 || m.role === 'user' ? 'user' : 'assistant';
          const text = extractTextFromContent(m.text || m.richText || m.content);
          if (text) messages.push({ role, text, timestamp: toDateMs(m.timestamp || m.createdAt), model: null });
        }
        return { messages };
      } catch {
        return { messages: [] };
      } finally {
        try {
          db?.close();
        } catch {}
      }
    },
  };
}

/**
 * Cline / Roo Code VS Code extension tasks (api_conversation_history.json)
 */
export function createClineFamilyAdapter({ id, displayName, color, extensionId }) {
  const category = 'IDE 插件';
  const tasksDir = appSupportDir('Code', 'User', 'globalStorage', extensionId, 'tasks');

  return {
    id,
    displayName,
    color,
    category,
    paths: [tasksDir],
    async scan() {
      if (!pathExists(tasksDir)) {
        return { id, displayName, color, category, status: 'missing', rootDir: tasksDir, sessions: [] };
      }
      const dirs = await safeReaddir(tasksDir, 500);
      const sessions = [];
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const histFile = joinPath(tasksDir, d.name, 'api_conversation_history.json');
        const st = await safeLstat(histFile);
        if (!st || !st.isFile() || st.size === 0 || st.size > 16 * 1024 * 1024) continue;
        try {
          const arr = JSON.parse(await readFile(histFile, 'utf8'));
          if (!Array.isArray(arr) || arr.length === 0) continue;
          const firstUser = arr.find((m) => m.role === 'user');
          const title = cleanTitle(extractTextFromContent(firstUser?.content));
          const startedAt = Number(d.name) > 1e12 ? Number(d.name) : st.mtimeMs;
          sessions.push({
            id: `${id}:${shortHash(histFile)}`,
            agent: id,
            agentName: displayName,
            title: title || `${displayName} 任务 ${d.name.slice(-6)}`,
            projectName: 'VS Code',
            cwd: null,
            startedAt,
            endedAt: st.mtimeMs,
            messageCount: arr.length,
            userTurns: arr.filter((m) => m.role === 'user').length,
            inputTokens: 0,
            outputTokens: 0,
            model: null,
            sizeBytes: st.size,
            sourcePath: histFile,
          });
        } catch {}
      }
      return {
        id,
        displayName,
        color,
        category,
        status: sessions.length > 0 ? 'ok' : 'empty',
        rootDir: tasksDir,
        sessions,
      };
    },
    async readMessages(session) {
      try {
        const arr = JSON.parse(await readFile(session.sourcePath, 'utf8'));
        if (!Array.isArray(arr)) return { messages: [] };
        return {
          messages: arr
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .map((m) => ({
              role: m.role,
              text: extractTextFromContent(m.content),
              timestamp: null,
              model: null,
            }))
            .filter((m) => m.text),
        };
      } catch {
        return { messages: [] };
      }
    },
  };
}
