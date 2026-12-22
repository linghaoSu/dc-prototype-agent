import type { FigElement, FigRecordFlow } from '@open-design/contracts';
import type { Row } from './FigTasks';

// Values come from the live slots of the opened FIG. Neither the field's
// localized title nor the order of painted layers is a database key.
export function formRecord(
  flow: FigRecordFlow,
  records: Row[],
  fields: FigElement[],
  value: (field: FigElement) => string,
): { record: Row } | { error: string; errors?: Record<string, string> } {
  const record: Row = { ...flow.defaults };
  const errors: Record<string, string> = Object.create(null);
  for (const field of fields) {
    const key = field.dataKey;
    if (!field.hints?.recordField || !key) continue;
    const next = value(field).trim();
    const limit = field.hints.maxLength;
    if (!next && field.required)
      errors[field.id] = (field.kind === 'select' ? '请选择' : '请填写') + field.name;
    else if (field.options && next && !field.options.includes(next))
      errors[field.id] = '请重新选择' + field.name;
    else if (typeof limit === 'number' && [...next].length > limit)
      errors[field.id] = field.name + '最多 ' + limit + ' 个字符';
    else if (next && (key === flow.key || field.hints.unique) && records.some((r) => r[key]?.trim() === next))
      errors[field.id] = field.name + '已存在';
    record[key] = next;
  }
  const first = Object.values(errors)[0];
  if (first) return { error: first, errors };
  if (!record[flow.key]) return { error: '请填写首列对应的必填字段' };
  return { record };
}

// Substitute the live selection in the saved text slot, keeping any
// surrounding copy the designer has edited on the confirmation frame.
export function recordPrompt(flow: FigRecordFlow, field: FigElement, record: Row) {
  const keys = flow.transition?.context;
  if (!keys?.length) return field.text;
  const current = keys.map((key) => record[key] || '—').join(' · ');
  const example = field.hints?.recordExample;
  return typeof example === 'string' && example && field.text.includes(example)
    ? field.text.replace(example, () => current)
    : field.text + ' ' + current;
}

export function canTransition(flow: FigRecordFlow, selected: Row | undefined): boolean {
  return !!(selected && flow.status && flow.transition && selected[flow.status] === flow.transition.from);
}

// Recheck the current row at confirmation. Pagination and sorting can
// change indices, so neither an index nor a stale modal owns a mutation.
export function transitionRecord(flow: FigRecordFlow, records: Row[], selected?: Row) {
  if (!selected || !flow.status || !flow.transition) return;
  const matches = records.filter((r) => r[flow.key] === selected[flow.key]);
  const [live] = matches;
  if (matches.length !== 1 || !live || !canTransition(flow, live)) return;
  const updated = { ...live, [flow.status]: flow.transition.to };
  return { updated, records: records.map((r) => (r === live ? updated : r)) };
}
