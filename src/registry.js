import { readFileSync, existsSync } from 'node:fs';
import * as claudeCode from './adapters/claude-code.js';
import * as codex from './adapters/codex.js';
import * as antigravity from './adapters/antigravity.js';
import * as opencode from './adapters/opencode.js';
import * as copilot from './adapters/copilot.js';
import * as geminiCli from './adapters/gemini-cli.js';
import { createJsonlAdapter } from './adapters/generic-jsonl.js';
import {
  appSupportDir,
  createClineFamilyAdapter,
  createCursorLikeAdapter,
  createVsCodeCopilotAdapter,
} from './adapters/vscode-family.js';
import { HOME, joinPath } from './utils.js';

export const USER_CONFIG_PATH = joinPath(HOME, '.agent-lens.json');

function expandHome(p) {
  if (typeof p !== 'string') return '';
  if (p === '~') return HOME;
  if (p.startsWith('~/') || p.startsWith('~\\')) return joinPath(HOME, p.slice(2));
  return p;
}

function wrapCore(mod, category) {
  return { ...mod, category };
}

export const BUILTIN_ADAPTERS = [
  // 深度定制专属适配器
  wrapCore(claudeCode, 'CLI'),
  wrapCore(codex, 'CLI'),
  wrapCore(antigravity, 'IDE / Agent'),
  wrapCore(opencode, 'CLI'),
  wrapCore(copilot, 'CLI'),
  wrapCore(geminiCli, 'CLI'),

  // 主流 IDE & 插件适配器
  createCursorLikeAdapter({ id: 'cursor', displayName: 'Cursor', color: '#06B6D4', appName: 'Cursor' }),
  createVsCodeCopilotAdapter(),
  createCursorLikeAdapter({ id: 'trae', displayName: 'TRAE', color: '#22C55E', appName: 'Trae' }),
  createClineFamilyAdapter({
    id: 'cline',
    displayName: 'Cline',
    color: '#F97316',
    extensionId: 'saoudrizwan.claude-dev',
  }),
  createClineFamilyAdapter({
    id: 'roo-code',
    displayName: 'Roo Code',
    color: '#EC4899',
    extensionId: 'rooveterinaryinc.roo-cline',
  }),

  // 通用主流 CLI / Desktop Agent 适配器（自动探测）
  createJsonlAdapter({
    id: 'claude-desktop',
    displayName: 'Claude Desktop',
    color: '#E88B68',
    category: 'Desktop',
    paths: [appSupportDir('Claude', 'local-agent-mode-sessions')],
    maxDepth: 4,
  }),
  createJsonlAdapter({
    id: 'qwen-code',
    displayName: 'Qwen Code',
    color: '#6366F1',
    category: 'CLI',
    paths: [joinPath(HOME, '.qwen', 'projects')],
  }),
  createJsonlAdapter({
    id: 'kimi-code',
    displayName: 'Kimi Code / CLI',
    color: '#14B8A6',
    category: 'CLI',
    paths: [joinPath(HOME, '.kimi-code', 'sessions'), joinPath(HOME, '.kimi', 'sessions')],
  }),
  createJsonlAdapter({
    id: 'qoder',
    displayName: 'Qoder CLI',
    color: '#8B5CF6',
    category: 'CLI',
    paths: [joinPath(HOME, '.qoder', 'projects')],
  }),
  createJsonlAdapter({
    id: 'openclaw',
    displayName: 'OpenClaw',
    color: '#EF4444',
    category: 'CLI',
    paths: [joinPath(HOME, '.openclaw', 'agents')],
  }),
  createJsonlAdapter({
    id: 'workbuddy',
    displayName: 'WorkBuddy / CodeBuddy',
    color: '#0EA5E9',
    category: 'CLI',
    paths: [
      joinPath(HOME, '.workbuddy-ai', 'projects'),
      joinPath(HOME, '.workbuddy', 'projects'),
      joinPath(HOME, '.codebuddy', 'projects'),
      joinPath(HOME, '.codebuddy', 'sessions'),
    ],
  }),
];

function loadCustomAdapters() {
  if (!existsSync(USER_CONFIG_PATH)) return [];
  try {
    const raw = JSON.parse(readFileSync(USER_CONFIG_PATH, 'utf8'));
    const list = Array.isArray(raw.customAgents) ? raw.customAgents : [];
    const adapters = [];
    for (const item of list) {
      if (!item || typeof item.id !== 'string' || !Array.isArray(item.paths)) continue;
      adapters.push(
        createJsonlAdapter({
          id: item.id,
          displayName: item.displayName || item.id,
          color: item.color || '#94A3B8',
          category: item.category || 'Custom',
          paths: item.paths.map(expandHome).filter(Boolean),
          maxDepth: Number(item.maxDepth) || 3,
        })
      );
    }
    return adapters;
  } catch {
    return [];
  }
}

export function getAllAdapters() {
  const custom = loadCustomAdapters();
  const seen = new Set();
  const merged = [];
  for (const a of [...BUILTIN_ADAPTERS, ...custom]) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    merged.push(a);
  }
  return merged;
}
