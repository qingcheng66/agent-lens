import { basename } from 'node:path';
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

const CLAUDE_HOME = joinPath(HOME, '.claude');
const ROOT = joinPath(CLAUDE_HOME, 'projects');
const HISTORY_FILE = joinPath(CLAUDE_HOME, 'history.jsonl');

const fileParseCache = new Map(); // filePath -> { size, mtimeMs, parsed }

async function parseSessionFile(filePath, projectDirName, isSubagent = false) {
  const st = await safeLstat(filePath);
  if (!st || !st.isFile()) return null;
  const cached = fileParseCache.get(filePath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.parsed;
  }

  let title = '';
  let aiTitle = '';
  let cwd = null;
  let sessionId = basename(filePath, '.jsonl');
  let messageCount = 0;
  let userTurns = 0;
  let startedAt = null;
  let endedAt = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let model = null;

  const { size, mtimeMs } = await readJsonlLines(filePath, (obj) => {
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
    if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    const ts = toDateMs(obj.timestamp ?? obj.ts);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!endedAt || ts > endedAt) endedAt = ts;
    }

    if (obj.type === 'ai-title') {
      const t = obj.aiTitle || obj.title || obj.summary;
      if (typeof t === 'string' && t.trim()) aiTitle = t.trim();
      return;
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

  if (messageCount === 0) {
    fileParseCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed: null });
    return null;
  }

  const { projectName, projectRoot } = resolveProjectAttribution([cwd, projectDirName]);
  const key = `${id}:${shortHash(filePath)}`;
  const finalTitle = title || cleanTitle(aiTitle) || (isSubagent ? `Claude 子任务 ${key.slice(-6)}` : `Claude 会话 ${key.slice(-6)}`);
  const parsed = {
    id: key,
    sessionId,
    agent: id,
    agentName: displayName,
    title: finalTitle,
    projectName,
    cwd: projectRoot || cwd || null,
    isSubagent,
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
  fileParseCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed });
  return parsed;
}

async function scanHistoryFallback(existingSessionIds) {
  if (!pathExists(HISTORY_FILE)) return [];
  const groups = new Map();
  await readJsonlLines(HISTORY_FILE, (obj) => {
    const sid = obj.sessionId;
    if (!sid || existingSessionIds.has(sid)) return;
    const ts = toDateMs(obj.timestamp);
    const display = typeof obj.display === 'string' ? obj.display.trim() : '';
    const project = typeof obj.project === 'string' ? obj.project : null;
    let g = groups.get(sid);
    if (!g) {
      g = {
        sessionId: sid,
        project,
        startedAt: ts,
        endedAt: ts,
        prompts: [],
        title: '',
      };
      groups.set(sid, g);
    }
    if (ts) {
      if (!g.startedAt || ts < g.startedAt) g.startedAt = ts;
      if (!g.endedAt || ts > g.endedAt) g.endedAt = ts;
    }
    if (!g.project && project) g.project = project;
    if (display) {
      g.prompts.push({ text: display, ts });
      if (!g.title && !/^\/(?:model|effort|compact|autocompact|clear|exit|skills|help)\b/i.test(display)) {
        const cleaned = cleanTitle(display);
        if (cleaned) g.title = cleaned;
      }
    }
  });

  const results = [];
  for (const g of groups.values()) {
    if (g.prompts.length === 0) continue;
    // Skip sessions that only contain a single slash command like "/model"
    const hasSubstantive = g.prompts.some((p) => !/^\/[a-z-]+(?:\s+\S+)?$/i.test(p.text));
    if (!hasSubstantive && g.prompts.length <= 2) continue;

    const { projectName, projectRoot } = resolveProjectAttribution([g.project]);
    const key = `${id}:${shortHash(`history:${g.sessionId}`)}`;
    results.push({
      id: key,
      agent: id,
      agentName: displayName,
      title: `${g.title || cleanTitle(g.prompts[0].text) || `Claude 历史会话 ${g.sessionId.slice(0, 8)}`}（历史索引）`,
      projectName,
      cwd: projectRoot || g.project || null,
      isSubagent: false,
      startedAt: g.startedAt || null,
      endedAt: g.endedAt || g.startedAt || null,
      messageCount: g.prompts.length,
      userTurns: g.prompts.length,
      inputTokens: 0,
      outputTokens: 0,
      model: null,
      sizeBytes: g.prompts.reduce((sum, p) => sum + Buffer.byteLength(p.text, 'utf8'), 0),
      sourcePath: `claude-history:${HISTORY_FILE}#${g.sessionId}`,
    });
  }
  return results;
}

export async function scan() {
  if (!pathExists(ROOT) && !pathExists(HISTORY_FILE)) {
    return { id, displayName, color, status: 'missing', rootDir: ROOT, sessions: [] };
  }

  const sessions = [];
  const seenSessionIds = new Set();

  if (pathExists(ROOT)) {
    const projectDirs = await safeReaddir(ROOT);
    for (const dir of projectDirs) {
      if (!dir.isDirectory()) continue;
      const projPath = joinPath(ROOT, dir.name);
      const entries = await safeReaddir(projPath);

      for (const entry of entries) {
        const full = joinPath(projPath, entry.name);
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const isSub = entry.name.startsWith('agent-');
          const parsed = await parseSessionFile(full, dir.name, isSub);
          if (parsed) {
            if (parsed.sessionId) seenSessionIds.add(parsed.sessionId);
            seenSessionIds.add(basename(entry.name, '.jsonl'));
            const { sessionId: _sid, ...rest } = parsed;
            sessions.push(rest);
          }
        } else if (entry.isDirectory()) {
          // Scan <sessionId>/subagents/agent-*.jsonl
          const subDir = joinPath(full, 'subagents');
          if (pathExists(subDir)) {
            const subFiles = await safeReaddir(subDir);
            for (const sf of subFiles) {
              if (!sf.isFile() || !sf.name.endsWith('.jsonl')) continue;
              const parsed = await parseSessionFile(joinPath(subDir, sf.name), dir.name, true);
              if (parsed) {
                const { sessionId: _sid, ...rest } = parsed;
                sessions.push(rest);
              }
            }
          }
        }
      }
    }
  }

  // Recover older sessions cleaned up by Claude Code's 30-day retention from history.jsonl
  const archivedFromHistory = await scanHistoryFallback(seenSessionIds);
  sessions.push(...archivedFromHistory);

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
  if (typeof session.sourcePath === 'string' && session.sourcePath.startsWith('claude-history:')) {
    const hashIdx = session.sourcePath.lastIndexOf('#');
    const sid = hashIdx !== -1 ? session.sourcePath.slice(hashIdx + 1) : '';
    const messages = [
      {
        role: 'assistant',
        text: '说明：该会话的原始 `.jsonl` 已被 Claude Code 默认 30 天自动清理机制移除，以下为 `~/.claude/history.jsonl` 中留存的用户提问轨迹（如需长期保留完整记录，可在 `~/.claude/settings.json` 中设置 `"cleanupPeriodDays": 3650`）。',
        timestamp: session.startedAt || null,
        model: null,
      },
    ];
    if (sid && pathExists(HISTORY_FILE)) {
      await readJsonlLines(HISTORY_FILE, (obj) => {
        if (obj.sessionId !== sid) return;
        const text = typeof obj.display === 'string' ? obj.display.trim() : '';
        if (!text) return;
        messages.push({
          role: 'user',
          text,
          timestamp: toDateMs(obj.timestamp),
          model: null,
        });
      });
    }
    return { messages };
  }

  const messages = [];
  await readJsonlLines(session.sourcePath, (obj) => {
    const msg = obj.message && typeof obj.message === 'object' ? obj.message : obj;
    const role = msg.role || obj.type;
    if (role !== 'user' && role !== 'assistant') return;
    const text = extractTextFromContent(msg.content ?? obj.content ?? obj.text, { includeTools: role === 'assistant' });
    if (!text) return;
    // Merge consecutive pure tool-call summaries to keep timeline readable
    if (
      role === 'assistant' &&
      text.startsWith('[调用工具:') &&
      messages.length > 0 &&
      messages[messages.length - 1].role === 'assistant' &&
      messages[messages.length - 1].text.startsWith('[调用工具:')
    ) {
      messages[messages.length - 1].text += `\n${text}`;
      return;
    }
    messages.push({
      role,
      text,
      timestamp: toDateMs(obj.timestamp ?? obj.ts),
      model: typeof msg.model === 'string' ? msg.model : null,
    });
  });
  return { messages };
}
