import type { FigElement, FigRecordFlow } from '@open-design/contracts';
import { expect, it } from 'vitest';
import { canTransition, formRecord, recordPrompt, transitionRecord } from '../../src/workbench/views/FigRecords';

const flow: FigRecordFlow = {
  key: 'number',
  status: 'state',
  view: 'create',
  defaults: { state: '待处理', owner: '成员一' },
  transition: { from: '待处理', to: '完成' },
};
const rows = [
  { number: 'C1', state: '完成', type: '文档' },
  { number: 'B2', state: '待处理', type: '表格' },
];
const field = {
  x: 0,
  y: 0,
  width: 260,
  height: 30,
  radius: 2,
  fill: '',
  text: '',
  fontSize: 12,
  fontWeight: 400,
  color: '',
};
const key: FigElement = {
  ...field,
  id: 'code-input',
  kind: 'input',
  name: '编号',
  dataKey: 'number',
  required: true,
  hints: { recordField: true, maxLength: 3 },
};
const choice: FigElement = {
  ...field,
  id: 'type-select',
  kind: 'select',
  name: '类型',
  dataKey: 'type',
  required: true,
  options: ['文档', '表格'],
  hints: { recordField: true },
};
const form = (code: string, option: string) =>
  formRecord(flow, rows, [choice, key], (n) => (n === key ? code : option));

it('validates typed fields and preserves the requirement defaults independently of order', () => {
  expect(form('  ', '')).toEqual({
    error: '请选择类型',
    errors: { 'type-select': '请选择类型', 'code-input': '请填写编号' },
  });
  expect(form('  ', '表格')).toEqual({ error: '请填写编号', errors: { 'code-input': '请填写编号' } });
  expect(form('C1 ', '文档')).toMatchObject({ error: '编号已存在' });
  expect(form('1234', '文档')).toMatchObject({ error: '编号最多 3 个字符' });
  expect(form('C2', '')).toMatchObject({ error: '请选择类型' });
  expect(form('C2', '旧值')).toMatchObject({ error: '请重新选择类型' });
  expect(form(' A3 ', '文档')).toEqual({
    record: { number: 'A3', type: '文档', owner: '成员一', state: '待处理' },
  });
  expect(rows).toHaveLength(2);
  expect(flow.defaults).toEqual({ owner: '成员一', state: '待处理' });
});

it('ignores non-field layers and keeps the primary key independent of a renamed label', () => {
  const fields: FigElement[] = [
    { ...key, name: '登记号' },
    { ...choice, dataKey: 'owner', hints: {} },
  ];
  expect(formRecord(flow, rows, fields, () => 'D4')).toEqual({
    record: { number: 'D4', owner: '成员一', state: '待处理' },
  });
  expect(formRecord(flow, rows, [choice], () => '文档')).toEqual({ error: '请填写首列对应的必填字段' });
});

it('replaces only the example, even with punctuation in a newly added record', () => {
  const prompt = { ...key, text: '确认处理「C1 · 文档」？', hints: { recordExample: 'C1 · 文档' } };
  const spec = { ...flow, transition: { ...flow.transition!, context: ['number', 'type'] } };
  expect(recordPrompt(spec, prompt, rows[1]!)).toBe('确认处理「B2 · 表格」？');
  expect(recordPrompt(spec, prompt, { number: '$&', type: '文档' })).toBe('确认处理「$& · 文档」？');
});

it('resolves the live row by key, keeps current values and cannot confirm twice', () => {
  const selected = { number: 'B2', state: '待处理', type: '旧值' };
  expect(canTransition(flow, selected)).toBe(true);
  expect(canTransition(flow, rows[0])).toBe(false);
  const result = transitionRecord(flow, rows, selected)!;
  expect(result.updated).toEqual({ number: 'B2', state: '完成', type: '表格' });
  expect(result.records[0]).toBe(rows[0]);
  expect(rows[1]!.state).toBe('待处理');
  expect(transitionRecord(flow, result.records, selected)).toBeUndefined();
  expect(transitionRecord(flow, [...rows, selected], selected)).toBeUndefined();
  expect(transitionRecord(flow, [], selected)).toBeUndefined();
  expect(transitionRecord(flow, rows)).toBeUndefined();
});
