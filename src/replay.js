/**
 * Generate a self-contained, zero-CDN, warm-paper interactive HTML Replay file
 * for safely sharing an AI coding session.
 */

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

export function generateHtmlReplay(session, messages, redactionReport = null) {
  const payload = {
    session: {
      agentName: session.agentName,
      projectName: session.projectName,
      title: session.title,
      model: session.model || null,
      cwd: session.cwd || null,
      startedAt: session.startedAt || null,
      endedAt: session.endedAt || null,
      inputTokens: session.inputTokens || 0,
      outputTokens: session.outputTokens || 0,
    },
    messages: messages.map((m) => ({
      role: m.role,
      text: m.text || '',
      timestamp: m.timestamp || null,
      model: m.model || null,
    })),
    redaction: redactionReport
      ? { totalHits: redactionReport.totalHits, enabledRules: redactionReport.enabledRules }
      : null,
    exportedAt: new Date().toISOString(),
  };

  const title = escapeHtml(session.title || 'Agent Lens Replay');
  const redactionBadge = redactionReport
    ? `<span class="safe-pill">已本地脱敏 ${redactionReport.totalHits} 处敏感信息</span>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} · Agent Lens Replay</title>
  <style>
    :root {
      --bg: #f7f5f0; --surface: #fcfbf8; --surface-2: #f1eee7;
      --border: #e5e0d6; --border-strong: #cfc8ba;
      --text: #1f1e1b; --secondary: #5c5850; --muted: #8c867b;
      --accent: #c6613f; --emerald: #2f7a6a;
      --user-bg: #f2ede3; --user-border: #e0d8c8;
      --code-bg: #f3f0e8; --code-head: #eae5da; --code-fg: #262420;
      --mark-bg: #fae39c; --mark-fg: #6b440a;
      --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif;
      --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace;
    }
    [data-theme="dark"] {
      --bg: #191816; --surface: #21201d; --surface-2: #292723;
      --border: #302e29; --border-strong: #45423b;
      --text: #ece9e2; --secondary: #b0aa9f; --muted: #7d786e;
      --accent: #d27353; --emerald: #449684;
      --user-bg: #27241f; --user-border: rgba(210,115,83,0.3);
      --code-bg: #151412; --code-head: #1d1c19; --code-fg: #e6e2d8;
      --mark-bg: rgba(212,155,75,0.3); --mark-fg: #fde68a;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--font-sans); background: var(--bg); color: var(--text); line-height: 1.65; }
    .topbar {
      position: sticky; top: 0; z-index: 40; background: var(--surface);
      border-bottom: 1px solid var(--border); padding: 10px 20px;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    }
    .brand { font-weight: 700; font-size: 13.5px; display: flex; align-items: center; gap: 8px; }
    .brand-dot { width: 10px; height: 10px; border-radius: 3px; background: var(--accent); }
    .safe-pill {
      font-size: 11px; font-weight: 600; color: var(--emerald);
      background: rgba(47,122,106,0.12); padding: 2px 8px; border-radius: 99px;
    }
    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
    .btn {
      background: var(--surface); border: 1px solid var(--border); color: var(--text);
      padding: 4px 10px; border-radius: 7px; font-size: 12px; cursor: pointer;
    }
    .btn:hover { background: var(--surface-2); border-color: var(--border-strong); }
    .btn.active { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
    .search-box {
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
      padding: 4px 9px; border-radius: 7px; font-size: 12px; outline: none; width: 165px;
    }
    .search-box:focus { border-color: var(--accent); background: var(--surface); }
    .wrap { max-width: 820px; margin: 0 auto; padding: 26px 20px 64px; }
    .hero { margin-bottom: 22px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
    .hero h1 { font-size: 20px; font-weight: 700; line-height: 1.35; margin-bottom: 8px; }
    .hero-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--muted); }
    .replay-bar {
      display: none; align-items: center; justify-content: space-between; gap: 10px;
      padding: 9px 14px; margin-bottom: 16px; border-radius: 10px;
      background: var(--surface); border: 1px solid var(--border-strong); font-size: 12.5px;
    }
    .replay-bar.show { display: flex; }
    .stream { display: flex; flex-direction: column; gap: 15px; }
    .msg { border-radius: 12px; padding: 13px 17px; }
    .msg.user { background: var(--user-bg); border: 1px solid var(--user-border); }
    .msg.assistant { background: var(--surface); border: 1px solid var(--border); }
    .msg-head { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 6px; }
    .role { font-weight: 700; color: var(--secondary); }
    .msg.user .role { color: var(--accent); }
    .md p { margin: 0 0 8px; } .md p:last-child { margin-bottom: 0; }
    .md h1, .md h2, .md h3 { margin: 12px 0 6px; font-weight: 650; }
    .md ul { margin: 5px 0 9px 20px; }
    .md blockquote { border-left: 2.5px solid var(--accent); padding: 3px 10px; margin: 6px 0; color: var(--secondary); background: var(--surface-2); }
    .md code { font-family: var(--font-mono); font-size: 12px; background: var(--surface-2); border: 1px solid var(--border); padding: 1px 4px; border-radius: 4px; }
    .md table { width: 100%; border-collapse: collapse; margin: 8px 0; font-size: 12.5px; }
    .md th, .md td { border: 1px solid var(--border); padding: 5px 9px; text-align: left; }
    .md th { background: var(--surface-2); }
    .code-box { margin: 8px 0; border-radius: 8px; overflow: hidden; border: 1px solid var(--border); background: var(--code-bg); }
    .code-top { display: flex; justify-content: space-between; padding: 4px 10px; background: var(--code-head); font-family: var(--font-mono); font-size: 11px; color: var(--muted); }
    .code-box pre { margin: 0; padding: 10px 12px; overflow-x: auto; font-family: var(--font-mono); font-size: 12px; color: var(--code-fg); }
    .code-box pre code { background: none; border: none; padding: 0; }
    mark { background: var(--mark-bg); color: var(--mark-fg); padding: 0 2px; border-radius: 3px; }
    footer { text-align: center; margin-top: 36px; font-size: 11.5px; color: var(--muted); }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="brand-dot"></span>
      <span>Agent Lens Replay</span>
      ${redactionBadge}
    </div>
    <div class="controls">
      <input class="search-box" id="qInput" type="search" placeholder="页内查找..." />
      <button class="btn" id="userOnlyBtn">仅看提问</button>
      <button class="btn" id="stepModeBtn">逐轮回放</button>
      <button class="btn" id="themeBtn">深浅切换</button>
    </div>
  </header>

  <main class="wrap">
    <div class="hero">
      <h1 id="heroTitle"></h1>
      <div class="hero-meta" id="heroMeta"></div>
    </div>
    <div class="replay-bar" id="replayBar">
      <span id="replayStatus">第 1 步</span>
      <div style="display:flex;gap:6px">
        <button class="btn" id="prevStepBtn">上一步</button>
        <button class="btn active" id="nextStepBtn">下一步</button>
        <button class="btn" id="showAllBtn">显示全部</button>
      </div>
    </div>
    <div class="stream" id="stream"></div>
    <footer>Generated locally by Agent Lens · Self-contained offline HTML Replay</footer>
  </main>

  <script>
    const DATA = ${safeJsonForScript(payload)};
    const st = { q: '', userOnly: false, stepMode: false, step: 2 };
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    const hi = (h, q) => !q ? h : h.replace(new RegExp('(' + q.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + ')', 'gi'), '<mark>$1</mark>');

    function md(raw, q) {
      const blocks = [], re = /\`\`\`([a-zA-Z0-9_+-]*)\\n([\\s\\S]*?)\`\`\`/g;
      let last = 0, m;
      while ((m = re.exec(raw)) !== null) {
        if (m.index > last) blocks.push({ t: 'txt', c: raw.slice(last, m.index) });
        blocks.push({ t: 'code', lang: m[1] || 'code', c: m[2] });
        last = re.lastIndex;
      }
      if (last < raw.length) blocks.push({ t: 'txt', c: raw.slice(last) });
      const inl = (s) => hi(esc(s).replace(/\`([^\`]+)\`/g, '<code>$1</code>').replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>'), q);
      return blocks.map((b) => {
        if (b.t === 'code') return '<div class="code-box"><div class="code-top"><span>' + esc(b.lang) + '</span><button class="btn" style="padding:1px 6px;font-size:10.5px" data-cp="' + encodeURIComponent(b.c) + '">复制</button></div><pre><code>' + hi(esc(b.c), q) + '</code></pre></div>';
        const out = []; let ul = false;
        for (const l of b.c.split(/\\r?\\n/)) {
          const t = l.trim();
          if (!t) { if (ul) { out.push('</ul>'); ul = false; } continue; }
          const hm = t.match(/^(#{1,3})\\s+(.*)$/);
          if (hm) { if (ul) { out.push('</ul>'); ul = false; } out.push('<h' + hm[1].length + '>' + inl(hm[2]) + '</h' + hm[1].length + '>'); }
          else if (t.startsWith('> ')) { if (ul) { out.push('</ul>'); ul = false; } out.push('<blockquote>' + inl(t.slice(2)) + '</blockquote>'); }
          else if (/^[-*+]\\s+/.test(t)) { if (!ul) { out.push('<ul>'); ul = true; } out.push('<li>' + inl(t.replace(/^[-*+]\\s+/, '')) + '</li>'); }
          else { if (ul) { out.push('</ul>'); ul = false; } out.push('<p>' + inl(l) + '</p>'); }
        }
        if (ul) out.push('</ul>');
        return '<div class="md">' + out.join('') + '</div>';
      }).join('');
    }

    function render() {
      const s = DATA.session;
      document.getElementById('heroTitle').textContent = s.title;
      const meta = [s.agentName, s.projectName, s.model, s.startedAt ? new Date(s.startedAt).toLocaleString('zh-CN', { hour12: false }) : '', DATA.messages.length + ' 条消息'].filter(Boolean);
      document.getElementById('heroMeta').innerHTML = meta.map((x) => '<span>' + esc(x) + '</span>').join('<span>·</span>');

      let list = DATA.messages;
      if (st.userOnly) list = list.filter((m) => m.role === 'user');
      if (st.q) list = list.filter((m) => m.text.toLowerCase().includes(st.q.toLowerCase()));

      const rb = document.getElementById('replayBar');
      rb.classList.toggle('show', st.stepMode);
      let shown = list;
      if (st.stepMode) {
        st.step = Math.max(1, Math.min(list.length, st.step));
        shown = list.slice(0, st.step);
        document.getElementById('replayStatus').textContent = '回放进度：' + st.step + ' / ' + list.length + ' 条消息';
      }

      document.getElementById('stream').innerHTML = shown.map((m, i) =>
        '<article class="msg ' + m.role + '"><div class="msg-head"><span class="role">' + (m.role === 'user' ? '提问' : '回复') + '</span><span>#' + (i + 1) + '</span></div>' + md(m.text, st.q) + '</article>'
      ).join('') || '<div style="text-align:center;color:var(--muted);padding:40px">无匹配内容</div>';

      document.querySelectorAll('[data-cp]').forEach((b) => {
        b.onclick = () => navigator.clipboard.writeText(decodeURIComponent(b.dataset.cp)).then(() => { b.textContent = '已复制'; setTimeout(() => b.textContent = '复制', 1200); });
      });
    }

    document.getElementById('qInput').oninput = (e) => { st.q = e.target.value.trim(); render(); };
    document.getElementById('userOnlyBtn').onclick = (e) => { st.userOnly = !st.userOnly; e.target.classList.toggle('active', st.userOnly); render(); };
    document.getElementById('stepModeBtn').onclick = (e) => { st.stepMode = !st.stepMode; if (st.stepMode) st.step = 2; e.target.classList.toggle('active', st.stepMode); render(); };
    document.getElementById('prevStepBtn').onclick = () => { st.step = Math.max(1, st.step - 1); render(); };
    document.getElementById('nextStepBtn').onclick = () => { st.step++; render(); window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }); };
    document.getElementById('showAllBtn').onclick = () => { st.stepMode = false; document.getElementById('stepModeBtn').classList.remove('active'); render(); };
    document.getElementById('themeBtn').onclick = () => { document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; };
    render();
  </script>
</body>
</html>`;
}
