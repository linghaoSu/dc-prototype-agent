// H4 — MCP `get_spec`: the same `/api/projects/:id/spec[?screen=|?section=]`
// read as `od doc spec show`, with the subset passed through as
// `structuredContent` and a Markdown skim in `content`. A stub daemon stands in
// for every route.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSpec, SpecOutdatedReport } from '@open-design/contracts';

import { handleMcpToolCall, summarizeSpecForMcp } from '../src/mcp.js';
import { _resetMcpWorkspaceContextCacheForTests } from '../src/mcp-workspace-context.js';
import { buildDaemonFixtureSpec } from './project-spec/fixture.js';

const originalFetch = globalThis.fetch;
const BASE = 'http://127.0.0.1:19001';
const PROJECT = '11111111-1111-1111-1111-111111111111';

function spec(): ProjectSpec {
  return buildDaemonFixtureSpec({
    projectId: PROJECT,
    versionId: 'a'.repeat(40),
    flowSourceDigest: 'flow-digest-1',
    orderNodeId: 'page=pages%2Forder-list.html&state=&viewport=1440x900',
    approveNodeId: 'page=pages%2Fapprove.html&state=&viewport=1440x900',
  });
}

function report(full: ProjectSpec): SpecOutdatedReport {
  return {
    specFingerprint: full.fingerprint,
    workingVersionId: 'b'.repeat(40),
    flowSourceDigest: 'flow-digest-1',
    computedAt: '2026-11-02T09:00:00.000Z',
    newScreens: [{ nodeIds: [], file: 'pages/settings.html', title: '设置' }],
    sections: [
      { id: 'screen.order-list.fields', screenId: 'screen.order-list', kind: 'fields', reasons: [{ kind: 'element-missing', file: 'pages/order-list.html', elementIds: ['approve-note-input'] }] },
      { id: 'screen.order-list.rules', screenId: 'screen.order-list', kind: 'rules', reasons: [] },
    ],
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function stubDaemon(options: { missing?: boolean; legacyHtml?: boolean } = {}) {
  const full = spec();
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.endsWith('/api/workspace/directory')) return json({ items: [], activeWorkspaceId: null });
    if (url.endsWith('/api/mcp/install-info')) return json({ webBaseUrl: null });
    const u = new URL(url);
    if (u.pathname === `/api/projects/${PROJECT}/spec`) {
      if (options.missing) return json({ error: { code: 'SPEC_NOT_FOUND', message: 'none' }, legacyHtml: options.legacyHtml === true }, 404);
      const section = u.searchParams.get('section');
      const screen = u.searchParams.get('screen');
      if (section) {
        const found = [full.flow, full.overview, full.questions, ...full.screens.flatMap((s) => Object.values(s.sections))].find((entry) => entry?.id === section);
        if (!found) return json({ error: { code: 'SPEC_SECTION_NOT_FOUND', message: 'no such section' } }, 404);
        const owner = full.screens.find((s) => Object.values(s.sections).some((entry) => entry?.id === section));
        return json({ version: 2, projectId: full.projectId, fingerprint: full.fingerprint, section: found, ...(owner ? { screen: { id: owner.id, title: owner.title, file: owner.file } } : {}) });
      }
      if (screen) {
        const found = full.screens.find((s) => s.id === screen);
        if (!found) return json({ error: { code: 'SPEC_SCREEN_NOT_FOUND', message: 'no such screen' } }, 404);
        return json({ version: 2, projectId: full.projectId, fingerprint: full.fingerprint, meta: full.meta, screen: found });
      }
      return json(full);
    }
    if (u.pathname === `/api/projects/${PROJECT}/spec/outdated`) return json(report(full));
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { full, calls };
}

describe('public MCP get_spec', () => {
  afterEach(() => {
    _resetMcpWorkspaceContextCacheForTests();
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
  });

  it('returns the whole spec as structuredContent with a Markdown skim', async () => {
    const { full, calls } = stubDaemon();
    const result = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT });
    expect(result.isError).toBeUndefined();
    expect(calls.filter((url) => url.includes('/spec'))).toEqual([`${BASE}/api/projects/${PROJECT}/spec`]);
    expect(result.structuredContent).toMatchObject({ version: 2, projectId: PROJECT, fingerprint: full.fingerprint });
    expect((result.structuredContent as ProjectSpec).screens.map((s) => s.id)).toEqual(['screen.order-list', 'screen.approve']);
    expect(result.structuredContent).not.toHaveProperty('outdated');
    const text = result.content[0]!.text;
    expect(text).toContain('# 订单审批 (draft)');
    expect(text).toContain('Screens: 2');
    expect(text).toContain('- screen.order-list · 订单列表 · pages/order-list.html');
  });

  it('passes screen / section subsets through and refuses both at once', async () => {
    const { full, calls } = stubDaemon();
    const screen = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT, screen: 'screen.approve' });
    expect(calls.at(-1)).toBe(`${BASE}/api/projects/${PROJECT}/spec?screen=screen.approve`);
    expect(screen.structuredContent).toMatchObject({ fingerprint: full.fingerprint, screen: { id: 'screen.approve', file: 'pages/approve.html' } });
    expect(screen.structuredContent).not.toHaveProperty('screens');
    expect(screen.content[0]!.text).toContain('# Screen screen.approve');

    const section = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT, section: 'screen.order-list.fields' });
    expect(calls.at(-1)).toBe(`${BASE}/api/projects/${PROJECT}/spec?section=screen.order-list.fields`);
    expect(section.structuredContent).toMatchObject({ section: { id: 'screen.order-list.fields', kind: 'fields' }, screen: { id: 'screen.order-list' } });
    expect(section.content[0]!.text).toContain('# Section screen.order-list.fields (fields)');

    const both = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT, screen: 'screen.approve', section: 'questions' });
    expect(both.isError).toBe(true);
    expect(both.content[0]!.text).toContain('not both');

    const unknown = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT, section: 'screen.order-list.nothing' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toContain('no such section');
  });

  it('adds the outdated report on request and counts stale sections in the summary', async () => {
    const { calls } = stubDaemon();
    const result = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT, includeOutdated: true });
    expect(calls.filter((url) => url.includes('/spec'))).toEqual([
      `${BASE}/api/projects/${PROJECT}/spec`,
      `${BASE}/api/projects/${PROJECT}/spec/outdated`,
    ]);
    const outdated = (result.structuredContent as { outdated: SpecOutdatedReport }).outdated;
    expect(outdated.sections.map((row) => row.id)).toEqual(['screen.order-list.fields', 'screen.order-list.rules']);
    expect(result.content[0]!.text).toContain('· 1 outdated');
    expect(result.content[0]!.text).toContain('Outdated sections overall: 1 · pages not in the spec: 1');
  });

  it('answers a project without a spec as data, with the legacy-document hint', async () => {
    stubDaemon({ missing: true, legacyHtml: true });
    const result = await handleMcpToolCall(BASE, 'get_spec', { project: PROJECT });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ projectId: PROJECT, spec: null, legacyHtml: true });
    expect(result.content[0]!.text).toContain('older HTML requirement document');
  });

  it('summarizes deterministically', () => {
    const full = spec();
    const text = summarizeSpecForMcp(full, report(full));
    expect(text).toBe(summarizeSpecForMcp(full, report(full)));
    expect(text.split('\n')[0]).toBe('# 订单审批 (draft)');
  });
});
