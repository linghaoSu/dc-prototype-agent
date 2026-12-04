import { describe, expect, it } from 'vitest';

import {
  addPreviewRuntimeIssue,
  previewRuntimeFixPrompt,
  previewRuntimeIssueFrom,
  previewRuntimeIssuePage,
  previewRuntimeBannerVisible,
  recordPreviewRuntimeIssue,
} from '../../src/runtime/preview-runtime-issues';

const base = { type: 'od:preview-observability', version: 1 } as const;

describe('preview runtime issues', () => {
  it('turns a script error into a located issue without transport noise', () => {
    expect(previewRuntimeIssueFrom({
      ...base,
      event: 'runtime_error',
      name: 'TypeError',
      message: "Cannot set properties of null (setting 'innerHTML')",
      source_url: 'http://host/api/projects/p1/preview/scope123/app.js?v=3',
      line: 76,
    })).toEqual({
      kind: 'script',
      message: "TypeError: Cannot set properties of null (setting 'innerHTML')",
      location: 'app.js:76',
    });
  });

  it('keeps inline-script errors without a file and ignores non-failures', () => {
    expect(previewRuntimeIssueFrom({ ...base, event: 'runtime_error', message: 'boom', source_url: 'about:srcdoc' }))
      .toEqual({ kind: 'script', message: 'boom', location: null });
    expect(previewRuntimeIssueFrom({ ...base, event: 'white_screen' })).toBeNull();
    expect(previewRuntimeIssueFrom({ ...base, event: 'console_error', message: 'noise' })).toBeNull();
  });

  it('reports a failed project asset by its path', () => {
    expect(previewRuntimeIssueFrom({
      ...base,
      event: 'resource_error',
      resource_tag: 'img',
      resource_url: 'http://host/api/projects/p1/raw/assets/logo.svg',
    })).toEqual({ kind: 'resource', message: 'img failed to load', location: 'assets/logo.svg' });
  });

  it('dedupes and bounds the list', () => {
    const issue = { kind: 'script' as const, message: 'x', location: null };
    let list = addPreviewRuntimeIssue([], issue);
    list = addPreviewRuntimeIssue(list, issue);
    expect(list).toHaveLength(1);
    for (let i = 0; i < 20; i += 1) list = addPreviewRuntimeIssue(list, { ...issue, message: `m${i}` });
    expect(list).toHaveLength(8);
  });

  it('builds a follow-up naming every problem', () => {
    const prompt = previewRuntimeFixPrompt('index.html', [
      { kind: 'script', message: 'TypeError: x', location: 'app.js:3' },
      { kind: 'resource', message: 'img failed to load', location: 'assets/logo.svg' },
    ]);
    expect(prompt).toContain('index.html');
    expect(prompt).toContain('- Script error: TypeError: x (app.js:3)');
    expect(prompt).toContain('- Failed to load: img failed to load (assets/logo.svg)');
  });

  it('attributes an issue to the document that reported it, falling back to the shown file', () => {
    expect(previewRuntimeIssuePage({ ...base, event: 'runtime_error', message: 'x', document_url: 'http://host/api/projects/p1/raw/pages/detail.html?v=2&r=0' }, 'index.html'))
      .toBe('pages/detail.html');
    expect(previewRuntimeIssuePage({ ...base, event: 'runtime_error', message: 'x', document_url: 'http://host/api/projects/p1/preview/scope9/pages/a%20b.htm' }, 'index.html'))
      .toBe('pages/a b.htm');
    expect(previewRuntimeIssuePage({ ...base, event: 'runtime_error', message: 'x' }, 'index.html')).toBe('index.html');
    expect(previewRuntimeIssuePage({ ...base, event: 'runtime_error', message: 'x', document_url: 'http://host/api/projects/p1/raw/assets/' }, 'index.html')).toBe('index.html');
  });

  it('starts a new list when a different document reports', () => {
    const a = { kind: 'script' as const, message: 'a', location: null };
    const b = { kind: 'resource' as const, message: 'img failed to load', location: 'x.png' };
    let log = recordPreviewRuntimeIssue(null, a, 'index.html');
    log = recordPreviewRuntimeIssue(log, a, 'index.html');
    expect(log).toEqual({ page: 'index.html', issues: [a] });
    log = recordPreviewRuntimeIssue(log, b, 'detail.html');
    expect(log).toEqual({ page: 'detail.html', issues: [b] });
  });

  it('shows the banner for resource-only failures and for a blocked asset', () => {
    expect(previewRuntimeBannerVisible([], false)).toBe(false);
    expect(previewRuntimeBannerVisible([{ kind: 'resource', message: 'img failed to load', location: 'x.png' }], false)).toBe(true);
    expect(previewRuntimeBannerVisible([], true)).toBe(true);
  });

  it('includes a blocked asset in the follow-up without repeating it as a failed load', () => {
    const prompt = previewRuntimeFixPrompt('index.html', [
      { kind: 'resource', message: 'img failed to load', location: 'assets/hero.png' },
      { kind: 'script', message: 'TypeError: y', location: null },
    ], 'assets/hero.png');
    expect(prompt).toContain('- Blocked asset: assets/hero.png');
    expect(prompt).not.toContain('- Failed to load: img failed to load (assets/hero.png)');
    expect(prompt).toContain('- Script error: TypeError: y');
  });
});
