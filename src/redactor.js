import { HOME } from './utils.js';

export const REDACT_RULES = [
  {
    id: 'secrets',
    label: 'API Key / 私钥 / Token',
    description: 'OpenAI/Anthropic/GitHub/AWS/Google/Slack 密钥、Bearer Token、PEM 私钥块',
    defaultEnabled: true,
  },
  {
    id: 'jwt',
    label: 'JWT 令牌',
    description: '三段式 eyJ... JSON Web Token',
    defaultEnabled: true,
  },
  {
    id: 'credentials',
    label: '高熵密码 / 密钥赋值',
    description: 'password / secret / token / api_key 等字段赋值中的随机凭据',
    defaultEnabled: true,
  },
  {
    id: 'paths',
    label: '本机用户路径',
    description: '将 /Users/<name>、/home/<name>、C:\\Users\\<name> 脱敏为 ~',
    defaultEnabled: true,
  },
  {
    id: 'emails',
    label: '邮箱地址',
    description: '隐藏个人与企业邮箱地址',
    defaultEnabled: true,
  },
  {
    id: 'phones',
    label: '手机号',
    description: '隐藏 11 位中国大陆手机号',
    defaultEnabled: true,
  },
  {
    id: 'ips',
    label: '内网 IP 地址',
    description: '隐藏 10.x / 172.16-31.x / 192.168.x 私网地址',
    defaultEnabled: true,
  },
];

export const DEFAULT_RULE_IDS = REDACT_RULES.filter((r) => r.defaultEnabled).map((r) => r.id);

function shannonEntropy(str) {
  const freq = new Map();
  for (const ch of str) freq.set(ch, (freq.get(ch) || 0) + 1);
  let ent = 0;
  for (const count of freq.values()) {
    const p = count / str.length;
    ent -= p * Math.log2(p);
  }
  return ent;
}

function maskPreview(raw) {
  const clean = String(raw).replace(/\s+/g, ' ');
  if (clean.length <= 28) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-6)}`;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(input, enabledRuleIds = DEFAULT_RULE_IDS) {
  const enabled = new Set(enabledRuleIds);
  let text = String(input ?? '');
  const byRule = Object.fromEntries(REDACT_RULES.map((r) => [r.id, 0]));
  const samples = [];
  const seenSamples = new Set();

  const record = (ruleId, before, after) => {
    byRule[ruleId] = (byRule[ruleId] || 0) + 1;
    const key = `${ruleId}:${before.slice(0, 32)}`;
    if (samples.length < 24 && !seenSamples.has(key)) {
      seenSamples.add(key);
      samples.push({ rule: ruleId, before: maskPreview(before), after });
    }
  };

  const applyRegex = (ruleId, regex, replacementOrFn) => {
    if (!enabled.has(ruleId)) return;
    text = text.replace(regex, (...args) => {
      const match = args[0];
      const replaced = typeof replacementOrFn === 'function' ? replacementOrFn(...args) : replacementOrFn;
      if (replaced !== match) record(ruleId, match, replaced);
      return replaced;
    });
  };

  // 1. Secrets & Private Keys
  applyRegex(
    'secrets',
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[PRIVATE_KEY_REDACTED]'
  );
  applyRegex(
    'secrets',
    /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g,
    '[API_KEY_REDACTED]'
  );
  applyRegex(
    'secrets',
    /(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi,
    (_, prefix) => `${prefix}[TOKEN_REDACTED]`
  );

  // 2. JWT tokens
  applyRegex(
    'jwt',
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[JWT_REDACTED]'
  );

  // 3. High-entropy credentials in key=value or "key": "value" assignments
  applyRegex(
    'credentials',
    /((?:api[_-]?key|secret|token|password|passwd|access[_-]?key|client[_-]?secret|auth[_-]?token)["']?\s*[:=]\s*["']?)([A-Za-z0-9_./+=-]{12,})(["']?)/gi,
    (full, prefix, val, suffix) => {
      if (val.includes('REDACTED') || /^(?:true|false|null|undefined|localhost|example)/i.test(val)) {
        return full;
      }
      if (val.length >= 16 && shannonEntropy(val) >= 3.2) {
        return `${prefix}[SECRET_REDACTED]${suffix}`;
      }
      return full;
    }
  );

  // 4. Local user home paths
  if (enabled.has('paths')) {
    if (HOME && HOME.length > 3) {
      applyRegex('paths', new RegExp(escapeRegExp(HOME), 'g'), '~');
    }
    applyRegex('paths', /\/(?:Users|home)\/[A-Za-z0-9._-]+/g, '~');
    applyRegex('paths', /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, '~');
  }

  // 5. Email addresses
  applyRegex(
    'emails',
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '[EMAIL_REDACTED]'
  );

  // 6. Mainland China mobile numbers
  applyRegex(
    'phones',
    /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    '[PHONE_REDACTED]'
  );

  // 7. Internal / private IPv4 addresses
  applyRegex(
    'ips',
    /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    '[INTERNAL_IP]'
  );

  const totalHits = Object.values(byRule).reduce((a, b) => a + b, 0);
  return { text, totalHits, byRule, samples };
}

export function redactSessionData(session, messages, enabledRuleIds = DEFAULT_RULE_IDS) {
  const byRule = Object.fromEntries(REDACT_RULES.map((r) => [r.id, 0]));
  const samples = [];
  const seen = new Set();

  const merge = (res) => {
    for (const [k, v] of Object.entries(res.byRule)) byRule[k] = (byRule[k] || 0) + v;
    for (const s of res.samples) {
      const key = `${s.rule}:${s.before}`;
      if (samples.length < 24 && !seen.has(key)) {
        seen.add(key);
        samples.push(s);
      }
    }
    return res.text;
  };

  const safeSession = {
    ...session,
    title: merge(redactText(session.title || '', enabledRuleIds)),
    cwd: session.cwd ? merge(redactText(session.cwd, enabledRuleIds)) : null,
    sourcePath: null, // never leak raw local filesystem source path in redacted exports
  };

  const safeMessages = messages.map((m) => ({
    ...m,
    text: merge(redactText(m.text || '', enabledRuleIds)),
  }));

  const totalHits = Object.values(byRule).reduce((a, b) => a + b, 0);
  return {
    session: safeSession,
    messages: safeMessages,
    report: {
      totalHits,
      byRule,
      samples,
      enabledRules: [...enabledRuleIds],
    },
  };
}
