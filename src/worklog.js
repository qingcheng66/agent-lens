import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { readSessionDetail } from './scanner.js';
import { HOME, findGitRoot, joinPath, localDateKey } from './utils.js';

const execFileAsync = promisify(execFile);
export const LLM_CONFIG_PATH = joinPath(HOME, '.agent-lens', 'llm-config.json');

export const REPORT_TEMPLATES = {
  weekly: {
    id: 'weekly',
    label: '标准周报（上周任务 + 下周计划）',
    systemPrompt:
      '你是一名资深的研发效能与周报整理专家。请根据提供的本地 AI 会话记录和 Git 提交记录，提炼一份精炼、专业、业务导向的中文周报。严格按「上周任务：」和「这周任务：」两段编号列出（各 3-4 条），每条格式为「N. 主题词：具体进展与结果」，避免堆砌零碎文件名和 commit hash，突出业务价值与交付闭环。',
  },
  retro: {
    id: 'retro',
    label: '项目技术复盘（产出 + 踩坑 + 沉淀）',
    systemPrompt:
      '你是一名技术架构师。请根据提供的多 Agent 会话记录和 Git 提交记录，输出一份结构化的中文技术复盘文档，包含：1) 核心交付与架构变更；2) 关键疑难问题与根因定位；3) 可复用的工程经验与后续优化建议。',
  },
  resume: {
    id: 'resume',
    label: '简历 STAR 亮点素材',
    systemPrompt:
      '你是一名资深技术简历顾问。请根据提供的真实开发会话与 Git 提交证据，提炼 3-5 条符合 STAR 法则（背景痛点 → 个人行动与技术方案 → 量化/可验证结果）的高含金量简历项目经历要点，严禁捏造未在素材中出现的数据。',
  },
};

export function loadLlmConfig() {
  if (!existsSync(LLM_CONFIG_PATH)) {
    return { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', apiKey: '' };
  }
  try {
    const raw = JSON.parse(readFileSync(LLM_CONFIG_PATH, 'utf8'));
    return {
      baseUrl: String(raw.baseUrl || 'http://127.0.0.1:11434/v1'),
      model: String(raw.model || ''),
      apiKey: String(raw.apiKey || ''),
    };
  } catch {
    return { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', apiKey: '' };
  }
}

export function saveLlmConfig({ baseUrl, model, apiKey }) {
  const prev = loadLlmConfig();
  const next = {
    baseUrl: String(baseUrl ?? prev.baseUrl).trim(),
    model: String(model ?? prev.model).trim(),
    apiKey: apiKey === undefined || apiKey === '__KEEP__' ? prev.apiKey : String(apiKey).trim(),
  };
  mkdirSync(dirname(LLM_CONFIG_PATH), { recursive: true });
  writeFileSync(LLM_CONFIG_PATH, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  return next;
}

export function getPublicLlmConfig() {
  const cfg = loadLlmConfig();
  return {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: cfg.apiKey
      ? `${cfg.apiKey.slice(0, 4)}••••${cfg.apiKey.slice(-4)}`
      : '',
  };
}

/**
 * Safely collect Git commits from project repositories referenced by sessions.
 */
export async function collectProjectCommits({ sessions, startDate = null, endDate = null, project = null, maxPerRepo = 80 } = {}) {
  const repoMap = new Map(); // repoRoot -> projectName
  for (const s of sessions || []) {
    if (project && s.projectName !== project) continue;
    if (!s.cwd) continue;
    const root = findGitRoot(s.cwd);
    if (root && !repoMap.has(root)) {
      repoMap.set(root, s.projectName || root.split('/').pop());
    }
  }

  const allCommits = [];
  const entries = [...repoMap.entries()].slice(0, 12);

  await Promise.all(
    entries.map(async ([repoRoot, projectName]) => {
      const args = [
        '-C',
        repoRoot,
        'log',
        `--max-count=${maxPerRepo}`,
        '--pretty=format:%H%x1f%aI%x1f%an%x1f%s',
      ];
      if (startDate) args.push(`--since=${startDate} 00:00:00`);
      if (endDate) args.push(`--until=${endDate} 23:59:59`);

      try {
        const { stdout } = await execFileAsync('git', args, { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const [hash, isoDate, author, subject] = line.split('\x1f');
          if (!hash || !isoDate) continue;
          const ts = Date.parse(isoDate);
          if (!Number.isFinite(ts)) continue;
          allCommits.push({
            hash,
            shortHash: hash.slice(0, 7),
            timestamp: ts,
            date: localDateKey(ts),
            author: author || '',
            subject: (subject || '').trim(),
            projectName,
            repoRoot,
          });
        }
      } catch {
        // Ignore repos without commits or inaccessible git dirs
      }
    })
  );

  allCommits.sort((a, b) => b.timestamp - a.timestamp);
  return allCommits;
}

/**
 * Build a deterministic, structured Markdown worklog digest combining
 * AI sessions + Git commits (works 100% offline with zero LLM API).
 */
export async function buildWorklogDigest({ sessions, commits = [], periodLabel = '所选时间段' } = {}) {
  const topSessions = sessions.slice(0, 35);
  const byProject = new Map();

  for (const s of topSessions) {
    const pn = s.projectName || '未归类';
    if (!byProject.has(pn)) byProject.set(pn, { sessions: [], commits: [] });
    byProject.get(pn).sessions.push(s);
  }
  for (const c of commits) {
    const pn = c.projectName || '未归类';
    if (!byProject.has(pn)) byProject.set(pn, { sessions: [], commits: [] });
    byProject.get(pn).commits.push(c);
  }

  const lines = [
    `# 工作账本素材（${periodLabel}）`,
    '',
    `- **覆盖会话**：${sessions.length} 条（精选前 ${topSessions.length} 条）`,
    `- **关联 Git 提交**：${commits.length} 条`,
    `- **涉及项目**：${byProject.size} 个`,
    '',
  ];

  for (const [pn, group] of byProject.entries()) {
    const agents = [...new Set(group.sessions.map((s) => s.agentName))];
    lines.push(`## 📁 ${pn}${agents.length ? `（${agents.join(' / ')}）` : ''}`, '');

    if (group.commits.length > 0) {
      lines.push(`### Git 提交记录 (${group.commits.length})`);
      for (const c of group.commits.slice(0, 20)) {
        lines.push(`- \`${c.shortHash}\` (${c.date}) ${c.subject}`);
      }
      lines.push('');
    }

    if (group.sessions.length > 0) {
      lines.push(`### AI 协作会话 (${group.sessions.length})`);
      for (const s of group.sessions.slice(0, 12)) {
        const dk = localDateKey(s.endedAt || s.startedAt) || '-';
        lines.push(`- **[${s.agentName} · ${dk}] ${s.title}**（${s.messageCount} 条消息）`);
        try {
          const { messages } = await readSessionDetail(s);
          const prompts = messages
            .filter((m) => m.role === 'user')
            .map((m) => m.text.replace(/\s+/g, ' ').trim())
            .filter((t) => t.length >= 6 && t !== '/compact')
            .slice(0, 4);
          for (const p of prompts) {
            lines.push(`  - 提问：${p.slice(0, 160)}${p.length > 160 ? '…' : ''}`);
          }
          const lastAsst = [...messages].reverse().find((m) => m.role === 'assistant' && m.text.trim().length > 20);
          if (lastAsst) {
            lines.push(`  - 结论：${lastAsst.text.replace(/\s+/g, ' ').trim().slice(0, 180)}…`);
          }
        } catch {}
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Call user-configured OpenAI-compatible API or local Ollama to synthesize report.
 */
export async function generateLlmReport({ digest, templateId = 'weekly', customConfig = null } = {}) {
  const saved = loadLlmConfig();
  const baseUrl = String(customConfig?.baseUrl || saved.baseUrl || '').replace(/\/+$/, '');
  const model = String(customConfig?.model || saved.model || '').trim();
  const apiKey =
    customConfig?.apiKey && customConfig.apiKey !== '__KEEP__'
      ? String(customConfig.apiKey).trim()
      : saved.apiKey;

  if (!baseUrl || !model) {
    throw new Error('请先配置模型接口地址（Base URL）与模型名称（Model）');
  }

  const tpl = REPORT_TEMPLATES[templateId] || REPORT_TEMPLATES.weekly;
  const endpoint = `${baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [
        { role: 'system', content: tpl.systemPrompt },
        {
          role: 'user',
          content: `以下是我在指定周期内的本地 AI 会话与 Git 提交汇总素材，请按要求生成文档：\n\n${digest.slice(0, 28000)}`,
        },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`模型接口返回 HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content;
  if (!content) throw new Error('模型返回结果为空');
  return { content: content.trim(), model, templateId: tpl.id };
}
