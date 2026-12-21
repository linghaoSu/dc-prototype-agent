import { expect, it } from 'vitest';
import { figPlanPrompt, parseFigPlan } from '../src/prompts/fig-plan.js';
import type { FigPrototype, FigEditScope } from '../src/api/fig-prototype.js';

const scope: FigEditScope = { source: 'feishu', screen: 'deploy' };
const selected = { ...scope, node: 'deploy/submit' };
const doc = {
  screens: [
    {
      id: 'deploy',
      elements: [
        {
          id: 'deploy/submit',
          text: 'Submit',
          component: 'dao-button',
          fill: '#ffffff',
          action: 'submit',
          target: 'page-private',
        },
        { id: 'deploy/input', text: '', action: 'filter', dataset: { private: 'demo-private' } },
      ],
    },
  ],
  states: [{ id: 'confirm', elements: [{ id: 'confirm/ok', text: 'OK', action: 'submit' }] }],
  revision: 2,
  fileBase64: 'archive-private',
  requirement: { markdown: 'document-private' },
} as unknown as FigPrototype;
const change = (id: string, attributes: Record<string, unknown>) => ({
  action: 'edit',
  changes: [{ id, attributes }],
});
const read = (plan: unknown, context: FigEditScope = selected) =>
  parseFigPlan(JSON.stringify(plan), doc, context);

it('limits context to the selected instance, excluding raw archives, documents, data and actions', () => {
  const prompt = figPlanPrompt({ scope: selected, doc, title: 'Service', prompt: 'Rename to Verify' });
  expect(prompt).toContain('deploy/submit');
  expect(prompt).not.toMatch(/-private|deploy\/input|confirm\/ok/);
  expect(read(change(selected.node, { text: 'Verify', fill: '#ffffff' }))).toEqual(
    change(selected.node, { text: 'Verify' }),
  );
});

it('requires a visible target and a meaningful, typed edit', () => {
  const bad = [
    change('deploy/input', { text: 'x' }),
    change('confirm/ok', { text: 'x' }),
    change(selected.node, { text: 'Submit' }),
    change(selected.node, { fontWeight: 567 }),
    change(selected.node, { text: '<script>' }),
    change(selected.node, { x: 12 }),
    change(selected.node, { fill: 'url(file)' }),
    change(selected.node, { action: 'delete' }),
    change(selected.node, { text: ' ' }),
    { action: 'restore', revision: 1 },
    { action: 'generate' },
    { action: 'generate', onlyScreen: 'deploy' },
    { action: 'edit', changes: [] },
    {
      action: 'edit',
      changes: [
        { id: selected.node, attributes: { text: 'A' } },
        { id: selected.node, attributes: { text: 'B' } },
      ],
    },
  ];
  for (const plan of bad) expect(() => read(plan)).toThrow();
  expect(() => read(change('deploy/input', { text: 'x' }), scope)).toThrow();
  const confirm = { source: 'draft' as const, screen: 'confirm' };
  expect(read(change('confirm/ok', { text: 'Confirm' }), confirm)).toMatchObject({ action: 'edit' });
});

it('allows clarification without a write, fresh generation and a refresh scoped to an existing board', () => {
  expect(parseFigPlan('{"action":"generate"}', null, { source: 'draft' })).toEqual({ action: 'generate' });
  expect(read({ action: 'clarify', question: 'Which group?' })).toEqual({
    action: 'clarify',
    question: 'Which group?',
  });
  expect(read({ action: 'generate', onlyScreen: 'deploy' }, scope)).toEqual({
    action: 'generate',
    onlyScreen: 'deploy',
  });
  expect(() => read({ action: 'generate', onlyScreen: 'confirm' }, scope)).toThrow();
  expect(() => read({ action: 'generate' }, { ...scope, expectedDigest: 'invalid' })).toThrow();
});
