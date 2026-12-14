import {
  HOME,
  cleanTitle,
  isIgnoredSystemPath,
  joinPath,
  pathExists,
  readJsonlLines,
  resolveProjectAttribution,
  safeReaddir,
  shortHash,
  toDateMs,
} from '../utils.js';

export const id = 'antigravity';
export const displayName = 'Antigravity';
export const color = '#4F8BFF';

const ROOT = joinPath(HOME, '.gemini', 'antigravity', 'brain');
const PATH_REGEX = /\/(?:Users|home)\/[^\s"'<>`)\]},;]+/g;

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

async function parseTranscript(filePath, convId) {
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

      // Inspect tool_calls arguments for accurate workspace/file path evidence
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

  if (messageCount === 0) return null;

  const isSubagent = userTurns === 0;
  const { projectName, projectRoot } = resolveProjectAttribution(candidatePaths);
  const key = `${id}:${shortHash(convId)}`;

  return {
    id: key,
    agent: id,
    agentName: displayName,
    title: title || (isSubagent ? `Antigravity 子任务 ${convId.slice(0, 8)}` : `Antigravity 对话 ${convId.slice(0, 8)}`),
    projectName,
    cwd: projectRoot || null,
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
}

export async function scan() {
  if (!pathExists(ROOT)) {
    return { id, displayName, color, status: 'missing', rootDir: ROOT, sessions: [] };
  }
  const convDirs = await safeReaddir(ROOT);
  const sessions = [];

  for (const dir of convDirs) {
    if (!dir.isDirectory()) continue;
    const transcript = joinPath(ROOT, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!pathExists(transcript)) continue;
    const parsed = await parseTranscript(transcript, dir.name);
    if (parsed) sessions.push(parsed);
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
    if (obj.type === 'USER_INPUT') {
      const text = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (!text) return;
      messages.push({
        role: 'user',
        text: text.replace(/^<USER_REQUEST>\s*/i, '').replace(/<\/USER_REQUEST>[\s\S]*$/i, '').trim() || text,
        timestamp: toDateMs(obj.created_at ?? obj.timestamp),
        model: null,
      });
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const text = typeof obj.response === 'string'
        ? obj.response.trim()
        : typeof obj.content === 'string'
          ? obj.content.trim()
          : '';
      if (!text) return;
      messages.push({
        role: 'assistant',
        text,
        timestamp: toDateMs(obj.created_at ?? obj.timestamp),
        model: typeof obj.model === 'string' ? obj.model : null,
      });
    }
  });
  return { messages };
}
