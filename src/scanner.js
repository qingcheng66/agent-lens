import { getAllAdapters } from './registry.js';
import { estimateSessionCostUsd, classifyEfficiency, computeEfficiencySummary } from './analytics.js';
import { localDateKey } from './utils.js';

export async function scanAll({ sinceDays = null, agentFilter = null, includeSubagents = false } = {}) {
  const started = Date.now();
  const adapters = getAllAdapters();
  const targets = agentFilter
    ? adapters.filter((a) => a.id === agentFilter)
    : adapters;

  const results = await Promise.all(
    targets.map(async (adapter) => {
      try {
        const res = await adapter.scan();
        return { ...res, category: res.category || adapter.category || 'CLI' };
      } catch (err) {
        return {
          id: adapter.id,
          displayName: adapter.displayName,
          color: adapter.color,
          category: adapter.category || 'CLI',
          status: 'error',
          rootDir: '',
          sessions: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );

  const cutoffMs = sinceDays ? Date.now() - sinceDays * 24 * 60 * 60 * 1000 : null;
  const allSessions = [];
  let hiddenSubagentCount = 0;
  for (const res of results) {
    for (const s of res.sessions) {
      if (s.isSubagent && !includeSubagents) {
        hiddenSubagentCount++;
        continue;
      }
      const activityMs = s.endedAt || s.startedAt || 0;
      if (cutoffMs && activityMs < cutoffMs) continue;
      const estimatedCostUsd = estimateSessionCostUsd(s);
      const eff = classifyEfficiency(s);
      allSessions.push({ ...s, estimatedCostUsd, efficiencyTier: eff.tier });
    }
  }

  allSessions.sort((a, b) => (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0));

  const stats = computeStats(allSessions, results);
  return {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    hiddenSubagentCount,
    sources: results.map((r) => ({
      id: r.id,
      displayName: r.displayName,
      color: r.color,
      category: r.category,
      status: r.status,
      rootDir: r.rootDir,
      count: allSessions.filter((s) => s.agent === r.id).length,
      error: r.error || null,
    })),
    stats,
    sessions: allSessions,
  };
}

function computeStats(sessions, sourceResults) {
  const colorByAgent = new Map(sourceResults.map((r) => [r.id, r.color]));
  const nameByAgent = new Map(sourceResults.map((r) => [r.id, r.displayName]));

  let totalMessages = 0;
  let totalUserTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalSizeBytes = 0;

  const byAgent = new Map();
  const byProject = new Map();
  const byModel = new Map();
  const byDay = new Map();
  const byHour = Array(24).fill(0);

  for (const s of sessions) {
    totalMessages += s.messageCount || 0;
    totalUserTurns += s.userTurns || 0;
    totalInputTokens += s.inputTokens || 0;
    totalOutputTokens += s.outputTokens || 0;
    totalSizeBytes += s.sizeBytes || 0;

    if (!byAgent.has(s.agent)) {
      byAgent.set(s.agent, {
        id: s.agent,
        name: nameByAgent.get(s.agent) || s.agentName || s.agent,
        color: colorByAgent.get(s.agent) || '#64748B',
        sessions: 0,
        messages: 0,
        userTurns: 0,
        inputTokens: 0,
        outputTokens: 0,
      });
    }
    const ag = byAgent.get(s.agent);
    ag.sessions++;
    ag.messages += s.messageCount || 0;
    ag.userTurns += s.userTurns || 0;
    ag.inputTokens += s.inputTokens || 0;
    ag.outputTokens += s.outputTokens || 0;

    const pName = s.projectName || '未归类';
    if (!byProject.has(pName)) {
      byProject.set(pName, {
        name: pName,
        sessions: 0,
        messages: 0,
        tokens: 0,
        agents: new Set(),
        lastActivity: 0,
      });
    }
    const pj = byProject.get(pName);
    pj.sessions++;
    pj.messages += s.messageCount || 0;
    pj.tokens += (s.inputTokens || 0) + (s.outputTokens || 0);
    pj.agents.add(s.agentName || s.agent);
    const act = s.endedAt || s.startedAt || 0;
    if (act > pj.lastActivity) pj.lastActivity = act;

    if (s.model) {
      byModel.set(s.model, (byModel.get(s.model) || 0) + 1);
    }

    if (act) {
      const dayKey = localDateKey(act);
      if (dayKey) {
        if (!byDay.has(dayKey)) {
          byDay.set(dayKey, { date: dayKey, sessions: 0, messages: 0 });
        }
        const d = byDay.get(dayKey);
        d.sessions++;
        d.messages += s.messageCount || 0;
      }
      const hour = new Date(act).getHours();
      if (hour >= 0 && hour < 24) byHour[hour]++;
    }
  }

  const agents = [...byAgent.values()].sort((a, b) => b.sessions - a.sessions);
  const projects = [...byProject.values()]
    .map((p) => ({ ...p, agents: [...p.agents] }))
    .sort((a, b) => b.sessions - a.sessions || b.lastActivity - a.lastActivity);
  const models = [...byModel.entries()]
    .map(([name, sessions]) => ({ name, sessions }))
    .sort((a, b) => b.sessions - a.sessions);
  const daily = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));

  const efficiency = computeEfficiencySummary(sessions);

  return {
    totalSessions: sessions.length,
    totalMessages,
    totalUserTurns,
    totalInputTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    estimatedCostUsd: efficiency.totalCostUsd,
    efficiency,
    totalSizeBytes,
    activeDays: daily.length,
    agents,
    projects,
    models,
    daily,
    hourly: byHour,
  };
}

export async function readSessionDetail(session) {
  const adapter = getAllAdapters().find((a) => a.id === session.agent);
  if (!adapter) return { messages: [] };
  return adapter.readMessages(session);
}

export function sessionToMarkdown(session, messages) {
  const lines = [
    `# ${session.title}`,
    '',
    `- **Agent**: ${session.agentName}`,
    `- **Project**: ${session.projectName}${session.cwd ? ` (\`${session.cwd}\`)` : ''}`,
    `- **Time**: ${session.startedAt ? new Date(session.startedAt).toLocaleString() : '-'} → ${session.endedAt ? new Date(session.endedAt).toLocaleString() : '-'}`,
    `- **Messages**: ${session.messageCount} (${session.userTurns} user turns)`,
  ];
  if (session.model) lines.push(`- **Model**: ${session.model}`);
  if (session.inputTokens || session.outputTokens) {
    lines.push(`- **Tokens**: input ${session.inputTokens} / output ${session.outputTokens}`);
  }
  lines.push('', '---', '');

  for (const m of messages) {
    const label = m.role === 'user' ? '## 👤 User' : `## 🤖 Assistant${m.model ? ` (${m.model})` : ''}`;
    const timeStr = m.timestamp ? ` _${new Date(m.timestamp).toLocaleString()}_` : '';
    lines.push(`${label}${timeStr}`, '', m.text, '', '---', '');
  }
  return lines.join('\n');
}
