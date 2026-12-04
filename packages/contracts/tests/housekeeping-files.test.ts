import { describe, expect, it } from 'vitest';
import { isHousekeepingProjectFile } from '../src/runtime/housekeeping-files.js';

describe('isHousekeepingProjectFile', () => {
  it.each([
    'AGENTS.md',
    'CLAUDE.md',
    'docs/agents.md',
    '.od/state.json',
    'pages/.cache/index.html',
    'vendor/acme-ds/preview/buttons.html',
    'vendor/lib/app.js',
    'node_modules/x/index.html',
    'od-snapshots/spec/main.png',
    'od-flow/flow.json',
    'od-spec/draft.json',
    'index.html.artifact.json',
    './AGENTS.md',
    'Vendor\\lib\\x.css',
  ])('treats %s as housekeeping', (file) => {
    expect(isHousekeepingProjectFile(file)).toBe(true);
  });

  it.each([
    'index.html',
    'pages/orders.html',
    'docs/plan.md',
    'attachments/pasted-20261116-101500.png',
    'pages/orders.variants/a.html',
    'preview/colors.html',
    'agents-guide.md',
  ])('keeps %s openable', (file) => {
    expect(isHousekeepingProjectFile(file)).toBe(false);
  });

  it('rejects empty and non-string input as not housekeeping', () => {
    expect(isHousekeepingProjectFile('')).toBe(false);
    expect(isHousekeepingProjectFile(null)).toBe(false);
  });
});
