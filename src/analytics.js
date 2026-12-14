/**
 * Local-only Token Cost Estimator & AI Collaboration Efficiency Diagnostics
 * Pricing uses conservative blended input rates (accounting for prompt caching) per 1M tokens (USD).
 */

const MODEL_PRICING = [
  { match: /opus/i, label: 'Claude Opus', inputPerM: 3.0, outputPerM: 25.0 },
  { match: /sonnet/i, label: 'Claude Sonnet', inputPerM: 0.8, outputPerM: 15.0 },
  { match: /haiku/i, label: 'Claude Haiku', inputPerM: 0.25, outputPerM: 1.25 },
  { match: /gpt-5|o3|o4|codex/i, label: 'GPT-5 / Codex', inputPerM: 0.6, outputPerM: 10.0 },
  { match: /gpt-4o|gpt-4\.1/i, label: 'GPT-4o / 4.1', inputPerM: 0.8, outputPerM: 10.0 },
  { match: /gemini.*flash/i, label: 'Gemini Flash', inputPerM: 0.15, outputPerM: 0.6 },
  { match: /gemini/i, label: 'Gemini Pro/4', inputPerM: 0.5, outputPerM: 8.0 },
  { match: /deepseek|qwen|kimi|glm/i, label: 'Open / CN Model', inputPerM: 0.2, outputPerM: 1.2 },
];

const DEFAULT_PRICING = { label: 'Standard', inputPerM: 0.4, outputPerM: 4.0 };

export function lookupModelPricing(model, agent) {
  const m = String(model || '');
  for (const rule of MODEL_PRICING) {
    if (rule.match.test(m)) return rule;
  }
  if (agent === 'claude-code') return MODEL_PRICING[1];
  if (agent === 'codex') return MODEL_PRICING[3];
  if (agent === 'antigravity') return MODEL_PRICING[6];
  return DEFAULT_PRICING;
}

export function estimateSessionCostUsd(session) {
  const input = Number(session.inputTokens || 0);
  const output = Number(session.outputTokens || 0);
  if (input <= 0 && output <= 0) return 0;
  const pricing = lookupModelPricing(session.model, session.agent);
  const cost = (input / 1e6) * pricing.inputPerM + (output / 1e6) * pricing.outputPerM;
  return Number(cost.toFixed(4));
}

export function classifyEfficiency(session) {
  const turns = Number(session.userTurns || 0);
  const msgs = Number(session.messageCount || 0);
  const inTok = Number(session.inputTokens || 0);

  if (turns >= 30 || msgs >= 100 || inTok >= 80_000_000) {
    return { tier: 'heavy', label: '超长拉锯', hint: '轮次或上下文偏重，建议适时 /compact 或拆分新会话' };
  }
  if (turns >= 12 || msgs >= 36) {
    return { tier: 'moderate', label: '常规迭代', hint: '多轮协作开发' };
  }
  return { tier: 'focused', label: '高效聚焦', hint: '短轮次快速闭环' };
}

export function computeEfficiencySummary(sessions) {
  let totalCostUsd = 0;
  let totalTurns = 0;
  const tiers = { focused: 0, moderate: 0, heavy: 0 };
  const costByAgent = new Map();
  const costByProject = new Map();
  const heavySessions = [];

  for (const s of sessions) {
    const cost = estimateSessionCostUsd(s);
    const eff = classifyEfficiency(s);
    totalCostUsd += cost;
    totalTurns += Number(s.userTurns || 0);
    tiers[eff.tier]++;

    costByAgent.set(s.agentName, (costByAgent.get(s.agentName) || 0) + cost);
    const pn = s.projectName || '未归类';
    costByProject.set(pn, (costByProject.get(pn) || 0) + cost);

    if (eff.tier === 'heavy') {
      heavySessions.push({
        id: s.id,
        title: s.title,
        agentName: s.agentName,
        projectName: pn,
        userTurns: s.userTurns,
        messageCount: s.messageCount,
        tokens: (s.inputTokens || 0) + (s.outputTokens || 0),
        estimatedCostUsd: Number(cost.toFixed(2)),
      });
    }
  }

  heavySessions.sort((a, b) => b.messageCount - a.messageCount || b.tokens - a.tokens);

  return {
    totalCostUsd: Number(totalCostUsd.toFixed(2)),
    avgTurnsPerSession: sessions.length ? Number((totalTurns / sessions.length).toFixed(1)) : 0,
    tiers,
    costByAgent: [...costByAgent.entries()]
      .map(([name, costUsd]) => ({ name, costUsd: Number(costUsd.toFixed(2)) }))
      .sort((a, b) => b.costUsd - a.costUsd),
    costByProject: [...costByProject.entries()]
      .map(([name, costUsd]) => ({ name, costUsd: Number(costUsd.toFixed(2)) }))
      .sort((a, b) => b.costUsd - a.costUsd)
      .slice(0, 8),
    heavySessions: heavySessions.slice(0, 8),
  };
}
