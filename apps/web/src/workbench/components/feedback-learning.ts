import type { MemoryEntry, WorkbenchLocale } from '../types';

export interface ExtractedFeedbackRule {
  title: string;
  description: string;
}

const FEEDBACK_SIGNAL_RE =
  /(不要|不能|别用|应该|改成|改为|统一|记住|以后|默认|必须|漏了|遗漏|缺少|不对|反了|太窄|压扁|悬浮|常驻|don'?t|never|always|should|instead of|missing|forgot|change .+ to|prefer)/i;

const DISABLED_MEMORIES_PREFIX = 'wb:disabled-memories:';

/**
 * Silently detects user corrections, omissions, or rejection feedback from
 * chat messages so they can be captured as project-global knowledge without
 * interrupting the conversation.
 */
export function extractFeedbackLearningRule(userText: string): ExtractedFeedbackRule | null {
  const cleaned = userText.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 6 || cleaned.length > 400) return null;
  if (!FEEDBACK_SIGNAL_RE.test(cleaned)) return null;

  const title = cleaned.length > 48 ? `${cleaned.slice(0, 48).trim()}…` : cleaned;
  return {
    title,
    description: cleaned,
  };
}

export function loadDisabledMemoryIds(projectId: string): string[] {
  try {
    const raw = window.localStorage.getItem(`${DISABLED_MEMORIES_PREFIX}${projectId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveDisabledMemoryIds(projectId: string, ids: readonly string[]): void {
  try {
    window.localStorage.setItem(`${DISABLED_MEMORIES_PREFIX}${projectId}`, JSON.stringify([...new Set(ids)]));
  } catch {
    // Ignore storage errors
  }
}

export async function fetchDisabledMemoryIds(projectId: string): Promise<string[] | null> {
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/memory-preferences`, {
      credentials: 'same-origin',
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { disabledIds?: unknown };
    if (!Array.isArray(data.disabledIds)) return null;
    const ids = data.disabledIds.filter((x): x is string => typeof x === 'string');
    saveDisabledMemoryIds(projectId, ids);
    return ids;
  } catch {
    return null;
  }
}

export async function persistDisabledMemoryIds(projectId: string, ids: readonly string[]): Promise<boolean> {
  const unique = [...new Set(ids)];
  saveDisabledMemoryIds(projectId, unique);
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/memory-preferences`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabledIds: unique }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export function buildProjectMemoryPromptContext(
  memories: readonly MemoryEntry[],
  disabledIds: readonly string[],
  locale: WorkbenchLocale = 'zh',
): string {
  const disabled = new Set(disabledIds);
  const active = memories.filter((m) => !disabled.has(m.id)).slice(0, 12);
  if (active.length === 0) return '';

  const header =
    locale === 'en'
      ? '[Project-Global Learned Feedback & Conventions — apply automatically]'
      : '【项目全局反馈与沉淀规范（请自动遵循）】';
  const lines = active.map((m, idx) => `${idx + 1}. ${m.title[locale]}：${m.description[locale]}`);
  return `${header}\n${lines.join('\n')}`;
}
