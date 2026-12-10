export interface ParsedQuestionOption {
  label: string;
  value: string;
}

export interface ParsedQuestionItem {
  id: string;
  label: string;
  type: 'radio' | 'checkbox';
  defaultValue?: string | string[];
  required?: boolean;
  options: ParsedQuestionOption[];
}

export interface ParsedQuestionFormResult {
  beforeText: string;
  questions: ParsedQuestionItem[];
  afterText: string;
}

function normalizeQuestions(raw: unknown): ParsedQuestionItem[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const list = (raw as { questions?: unknown }).questions;
  if (!Array.isArray(list) || list.length === 0) return null;

  const out: ParsedQuestionItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options: ParsedQuestionOption[] = rawOpts
      .map((opt) => {
        if (typeof opt === 'string') return { label: opt, value: opt };
        if (opt && typeof opt === 'object') {
          const o = opt as Record<string, unknown>;
          const optLabel = typeof o.label === 'string' ? o.label.trim() : '';
          const optVal = typeof o.value === 'string' ? o.value.trim() : optLabel;
          if (optLabel) return { label: optLabel, value: optVal || optLabel };
        }
        return null;
      })
      .filter((x): x is ParsedQuestionOption => x !== null);

    if (!label || options.length === 0) continue;
    const type: 'radio' | 'checkbox' = rec.type === 'checkbox' || rec.type === 'multi' ? 'checkbox' : 'radio';
    const defaultValue =
      typeof rec.default === 'string' || Array.isArray(rec.default)
        ? (rec.default as string | string[])
        : undefined;
    out.push({
      id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `q_${i + 1}`,
      label,
      type,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(typeof rec.required === 'boolean' ? { required: rec.required } : {}),
      options,
    });
  }
  return out.length > 0 ? out : null;
}

/**
 * Extracts a structured `{ "questions": [...] }` payload from either a
 * `<question-form>...</question-form>` block or an inline JSON object inside
 * an assistant message so the UI can render interactive radio/checkbox choices.
 */
export function parseQuestionFormMessage(text: string): ParsedQuestionFormResult | null {
  const tagMatch = /<question-form\b[^>]*>([\s\S]*?)<\/question-form>/i.exec(text);
  if (tagMatch) {
    const inner = (tagMatch[1] ?? '').trim();
    try {
      const parsed = JSON.parse(inner);
      const questions = normalizeQuestions(parsed);
      if (questions) {
        return {
          beforeText: text.slice(0, tagMatch.index).trim(),
          questions,
          afterText: text.slice(tagMatch.index + tagMatch[0].length).trim(),
        };
      }
    } catch {
      // Fall through to XML/bare JSON handling
    }
  }

  // Detect bare JSON `{ "questions": [ ... ] }` embedded in text
  const keyIdx = text.indexOf('"questions"');
  if (keyIdx === -1) return null;
  const openBrace = text.lastIndexOf('{', keyIdx);
  if (openBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let closeBrace = -1;
  for (let i = openBrace; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  if (closeBrace === -1) return null;

  const candidate = text.slice(openBrace, closeBrace + 1);
  try {
    const parsed = JSON.parse(candidate);
    const questions = normalizeQuestions(parsed);
    if (!questions) return null;
    return {
      beforeText: text.slice(0, openBrace).trim(),
      questions,
      afterText: text.slice(closeBrace + 1).trim(),
    };
  } catch {
    return null;
  }
}
