import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { scanAll, readSessionDetail, sessionToMarkdown } from './scanner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(__dirname, '..', 'public', 'index.html');

function openBrowser(url) {
  const platform = process.platform;
  if (platform === 'darwin') {
    execFile('open', [url], () => {});
  } else if (platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function buildSnippet(text, query) {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query);
  if (idx < 0) return '';
  const start = Math.max(0, idx - 48);
  const end = Math.min(text.length, idx + query.length + 72);
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
}

export async function startWebServer({ port = 0, noOpen = false } = {}) {
  let cache = await scanAll({ includeSubagents: true });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = readFileSync(INDEX_HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/overview') {
        const refresh = url.searchParams.get('refresh') === '1';
        if (refresh) {
          cache = await scanAll({ includeSubagents: true });
        }
        sendJson(res, 200, cache);
        return;
      }

      // Full-text search across conversation messages
      if (req.method === 'GET' && pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const agent = url.searchParams.get('agent') || '';
        const project = url.searchParams.get('project') || '';
        if (!q || q.length < 2) {
          sendJson(res, 200, { query: q, matches: [], scanned: 0 });
          return;
        }
        const candidates = cache.sessions.filter((s) => {
          if (agent && s.agent !== agent) return false;
          if (project && s.projectName !== project) return false;
          return true;
        });

        const matches = [];
        const batchSize = 8;
        for (let i = 0; i < candidates.length; i += batchSize) {
          const batch = candidates.slice(i, i + batchSize);
          const results = await Promise.all(
            batch.map(async (s) => {
              let hitCount = 0;
              let snippet = '';
              if ((s.title || '').toLowerCase().includes(q)) {
                hitCount++;
                snippet = s.title;
              }
              const { messages } = await readSessionDetail(s);
              for (const m of messages) {
                if (m.text && m.text.toLowerCase().includes(q)) {
                  hitCount++;
                  if (!snippet) snippet = buildSnippet(m.text, q);
                }
              }
              return hitCount > 0 ? { id: s.id, hitCount, snippet } : null;
            })
          );
          for (const r of results) {
            if (r) matches.push(r);
          }
        }

        matches.sort((a, b) => b.hitCount - a.hitCount);
        sendJson(res, 200, { query: q, matches, scanned: candidates.length });
        return;
      }

      // Batch export selected sessions into a single Markdown archive
      if (req.method === 'POST' && pathname === '/api/export-batch') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.slice(0, 50) : [];
        const selected = ids
          .map((id) => cache.sessions.find((s) => s.id === id))
          .filter(Boolean);
        if (selected.length === 0) {
          sendJson(res, 400, { error: 'No valid sessions selected' });
          return;
        }
        const parts = [
          `# Agent Lens 批量会话归档 (${selected.length} 条)`,
          '',
          `> 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
          '',
          '---',
          '',
        ];
        for (const s of selected) {
          const { messages } = await readSessionDetail(s);
          parts.push(sessionToMarkdown(s, messages), '\n\n');
        }
        const filename = `agent-lens-archive-${selected.length}.md`;
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        });
        res.end(parts.join('\n'));
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/api/session/')) {
        const sessionId = decodeURIComponent(pathname.slice('/api/session/'.length));
        const session = cache.sessions.find((s) => s.id === sessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const detail = await readSessionDetail(session);
        if (url.searchParams.get('format') === 'md') {
          const md = sessionToMarkdown(session, detail.messages);
          const safeFile = `${session.agent}-${session.id.slice(-8)}.md`;
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="${safeFile}"`,
          });
          res.end(md);
          return;
        }
        sendJson(res, 200, { session, messages: detail.messages });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const localUrl = `http://127.0.0.1:${actualPort}`;

  console.log(`\n  🔍 Agent Lens — 本地 AI 会话统计看板`);
  console.log(`  已扫描会话：${cache.stats.totalSessions} 个（耗时 ${cache.durationMs}ms）`);
  console.log(`  访问地址：${localUrl}`);
  console.log(`  数据完全留在本地，仅监听 127.0.0.1 · 按 Ctrl+C 退出\n`);

  if (!noOpen) openBrowser(localUrl);
  return { server, url: localUrl, port: actualPort };
}
