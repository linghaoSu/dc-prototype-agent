// H6 — MCP `get_component_map` / `get_handoff`: the same
// `/api/projects/:id/components` and `/api/projects/:id/dev-handoff` reads as
// `od handoff bundle`, passed through as `structuredContent` with a Markdown
// skim in `content`. A stub daemon stands in for every route.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DevHandoffBundle, ProjectComponentMapResponse } from '@open-design/contracts';

import { TOOL_DEFS, handleMcpToolCall, summarizeComponentMapForMcp, summarizeHandoffForMcp } from '../src/mcp.js';
import { _resetMcpWorkspaceContextCacheForTests } from '../src/mcp-workspace-context.js';

const originalFetch = globalThis.fetch;
const BASE = 'http://127.0.0.1:19002';
const PROJECT = '22222222-2222-2222-2222-222222222222';

const MAP: ProjectComponentMapResponse = {
  version: 1, projectId: PROJECT, designSystemId: 'user:dce6',
  libs: [{ id: 'core', displayName: 'dao-style', gitlab: 'example-org/dao-style', docsUrl: 'http://192.0.2.100:30000', llmsUrl: 'http://192.0.2.100:30000/llms.txt' }],
  components: [
    { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', previewPage: 'preview/components/core/button.html', previewUrl: '/api/design-systems/user%3Adce6/static/preview/components/core/button.html', docsUrl: 'http://192.0.2.100:30000', known: true, count: 3, pages: [{ file: 'index.html', count: 2, elementIds: ['create', 'refresh'] }, { file: 'pages/detail.html', count: 1, elementIds: [] }] },
    { ref: 'biz/card', lib: 'biz', name: 'card', displayName: 'card', libDisplayName: 'biz', known: false, count: 1, pages: [{ file: 'index.html', count: 1, elementIds: ['c1'] }] },
  ],
  pages: ['index.html', 'pages/detail.html'],
  total: 4,
  skipped: [],
};

const BUNDLE: DevHandoffBundle = {
  version: 1, projectId: PROJECT, projectName: 'Console', generatedAt: '2026-11-04T00:00:00.000Z',
  designSystem: { id: 'user:dce6', title: 'dce6 cloud console' }, entryFile: 'index.html',
  files: ['index.html', 'pages/detail.html', 'docs/project.spec.json'],
  pages: [
    { file: 'index.html', title: '集群列表', role: 'launcher-overview', componentCount: 3, conformance: { ok: false, issueCount: 2, bySeverity: { error: 1, warning: 1, info: 0 }, byKind: {}, coverage: { elements: 10, declarations: 12, tokenBound: 10 } } as never, specScreenId: 'screen.cluster-list', screenshot: { imageUrl: `/api/projects/${PROJECT}/flow/images/${'a'.repeat(64)}.png`, imagePath: `od-flow/images/${'a'.repeat(64)}.png`, status: 'fresh' } },
    { file: 'pages/detail.html', title: null, role: 'screen', componentCount: 1, conformance: null, specScreenId: null, screenshot: null },
  ],
  libs: MAP.libs, components: MAP.components,
  tokens: [{ name: '--accent', value: '#226BDB', category: 'color' }], tokensCss: ':root { --accent: #226BDB; }',
  spec: { screens: [{ id: 'screen.cluster-list', title: '集群列表', file: 'index.html' }] } as never,
  specOutdated: { sections: [{ id: 'screen.cluster-list.fields', reasons: [{ kind: 'page-changed' }] }] } as never,
  conformance: { checked: 1, pagesWithIssues: 1, issues: 2, ok: false },
  skipped: [{ file: 'pages/huge.html', reason: 'too-large' }],
};

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function stubDaemon() {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.endsWith('/api/workspace/directory')) return json({ items: [], activeWorkspaceId: null });
    if (url.endsWith('/api/mcp/install-info')) return json({ webBaseUrl: null });
    const u = new URL(url);
    if (u.pathname === `/api/projects/${PROJECT}/components`) return json(MAP);
    if (u.pathname === `/api/projects/${PROJECT}/dev-handoff`) return json(BUNDLE);
    return new Response('not found', { status: 404 });
  }));
  return { calls };
}

describe('public MCP get_component_map / get_handoff', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
    _resetMcpWorkspaceContextCacheForTests();
  });

  it('lists both tools as read-only', () => {
    const tools = TOOL_DEFS as ReadonlyArray<{ name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }>;
    const map = tools.find((tool) => tool.name === 'get_component_map');
    const handoff = tools.find((tool) => tool.name === 'get_handoff');
    expect(map?.annotations).toMatchObject({ readOnlyHint: true });
    expect(handoff?.annotations).toMatchObject({ readOnlyHint: true });
    expect(handoff?.inputSchema.properties).toHaveProperty('includeSpec');
  });

  it('get_component_map returns the route payload and a design-system-named table', async () => {
    const { calls } = stubDaemon();
    const result = await handleMcpToolCall(BASE, 'get_component_map', { project: PROJECT });
    expect(calls).toContain(`${BASE}/api/projects/${PROJECT}/components`);
    expect(result.structuredContent).toMatchObject({ projectId: PROJECT, total: 4, components: MAP.components });
    const text = result.content[0]!.text;
    expect(text).toContain('| `core/button` | dao-style · 按钮 | `dao-button` | 3 | index.html ×2, pages/detail.html ×1 |');
    expect(text).toContain('biz · card (not in the design system)');
    expect(text).toContain('Library core: dao-style · docs http://192.0.2.100:30000 · LLM docs http://192.0.2.100:30000/llms.txt (read this first) · repo example-org/dao-style');
    expect(text).not.toMatch(/src\//);
  });

  it('get_handoff returns the bundle with the spec on demand only, and a skim of every part', async () => {
    stubDaemon();
    const lean = await handleMcpToolCall(BASE, 'get_handoff', { project: PROJECT });
    expect(lean.structuredContent).toMatchObject({ projectName: 'Console', tokensCss: ':root { --accent: #226BDB; }' });
    // Default: no spec body, but every screen named so the agent can get_spec the ones it needs.
    expect((lean.structuredContent as { spec: unknown }).spec).toBeNull();
    expect((lean.structuredContent as { specScreens: unknown }).specScreens).toEqual([{ id: 'screen.cluster-list', title: '集群列表', file: 'index.html' }]);
    expect((lean.structuredContent as { specOutdated: unknown }).specOutdated).toEqual(BUNDLE.specOutdated);
    const full = await handleMcpToolCall(BASE, 'get_handoff', { project: PROJECT, includeSpec: true });
    expect((full.structuredContent as { spec: unknown }).spec).toEqual(BUNDLE.spec);
    const text = full.content[0]!.text;
    expect(text).toContain('Design system: dce6 cloud console (user:dce6)');
    expect(text).toContain('- index.html · 集群列表 · launcher-overview · 3 component instances · 2 conformance issues · spec screen.cluster-list · screenshot /api/projects/');
    expect(text).toContain('Requirement spec: 1 screen · 1 outdated section');
    expect(text).toContain('Design conformance: 1 page checked · 2 issues on 1 page');
    expect(text).toContain('Not covered: pages/huge.html (too-large)');

    const trimmed = await handleMcpToolCall(BASE, 'get_handoff', { project: PROJECT, includeSpec: false, includeTokensCss: false });
    expect((trimmed.structuredContent as { spec: unknown; tokensCss: unknown }).spec).toBeNull();
    expect((trimmed.structuredContent as { spec: unknown; tokensCss: unknown }).tokensCss).toBeNull();
    expect((trimmed.structuredContent as { components: unknown[] }).components).toHaveLength(2);
  });

  it('summaries stay useful when nothing is marked or bound', () => {
    const empty = summarizeComponentMapForMcp({ ...MAP, designSystemId: null, libs: [], components: [], total: 0 });
    expect(empty).toContain('no design system bound');
    expect(empty).toContain('od page annotate');
    const { llmsUrl: _llms, ...coreWithoutLlms } = MAP.libs[0]!;
    const noLlms = summarizeComponentMapForMcp({ ...MAP, libs: [coreWithoutLlms] });
    expect(noLlms.split('\n')).toContain('Library core: dao-style · docs http://192.0.2.100:30000 · repo example-org/dao-style (read it with gitlab_resolve / od gitlab resolve)');
    expect(noLlms).not.toContain('LLM docs');
    const bare = summarizeHandoffForMcp({ ...BUNDLE, designSystem: null, spec: null, specOutdated: null, conformance: null, components: [], tokens: [], tokensCss: null, pages: [], skipped: [] });
    expect(bare).toContain('Design system: none');
    expect(bare).toContain('Requirement spec: none yet.');
  });
});
