// `od project outline …` against a fake daemon: the same routes as the web,
// `--json`, the ops each verb sends and the exit codes.

import { describe, expect, it } from 'vitest';
import type { ProjectOutlineResponse } from '@open-design/contracts';

import { formatProjectOutline, runProjectOutlineCli } from '../../src/cli/outline.js';

const OUTLINE: ProjectOutlineResponse = {
  schema: 1,
  writable: true,
  requirements: { status: 'confirmed', current: 2, pending: null },
  items: [
    { path: 'docs/requirements.md', name: 'requirements.md', kind: 'requirements', section: 'requirements', parent: null, children: [], pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null, fileKind: 'text', size: 1, mtime: 1, requirementsLink: null, openAnnotations: 0, annotationsNeedingReview: 0 },
    { path: 'a.html', name: 'a.html', kind: 'page', section: 'pages', parent: null, children: ['a.variants/x.html'], pinned: true, archived: false, rank: null, title: '首页', group: null, note: null, feature: null, fileKind: 'html', size: 1, mtime: 1, requirementsLink: 'stale', openAnnotations: 2, annotationsNeedingReview: 2 },
    { path: 'a.variants/x.html', name: 'x.html', kind: 'variant', section: 'pages', parent: 'a.html', children: [], pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null, fileKind: 'html', size: 1, mtime: 1, requirementsLink: null, openAnnotations: 0, annotationsNeedingReview: 0 },
    { path: 'b.html', name: 'b.html', kind: 'page', section: 'pages', parent: null, children: [], pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null, fileKind: 'html', size: 1, mtime: 1, requirementsLink: null, openAnnotations: 0, annotationsNeedingReview: 0 },
    { path: 'AGENTS.md', name: 'AGENTS.md', kind: 'system', section: 'system', parent: null, children: [], pinned: false, archived: false, rank: null, title: null, group: null, note: null, feature: null, fileKind: 'text', size: 1, mtime: 1, requirementsLink: null, openAnnotations: 0, annotationsNeedingReview: 0 },
  ],
  sections: [
    { id: 'requirements', items: ['docs/requirements.md'] },
    { id: 'pages', items: ['a.html', 'b.html'] },
    { id: 'archive', items: [] },
    { id: 'system', items: ['AGENTS.md'] },
  ],
};

function harness(status = 200, body: unknown = OUTLINE) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, out, err, deps: { baseUrl: async () => 'http://daemon.test', fetch: fetchImpl, env: {}, stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } };
}

describe('od project outline', () => {
  it('show prints sections, children and hides system files without --all', () => {
    const text = formatProjectOutline(OUTLINE);
    expect(text).toContain('requirements document: confirmed · current v2');
    expect(text).toContain('首页 (a.html)  [pinned · document updated · 2 awaiting review]');
    expect(text).toContain('    a.variants/x.html');
    expect(text).toContain('1 hidden (--all to list)');
    expect(formatProjectOutline(OUTLINE, { all: true })).toContain('AGENTS.md');
  });

  it('show --json prints the route body', async () => {
    const h = harness();
    expect(await runProjectOutlineCli(['p1', '--json'], h.deps)).toBe(0);
    expect(h.calls).toEqual([{ method: 'GET', path: '/api/projects/p1/outline', body: undefined }]);
    expect(JSON.parse(h.out.join(''))).toEqual(OUTLINE);
  });

  it.each([
    [['p1', 'pin', 'b.html'], { op: 'pin', path: 'b.html', value: true }],
    [['p1', 'unpin', 'a.html'], { op: 'pin', path: 'a.html', value: false }],
    [['p1', 'archive', 'b.html'], { op: 'archive', path: 'b.html', value: true }],
    [['p1', 'unarchive', 'b.html'], { op: 'archive', path: 'b.html', value: false }],
    [['p1', 'set', 'b.html', '--title', '列表', '--note', ''], { op: 'set', path: 'b.html', title: '列表', note: null }],
    [['p1', 'move', 'old.html', 'new.html'], { op: 'move', from: 'old.html', to: 'new.html' }],
    [['p1', 'move', 'pages', 'screens', '--folder'], { op: 'moveFolder', from: 'pages', to: 'screens' }],
  ])('%j posts one op', async (args, op) => {
    const h = harness();
    expect(await runProjectOutlineCli([...args, '--json'], h.deps)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/projects/p1/outline', body: { ops: [op] } }]);
  });

  it('reorder puts the named paths first and keeps the rest', async () => {
    const h = harness();
    expect(await runProjectOutlineCli(['p1', 'reorder', 'pages', 'b.html'], h.deps)).toBe(0);
    expect(h.calls[1]).toEqual({ method: 'POST', path: '/api/projects/p1/outline', body: { ops: [{ op: 'reorder', section: 'pages', paths: ['b.html', 'a.html'] }] } });
  });

  it('usage errors exit 2; a Reporter (403) exits 4', async () => {
    expect(await runProjectOutlineCli([], harness().deps)).toBe(2);
    expect(await runProjectOutlineCli(['p1', 'pin'], harness().deps)).toBe(2);
    expect(await runProjectOutlineCli(['p1', 'set', 'a.html'], harness().deps)).toBe(2);
    expect(await runProjectOutlineCli(['p1', 'reorder', 'pages', 'zzz.html'], harness().deps)).toBe(2);
    const h = harness(403, { error: { code: 'FORBIDDEN', message: 'read-only' } });
    expect(await runProjectOutlineCli(['p1', 'archive', 'a.html', '--json'], h.deps)).toBe(4);
    expect(JSON.parse(h.out.join(''))).toEqual({ error: { code: 'FORBIDDEN', message: 'read-only' } });
  });
});
