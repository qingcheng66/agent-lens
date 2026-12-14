import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { scanAll, readSessionDetail, sessionToMarkdown } from './scanner.js';
import { syncIndex, searchIndex } from './index-db.js';
import { REDACT_RULES, DEFAULT_RULE_IDS, redactSessionData } from './redactor.js';
import { generateHtmlReplay } from './replay.js';
import { listPrompts, addPrompt, deletePrompt } from './prompts-store.js';
import {
  REPORT_TEMPLATES,
  collectProjectCommits,
  buildWorklogDigest,
  getPublicLlmConfig,
  saveLlmConfig,
  generateLlmReport,
} from './worklog.js';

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
  let indexReadyPromise = syncIndex({ sessions: cache.sessions }).catch(() => {});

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
          indexReadyPromise = syncIndex({ sessions: cache.sessions }).catch(() => {});
        }
        sendJson(res, 200, cache);
        return;
      }

      // Fast full-text search backed by SQLite FTS5 incremental index
      if (req.method === 'GET' && pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        const agent = url.searchParams.get('agent') || null;
        const project = url.searchParams.get('project') || null;
        if (!q || q.length < 2) {
          sendJson(res, 200, { query: q, matches: [], durationMs: 0 });
          return;
        }
        await indexReadyPromise;
        const result = await searchIndex({
          query: q,
          agent,
          project,
          includeSubagents: true,
          limit: 120,
        });
        sendJson(res, 200, {
          query: result.query,
          matches: result.matches.map((m) => ({ id: m.id, hitCount: m.hitCount, snippet: m.snippet })),
          durationMs: result.durationMs,
        });
        return;
      }

      // Batch export selected sessions into a single Markdown archive
      if (req.method === 'POST' && pathname === '/api/export-batch') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.slice(0, 50) : [];
        const doRedact = Boolean(body.redact);
        const rules = Array.isArray(body.rules) ? body.rules : DEFAULT_RULE_IDS;
        const selected = ids
          .map((id) => cache.sessions.find((s) => s.id === id))
          .filter(Boolean);
        if (selected.length === 0) {
          sendJson(res, 400, { error: 'No valid sessions selected' });
          return;
        }
        const parts = [
          `# Agent Lens 批量会话归档 (${selected.length} 条${doRedact ? ' · 已脱敏' : ''})`,
          '',
          `> 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
          '',
          '---',
          '',
        ];
        for (const s of selected) {
          const { messages } = await readSessionDetail(s);
          if (doRedact) {
            const red = redactSessionData(s, messages, rules);
            parts.push(sessionToMarkdown(red.session, red.messages), '\n\n');
          } else {
            parts.push(sessionToMarkdown(s, messages), '\n\n');
          }
        }
        const filename = `agent-lens-archive-${selected.length}${doRedact ? '-safe' : ''}.md`;
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        });
        res.end(parts.join('\n'));
        return;
      }

      // Git commits for timeline overlay
      if (req.method === 'GET' && pathname === '/api/git-commits') {
        const project = url.searchParams.get('project') || null;
        const startDate = url.searchParams.get('startDate') || null;
        const endDate = url.searchParams.get('endDate') || null;
        const commits = await collectProjectCommits({
          sessions: cache.sessions.filter((s) => !s.isSubagent),
          project,
          startDate,
          endDate,
        });
        sendJson(res, 200, { commits });
        return;
      }

      // Worklog digest (zero LLM dependency)
      if (req.method === 'POST' && pathname === '/api/worklog/digest') {
        const body = await readJsonBody(req);
        const project = body.project || null;
        const startDate = body.startDate || null;
        const endDate = body.endDate || null;
        const agents = Array.isArray(body.agents) && body.agents.length ? new Set(body.agents) : null;

        let filtered = cache.sessions.filter((s) => !s.isSubagent);
        if (project) filtered = filtered.filter((s) => s.projectName === project);
        if (agents) filtered = filtered.filter((s) => agents.has(s.agent));
        if (startDate) {
          const startMs = new Date(`${startDate}T00:00:00`).getTime();
          filtered = filtered.filter((s) => (s.endedAt || s.startedAt || 0) >= startMs);
        }
        if (endDate) {
          const endMs = new Date(`${endDate}T23:59:59.999`).getTime();
          filtered = filtered.filter((s) => (s.endedAt || s.startedAt || 0) <= endMs);
        }

        const commits = await collectProjectCommits({ sessions: filtered, project, startDate, endDate });
        const periodLabel = startDate || endDate ? `${startDate || '起始'} ~ ${endDate || '至今'}` : '全部记录';
        const digest = await buildWorklogDigest({ sessions: filtered, commits, periodLabel });
        sendJson(res, 200, {
          sessionCount: filtered.length,
          commitCount: commits.length,
          commits: commits.slice(0, 50),
          digest,
          templates: Object.values(REPORT_TEMPLATES).map(({ id, label }) => ({ id, label })),
        });
        return;
      }

      // BYOK / Local Ollama LLM configuration (saved locally with 0600 permissions)
      if (req.method === 'GET' && pathname === '/api/llm-config') {
        sendJson(res, 200, { config: getPublicLlmConfig(), templates: Object.values(REPORT_TEMPLATES).map(({ id, label }) => ({ id, label })) });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/llm-config') {
        const body = await readJsonBody(req);
        saveLlmConfig(body);
        sendJson(res, 200, { ok: true, config: getPublicLlmConfig() });
        return;
      }

      // Generate weekly report / retro / STAR highlights via user-configured BYOK or Ollama
      if (req.method === 'POST' && pathname === '/api/worklog/generate') {
        const body = await readJsonBody(req);
        const result = await generateLlmReport({
          digest: String(body.digest || ''),
          templateId: body.templateId || 'weekly',
          customConfig: body.config || null,
        });
        sendJson(res, 200, result);
        return;
      }

      // Prompt library CRUD
      if (req.method === 'GET' && pathname === '/api/prompts') {
        sendJson(res, 200, { prompts: listPrompts() });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/prompts') {
        const body = await readJsonBody(req);
        const item = addPrompt(body);
        sendJson(res, 201, { prompt: item });
        return;
      }
      if (req.method === 'DELETE' && pathname.startsWith('/api/prompts/')) {
        const id = decodeURIComponent(pathname.slice('/api/prompts/'.length));
        const ok = deletePrompt(id);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      // Redaction rules & live preview diff report
      if (req.method === 'POST' && pathname === '/api/redact-preview') {
        const body = await readJsonBody(req);
        const session = cache.sessions.find((s) => s.id === body.sessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const rules = Array.isArray(body.rules) ? body.rules : DEFAULT_RULE_IDS;
        const { messages } = await readSessionDetail(session);
        const { report } = redactSessionData(session, messages, rules);
        sendJson(res, 200, { rules: REDACT_RULES, report });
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
        const format = url.searchParams.get('format');
        const doRedact = url.searchParams.get('redact') === '1';
        const rulesParam = url.searchParams.get('rules');
        const rules = rulesParam ? rulesParam.split(',').filter(Boolean) : DEFAULT_RULE_IDS;

        if (format === 'md' || format === 'html') {
          let exportSession = session;
          let exportMessages = detail.messages;
          let report = null;
          if (doRedact) {
            const red = redactSessionData(session, detail.messages, rules);
            exportSession = red.session;
            exportMessages = red.messages;
            report = red.report;
          }
          const suffix = doRedact ? '-safe' : '';
          if (format === 'html') {
            const html = generateHtmlReplay(exportSession, exportMessages, report);
            const safeFile = `${session.agent}-${session.id.slice(-8)}${suffix}-replay.html`;
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Disposition': `attachment; filename="${safeFile}"`,
            });
            res.end(html);
            return;
          }
          const md = sessionToMarkdown(exportSession, exportMessages);
          const safeFile = `${session.agent}-${session.id.slice(-8)}${suffix}.md`;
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
