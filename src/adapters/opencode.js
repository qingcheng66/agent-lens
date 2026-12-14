import {
  HOME,
  cleanTitle,
  joinPath,
  pathExists,
  resolveProjectAttribution,
  safeLstat,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'opencode';
export const displayName = 'OpenCode';
export const color = '#A855F7';

const DB_PATH = joinPath(HOME, '.local', 'share', 'opencode', 'opencode.db');

async function openReadOnlyDb() {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(DB_PATH, { readOnly: true });
}

export async function scan() {
  if (!pathExists(DB_PATH)) {
    return { id, displayName, color, status: 'missing', rootDir: DB_PATH, sessions: [] };
  }
  const st = await safeLstat(DB_PATH);
  if (!st || !st.isFile()) {
    return { id, displayName, color, status: 'missing', rootDir: DB_PATH, sessions: [] };
  }

  let db;
  try {
    db = await openReadOnlyDb();
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
    );

    const projectMap = new Map();
    if (tables.has('project')) {
      for (const p of db.prepare('SELECT id, name, worktree FROM project').all()) {
        projectMap.set(p.id, { name: p.name, worktree: p.worktree });
      }
    }

    // Count messages per session
    const msgCountMap = new Map();
    if (tables.has('message')) {
      for (const r of db.prepare('SELECT session_id, COUNT(*) as cnt FROM message GROUP BY session_id').all()) {
        msgCountMap.set(r.session_id, (msgCountMap.get(r.session_id) || 0) + Number(r.cnt || 0));
      }
    }
    if (tables.has('session_message')) {
      for (const r of db.prepare('SELECT session_id, COUNT(*) as cnt FROM session_message GROUP BY session_id').all()) {
        msgCountMap.set(r.session_id, Math.max(msgCountMap.get(r.session_id) || 0, Number(r.cnt || 0)));
      }
    }

    const byNativeId = new Map();
    for (const tbl of ['session', 'session_v2']) {
      if (!tables.has(tbl)) continue;
      const rows = db
        .prepare(
          `SELECT id, project_id, parent_id, directory, path, title, model, tokens_input, tokens_output, tokens_cache_read, time_created, time_updated FROM ${tbl}`
        )
        .all();
      for (const r of rows) {
        if (!r.id) continue;
        byNativeId.set(r.id, { ...r, _table: tbl });
      }
    }

    const sessions = [];
    for (const r of byNativeId.values()) {
      const proj = projectMap.get(r.project_id);
      const rawCwd = r.directory || r.path || proj?.worktree || null;
      const resolved = resolveProjectAttribution([rawCwd, proj?.worktree]);
      const projectName = proj?.name || resolved.projectName;
      const cwd = resolved.projectRoot || rawCwd;
      const msgCount = msgCountMap.get(r.id) || 0;
      const inputTokens = Number(r.tokens_input || 0) + Number(r.tokens_cache_read || 0);
      const outputTokens = Number(r.tokens_output || 0);
      const startedAt = toDateMs(r.time_created);
      const endedAt = toDateMs(r.time_updated) || startedAt;

      sessions.push({
        id: `${id}:${shortHash(r.id)}`,
        nativeId: r.id,
        agent: id,
        agentName: displayName,
        title: cleanTitle(r.title) || `OpenCode 会话 ${String(r.id).slice(0, 8)}`,
        projectName,
        cwd,
        isSubagent: Boolean(r.parent_id),
        startedAt,
        endedAt,
        messageCount: msgCount,
        userTurns: Math.ceil(msgCount / 2),
        inputTokens,
        outputTokens,
        model: r.model || null,
        sizeBytes: 0,
        sourcePath: `${DB_PATH}#${r.id}`,
      });
    }

    return {
      id,
      displayName,
      color,
      status: sessions.length > 0 ? 'ok' : 'empty',
      rootDir: DB_PATH,
      sessions,
    };
  } catch (err) {
    return {
      id,
      displayName,
      color,
      status: 'error',
      rootDir: DB_PATH,
      sessions: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export async function readMessages(session) {
  if (!session.nativeId || !pathExists(DB_PATH)) return { messages: [] };
  let db;
  try {
    db = await openReadOnlyDb();
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
    );
    const messages = [];

    if (tables.has('message') && tables.has('part')) {
      const msgRows = db
        .prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC')
        .all(session.nativeId);
      const partStmt = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC');
      for (const m of msgRows) {
        let meta = {};
        try {
          meta = JSON.parse(m.data || '{}');
        } catch {}
        const role = meta.role === 'user' ? 'user' : 'assistant';
        const parts = partStmt.all(m.id);
        const texts = [];
        for (const p of parts) {
          try {
            const pd = JSON.parse(p.data || '{}');
            if (pd.type === 'text' && typeof pd.text === 'string' && pd.text.trim()) {
              texts.push(pd.text.trim());
            }
          } catch {}
        }
        if (texts.length > 0) {
          messages.push({
            role,
            text: texts.join('\n'),
            timestamp: toDateMs(m.time_created),
            model: meta.modelID || meta.model || null,
          });
        }
      }
    }

    if (messages.length === 0 && tables.has('session_message') && tables.has('session_part')) {
      const msgRows = db
        .prepare('SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC')
        .all(session.nativeId);
      const partStmt = db.prepare('SELECT type, data FROM session_part WHERE message_id = ? ORDER BY ordinal ASC');
      for (const m of msgRows) {
        const role = m.type === 'user' ? 'user' : 'assistant';
        const parts = partStmt.all(m.id);
        const texts = [];
        for (const p of parts) {
          try {
            const pd = JSON.parse(p.data || '{}');
            if (typeof pd.text === 'string' && pd.text.trim()) texts.push(pd.text.trim());
          } catch {}
        }
        if (texts.length > 0) {
          messages.push({
            role,
            text: texts.join('\n'),
            timestamp: toDateMs(m.time_created),
            model: null,
          });
        }
      }
    }

    return { messages };
  } catch {
    return { messages: [] };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
