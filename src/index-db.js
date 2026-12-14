import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { scanAll, readSessionDetail } from './scanner.js';
import { HOME, joinPath } from './utils.js';

export const INDEX_DB_PATH = joinPath(HOME, '.agent-lens', 'index.db');
const MAX_BODY_CHARS = 180_000;

async function openIndexDb() {
  mkdirSync(dirname(INDEX_DB_PATH), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(INDEX_DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS sessions_meta (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      title TEXT NOT NULL,
      project_name TEXT NOT NULL,
      cwd TEXT,
      is_subagent INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER,
      ended_at INTEGER,
      message_count INTEGER NOT NULL DEFAULT 0,
      user_turns INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      source_path TEXT,
      fingerprint TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_bodies (
      session_id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(
      session_id UNINDEXED,
      title,
      project_name,
      body,
      tokenize='unicode61'
    );
  `);
  return db;
}

function makeFingerprint(s) {
  return `${s.sizeBytes || 0}:${s.endedAt || 0}:${s.messageCount || 0}:${s.projectName || ''}:${s.isSubagent ? 1 : 0}`;
}

function buildSnippet(text, query) {
  if (!text || !query) return '';
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx < 0) return text.slice(0, 140).replace(/\s+/g, ' ');
  const start = Math.max(0, idx - 50);
  const end = Math.min(text.length, idx + query.length + 90);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
}

function countOccurrences(text, query) {
  if (!text || !query) return 0;
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  let count = 0;
  let pos = 0;
  while ((pos = hay.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
    if (count >= 999) break;
  }
  return count;
}

/**
 * Incrementally sync all local sessions into ~/.agent-lens/index.db
 */
export async function syncIndex({ force = false, sessions = null } = {}) {
  const t0 = Date.now();
  const list = sessions || (await scanAll({ includeSubagents: true })).sessions;
  const db = await openIndexDb();

  try {
    const existing = new Map(
      db.prepare('SELECT id, fingerprint FROM sessions_meta').all().map((r) => [r.id, r.fingerprint])
    );

    const toIndex = [];
    const currentIds = new Set();
    let skipped = 0;

    for (const s of list) {
      currentIds.add(s.id);
      const fp = makeFingerprint(s);
      if (!force && existing.get(s.id) === fp) {
        skipped++;
      } else {
        toIndex.push({ session: s, fingerprint: fp });
      }
    }

    const toRemove = [...existing.keys()].filter((id) => !currentIds.has(id));

    const upsertMeta = db.prepare(`
      INSERT INTO sessions_meta (
        id, agent, agent_name, title, project_name, cwd, is_subagent,
        started_at, ended_at, message_count, user_turns, input_tokens, output_tokens,
        model, size_bytes, source_path, fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent=excluded.agent, agent_name=excluded.agent_name, title=excluded.title,
        project_name=excluded.project_name, cwd=excluded.cwd, is_subagent=excluded.is_subagent,
        started_at=excluded.started_at, ended_at=excluded.ended_at, message_count=excluded.message_count,
        user_turns=excluded.user_turns, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
        model=excluded.model, size_bytes=excluded.size_bytes, source_path=excluded.source_path,
        fingerprint=excluded.fingerprint
    `);
    const upsertBody = db.prepare(`
      INSERT INTO session_bodies (session_id, body) VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET body=excluded.body
    `);
    const delFts = db.prepare('DELETE FROM session_fts WHERE session_id = ?');
    const insFts = db.prepare('INSERT INTO session_fts (session_id, title, project_name, body) VALUES (?, ?, ?, ?)');
    const delMeta = db.prepare('DELETE FROM sessions_meta WHERE id = ?');
    const delBody = db.prepare('DELETE FROM session_bodies WHERE session_id = ?');

    // Read changed sessions in parallel batches
    const batchSize = 10;
    const prepared = [];
    for (let i = 0; i < toIndex.length; i += batchSize) {
      const slice = toIndex.slice(i, i + batchSize);
      const batchRes = await Promise.all(
        slice.map(async ({ session, fingerprint }) => {
          let body = '';
          try {
            const { messages } = await readSessionDetail(session);
            body = messages.map((m) => m.text || '').filter(Boolean).join('\n\n').slice(0, MAX_BODY_CHARS);
          } catch {}
          return { session, fingerprint, body };
        })
      );
      prepared.push(...batchRes);
    }

    db.exec('BEGIN');
    try {
      for (const id of toRemove) {
        delMeta.run(id);
        delBody.run(id);
        delFts.run(id);
      }
      for (const { session: s, fingerprint, body } of prepared) {
        upsertMeta.run(
          s.id,
          s.agent,
          s.agentName,
          s.title || '',
          s.projectName || '未归类',
          s.cwd || null,
          s.isSubagent ? 1 : 0,
          s.startedAt || null,
          s.endedAt || null,
          s.messageCount || 0,
          s.userTurns || 0,
          s.inputTokens || 0,
          s.outputTokens || 0,
          s.model || null,
          s.sizeBytes || 0,
          s.sourcePath || null,
          fingerprint
        );
        upsertBody.run(s.id, body);
        delFts.run(s.id);
        insFts.run(s.id, s.title || '', s.projectName || '', body);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return {
      dbPath: INDEX_DB_PATH,
      total: list.length,
      indexed: prepared.length,
      skipped,
      removed: toRemove.length,
      durationMs: Date.now() - t0,
    };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

function escapeFtsToken(q) {
  return `"${q.replace(/"/g, '""')}"`;
}

/**
 * Fast full-text search backed by SQLite FTS5 + CJK substring fallback
 */
export async function searchIndex({
  query,
  agent = null,
  project = null,
  sinceDays = null,
  includeSubagents = false,
  limit = 40,
} = {}) {
  const t0 = Date.now();
  const q = (query || '').trim();
  if (!q) return { query: q, matches: [], durationMs: 0 };

  const db = await openIndexDb();
  try {
    const where = [];
    const params = [];
    if (!includeSubagents) where.push('m.is_subagent = 0');
    if (agent) {
      where.push('m.agent = ?');
      params.push(agent);
    }
    if (project) {
      where.push('LOWER(m.project_name) = LOWER(?)');
      params.push(project);
    }
    if (sinceDays && sinceDays > 0) {
      where.push('COALESCE(m.ended_at, m.started_at, 0) >= ?');
      params.push(Date.now() - sinceDays * 86400000);
    }

    const whereSql = where.length ? `AND ${where.join(' AND ')}` : '';
    const hasCjk = /[\u4e00-\u9fff]/.test(q);
    let rows = [];

    // 1. Try FTS5 for non-CJK or space-separated queries
    if (!hasCjk) {
      try {
        const ftsSql = `
          SELECT m.*, b.body
          FROM session_fts f
          JOIN sessions_meta m ON m.id = f.session_id
          JOIN session_bodies b ON b.session_id = m.id
          WHERE session_fts MATCH ? ${whereSql}
          ORDER BY bm25(session_fts), COALESCE(m.ended_at, m.started_at, 0) DESC
          LIMIT ?
        `;
        rows = db.prepare(ftsSql).all(escapeFtsToken(q), ...params, limit * 2);
      } catch {}
    }

    // 2. Substring search (exact CJK support + fallback when FTS returns 0)
    if (rows.length === 0) {
      const subSql = `
        SELECT m.*, b.body
        FROM sessions_meta m
        JOIN session_bodies b ON b.session_id = m.id
        WHERE (
          instr(lower(m.title), lower(?)) > 0
          OR instr(lower(m.project_name), lower(?)) > 0
          OR instr(lower(b.body), lower(?)) > 0
        ) ${whereSql}
        ORDER BY COALESCE(m.ended_at, m.started_at, 0) DESC
        LIMIT ?
      `;
      rows = db.prepare(subSql).all(q, q, q, ...params, limit * 2);
    }

    const matches = rows.map((r) => {
      const titleHits = countOccurrences(r.title, q);
      const bodyHits = countOccurrences(r.body, q);
      const hitCount = Math.max(1, titleHits + bodyHits);
      const snippet = bodyHits > 0 ? buildSnippet(r.body, q) : r.title;
      return {
        id: r.id,
        agent: r.agent,
        agentName: r.agent_name,
        projectName: r.project_name,
        cwd: r.cwd,
        title: r.title,
        model: r.model,
        isSubagent: Boolean(r.is_subagent),
        startedAt: r.started_at,
        endedAt: r.ended_at,
        messageCount: r.message_count,
        hitCount,
        snippet,
      };
    });

    matches.sort((a, b) => b.hitCount - a.hitCount || (b.endedAt || 0) - (a.endedAt || 0));
    return {
      query: q,
      matches: matches.slice(0, limit),
      durationMs: Date.now() - t0,
    };
  } finally {
    try {
      db.close();
    } catch {}
  }
}
