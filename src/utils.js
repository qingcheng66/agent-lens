import { createReadStream, existsSync, statSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { createZstdDecompress } from 'node:zlib';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export const HOME = homedir();
export const MAX_FILE_BYTES = Number.POSITIVE_INFINITY; // stream full jsonl without silent truncation
export const MAX_LINE_BYTES = 16 * 1024 * 1024; // 16 MB per line safety cap

export function shortHash(input) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, 14);
}

export async function safeLstat(filePath) {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) return null;
    return st;
  } catch {
    return null;
  }
}

export async function safeReaddir(dirPath, limit = 2000) {
  const st = await safeLstat(dirPath);
  if (!st || !st.isDirectory()) return [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries.filter((e) => !e.isSymbolicLink()).slice(0, limit);
  } catch {
    return [];
  }
}

export async function readJsonlLines(filePath, onObject, maxBytes = MAX_FILE_BYTES) {
  const st = await safeLstat(filePath);
  if (!st || !st.isFile() || st.size === 0) return { size: 0, mtimeMs: st?.mtimeMs || 0, truncated: false };
  const isZst = filePath.endsWith('.zst');
  let readBytes = 0;
  let truncated = Number.isFinite(maxBytes) && !isZst && st.size > maxBytes;
  await new Promise((resolvePromise, reject) => {
    const rawStream = createReadStream(filePath);
    let inputStream = rawStream;
    if (isZst && typeof createZstdDecompress === 'function') {
      const zst = createZstdDecompress();
      rawStream.on('error', reject);
      zst.on('error', reject);
      inputStream = rawStream.pipe(zst);
    } else {
      rawStream.setEncoding('utf8');
    }
    const rl = createInterface({
      input: inputStream,
      crlfDelay: Infinity,
    });
    rl.on('line', (line) => {
      const len = Buffer.byteLength(line, 'utf8');
      readBytes += len + 1;
      if (readBytes > maxBytes) {
        truncated = true;
        rl.close();
        rawStream.destroy();
        return;
      }
      if (!line.trim() || len > MAX_LINE_BYTES) return;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') onObject(obj);
      } catch {
        // skip malformed lines
      }
    });
    rl.on('close', resolvePromise);
    rl.on('error', reject);
  }).catch(() => {});
  return { size: st.size, mtimeMs: st.mtimeMs, truncated };
}

export function cleanTitle(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  // Strip Codex IDE attachment preamble ("# Files mentioned by the user: ... ## My request:")
  const myReqIdx = s.indexOf('## My request:');
  if (myReqIdx !== -1) {
    s = s.slice(myReqIdx + '## My request:'.length).trim();
  }
  // Strip common XML / system wrappers
  s = s.replace(/^<USER_REQUEST>\s*/i, '').replace(/<\/USER_REQUEST>[\s\S]*$/i, '').trim();
  s = s.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '').trim();
  s = s.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '').trim();
  s = s.replace(/<command-message>[\s\S]*?<\/command-message>/gi, '').trim();
  s = s.replace(/<command-args>[\s\S]*?<\/command-args>/gi, '').trim();
  s = s.replace(/<command-name>\s*([^<]+?)\s*<\/command-name>/gi, '$1 ').trim();
  s = s.replace(/^\[[^\]]{1,60}\]\s*/, '').trim();
  if (/^(?:<environment_context|<system-reminder|<current_thread|<local-command-caveat|<local-command-stdout|<command-stdout|#\s*AGENTS\.md|Caveat:|System:|This session is being continued from a previous conversation)/i.test(s)) {
    return '';
  }
  if (/^\/(?:compact|autocompact|clear|model|effort|skills|help|exit|resume|cost|status)(?:\s+\S+)?$/i.test(s)) {
    return '';
  }
  const firstLine = s.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 2) || '';
  return firstLine.replace(/\s+/g, ' ').slice(0, 100);
}

const IGNORED_PATH_PATTERNS = [
  /\/\.gemini\//i,
  /\/\.claude\//i,
  /\/\.codex\//i,
  /\/\.copilot\//i,
  /\/\.opencode\//i,
  /\/\.local\/share\//i,
  /\/Library\//i,
  /^\/(?:tmp|var|private\/tmp|opt\/homebrew|usr|etc|System)\b/i,
  /\.user_uploaded\//i,
];

const GENERIC_DIR_NAMES = new Set([
  'Users',
  'home',
  basename(HOME),
  'Documents',
  'Desktop',
  'Downloads',
  'Projects',
  'Workspace',
  'workspaces',
  'worktrees',
  'src',
  'client',
  'server',
]);

const gitRootCache = new Map();

export function findGitRoot(startDir) {
  if (!startDir || typeof startDir !== 'string') return null;
  let cur = resolve(startDir);
  const visited = [];
  for (let i = 0; i < 12; i++) {
    if (gitRootCache.has(cur)) {
      const cached = gitRootCache.get(cur);
      for (const v of visited) gitRootCache.set(v, cached);
      return cached;
    }
    visited.push(cur);
    if (existsSync(join(cur, '.git'))) {
      for (const v of visited) gitRootCache.set(v, cur);
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur || parent === HOME || parent === '/' || parent === dirname(HOME)) break;
    cur = parent;
  }
  for (const v of visited) gitRootCache.set(v, null);
  return null;
}

export function isIgnoredSystemPath(p) {
  if (!p || typeof p !== 'string') return true;
  return IGNORED_PATH_PATTERNS.some((re) => re.test(p));
}

/**
 * Resolve an array of candidate paths (cwd, file paths, tool paths) to the most
 * accurate normalized { projectName, projectRoot }.
 */
export function resolveProjectAttribution(candidates) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  const votes = new Map(); // projectName -> { count, root }

  for (const raw of list) {
    if (!raw || typeof raw !== 'string') continue;
    let p = raw.trim().replace(/^file:\/\//i, '').replace(/[),.;:'"`>]+$/, '');
    if (!p) continue;

    // Handle Claude encoded dir names like -Users-alice-Documents-my-app
    if (p.startsWith('-') && !p.includes('/') && !p.includes('\\')) {
      const decoded = '/' + p.slice(1).replace(/-/g, '/');
      if (existsSync(decoded)) {
        p = decoded;
      } else {
        const name = inferProjectName(p);
        if (name && name !== '未归类') {
          const prev = votes.get(name) || { count: 0, root: null };
          prev.count += 1;
          votes.set(name, prev);
        }
        continue;
      }
    }

    if (isIgnoredSystemPath(p)) continue;

    // Normalize file paths to their containing directory
    let dir = p;
    if (existsSync(p)) {
      try {
        if (!statSync(p).isDirectory()) dir = dirname(p);
      } catch {}
    } else if (extname(p)) {
      dir = dirname(p);
    }

    // Prefer nearest Git repository root
    const gitRoot = findGitRoot(dir);
    if (gitRoot) {
      const name = basename(gitRoot);
      const prev = votes.get(name) || { count: 0, root: gitRoot };
      prev.count += 3; // Git root is high-confidence evidence
      prev.root = gitRoot;
      votes.set(name, prev);
      continue;
    }

    // Fallback: extract top-level project folder under ~/Documents/<proj> or ~/Projects/<proj>
    const docMatch = dir.match(new RegExp(`^${HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?:Documents|Projects|Code|Workspace)/([^/]+)`));
    if (docMatch && docMatch[1] && !GENERIC_DIR_NAMES.has(docMatch[1])) {
      const name = docMatch[1];
      const root = join(HOME, dir.includes('/Documents/') ? 'Documents' : 'Projects', name);
      const prev = votes.get(name) || { count: 0, root };
      prev.count += 2;
      votes.set(name, prev);
      continue;
    }

    // Generic directory fallback (skip pure home/Documents/Desktop)
    const base = basename(dir.replace(/[\\/]+$/, ''));
    if (base && !GENERIC_DIR_NAMES.has(base) && !base.startsWith('.')) {
      const prev = votes.get(base) || { count: 0, root: dir };
      prev.count += 1;
      votes.set(base, prev);
    }
  }

  let bestName = '未归类';
  let bestRoot = null;
  let bestScore = 0;
  for (const [name, info] of votes.entries()) {
    if (info.count > bestScore) {
      bestScore = info.count;
      bestName = name;
      bestRoot = info.root;
    }
  }
  return { projectName: bestName, projectRoot: bestRoot };
}

export function inferProjectName(cwdOrDir) {
  if (!cwdOrDir || typeof cwdOrDir !== 'string') return '未归类';
  const trimmed = cwdOrDir.trim();
  if (!trimmed) return '未归类';
  // Handle Claude encoded dir names like -Users-alice-Documents-my-app
  if (trimmed.startsWith('-') && !trimmed.includes('/') && !trimmed.includes('\\')) {
    const parts = trimmed.split('-').filter(Boolean);
    if (parts.length === 0) return '未归类';
    const last = parts[parts.length - 1];
    return last.length <= 2 && parts.length >= 2 ? parts.slice(-2).join('-') : last;
  }
  const normalized = trimmed.replace(/[\\/]+$/, '');
  const base = basename(normalized);
  return base || '未归类';
}

export function toDateMs(val) {
  if (val == null) return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (val instanceof Date) {
    const t = val.getTime();
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function extractTextFromContent(content, { includeTools = false } = {}) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    const toolNames = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const type = String(item.type || '').toLowerCase();
        if (type === 'text' || type === 'input_text' || type === 'output_text') {
          if (typeof item.text === 'string') parts.push(item.text);
        } else if (includeTools && (type === 'tool_use' || type === 'function_call')) {
          if (item.name) toolNames.push(String(item.name));
        } else if (['image', 'input_image', 'image_url'].includes(type)) {
          parts.push('[图片内容已省略]');
        } else if (['audio', 'input_audio'].includes(type)) {
          parts.push('[音频内容已省略]');
        } else if (['video', 'input_video'].includes(type)) {
          parts.push('[视频内容已省略]');
        } else if (['document', 'file', 'attachment'].includes(type)) {
          parts.push('[附件内容已省略]');
        }
      }
    }
    const text = parts.join('\n').trim();
    if (text) return text;
    if (includeTools && toolNames.length > 0) {
      return `[调用工具: ${toolNames.slice(0, 8).join(', ')}${toolNames.length > 8 ? ` 等 ${toolNames.length} 项` : ''}]`;
    }
    return '';
  }
  return '';
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatNumber(n) {
  if (!n || !Number.isFinite(n)) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

export function localDateKey(ms) {
  if (!ms) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function pathExists(p) {
  return Boolean(p && existsSync(p));
}

export function joinPath(...parts) {
  return join(...parts);
}

export { sep };
