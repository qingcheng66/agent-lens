import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { HOME, joinPath } from './utils.js';

export const PROMPTS_PATH = joinPath(HOME, '.agent-lens', 'prompts.json');

function readStore() {
  if (!existsSync(PROMPTS_PATH)) return [];
  try {
    const raw = JSON.parse(readFileSync(PROMPTS_PATH, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function writeStore(list) {
  mkdirSync(dirname(PROMPTS_PATH), { recursive: true });
  writeFileSync(PROMPTS_PATH, JSON.stringify(list, null, 2), 'utf8');
}

export function listPrompts() {
  return readStore().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function addPrompt({ title, content, tags = [], sourceAgent = null, sourceProject = null, sourceSessionId = null }) {
  const cleanContent = String(content || '').trim();
  if (!cleanContent) throw new Error('Prompt content is required');
  const cleanTitle = String(title || '').trim() || cleanContent.split(/\r?\n/)[0].slice(0, 48);
  const cleanTags = (Array.isArray(tags) ? tags : String(tags || '').split(/[,，\s]+/))
    .map((t) => String(t).trim())
    .filter(Boolean)
    .slice(0, 8);

  const list = readStore();
  const item = {
    id: `prm_${randomBytes(6).toString('hex')}`,
    title: cleanTitle,
    content: cleanContent,
    tags: cleanTags,
    sourceAgent: sourceAgent || null,
    sourceProject: sourceProject || null,
    sourceSessionId: sourceSessionId || null,
    createdAt: Date.now(),
  };
  list.unshift(item);
  writeStore(list);
  return item;
}

export function deletePrompt(id) {
  const list = readStore();
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) return false;
  writeStore(next);
  return true;
}
