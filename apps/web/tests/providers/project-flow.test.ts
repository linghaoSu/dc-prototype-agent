// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspacePermissions, type WorkspaceCollabContext } from '@open-design/contracts';
import { editProjectFlowEdge, fetchProjectFlow, fetchProjectFlowPng, observeProjectFlow, saveProjectFlowLayout, setProjectFlowEntry, syncProjectFlow } from '../../src/providers/project-flow';

const workspace: WorkspaceCollabContext = {
  workspaceId: 'team', workspaceType: 'team', workspaceMemberId: 'own-member', role: 'owner',
  gitlabAccessLevel: 50 as const,
  memberStatus: 'active', lifecycleState: 'active',
  permissions: buildWorkspacePermissions({ role: 'owner', gitlabAccessLevel: 50 as const, lifecycleState: 'active' }),
};
afterEach(() => vi.unstubAllGlobals());

describe('authorized Flow HTTP contract', () => {
  it('sends relation edits, entry pins and observation through the same scoped endpoints the CLI uses', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ version: 1, revision: 'r', nodes: [], edges: [], observed: [], skipped: [] }));
    vi.stubGlobal('fetch', fetcher);
    await editProjectFlowEdge('p', { action: 'merge', edgeId: 'edge-a', into: 'edge-b' }, { workspaceContext: workspace });
    await setProjectFlowEntry('p', { file: 'index.html' }, { workspaceContext: workspace });
    await observeProjectFlow('p', { expectedRevision: 'r' }, { workspaceContext: workspace });
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
      ['/api/projects/p/flow/edges', 'PATCH', { action: 'merge', edgeId: 'edge-a', into: 'edge-b' }],
      ['/api/projects/p/flow/entry', 'PUT', { file: 'index.html' }],
      ['/api/projects/p/flow/observe', 'POST', { expectedRevision: 'r' }],
    ]);
    expect(fetcher.mock.calls.every(([, init]) => new Headers(init?.headers).get('X-OD-workspace-member-id') === 'own-member')).toBe(true);
  });
  it('uses project scope headers on read and keeps numeric layout CAS separate from source revision', async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => Response.json(init?.method === 'PUT'
      ? { revision: 4, positions: { stable: { x: 4, y: 5 } } }
      : { version: 1, revision: 'source-digest', nodes: [], edges: [], layout: { revision: 3, positions: {} }, captureAvailable: true }));
    vi.stubGlobal('fetch', fetcher);
    const flow = await fetchProjectFlow('p', { workspaceContext: workspace });
    expect(flow.revision).toBe('source-digest');
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get('X-OD-workspace-member-id')).toBe('own-member');
    const layout = await saveProjectFlowLayout('p', { expectedRevision: flow.layout.revision, positions: { stable: { x: 4, y: 5 } } }, { workspaceContext: workspace });
    expect(layout.revision).toBe(4);
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toEqual({ expectedRevision: 3, positions: { stable: { x: 4, y: 5 } } });
  });

  it('preserves a 409 and does not fall back to a raw/global request', async () => {
    const fetcher = vi.fn(async () => Response.json({ error: { code: 'CONFLICT', message: 'Changed' } }, { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(saveProjectFlowLayout('p', { expectedRevision: 3, positions: {} }, { workspaceContext: workspace }))
      .rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps selected stable ids and partial capture failures in the sync response', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ captured: ['one'], failed: [{ id: 'two', code: 'CAPTURE_FAILED', message: 'Failed' }] }));
    vi.stubGlobal('fetch', fetcher);
    const result = await syncProjectFlow('p', { ids: ['one', 'two'], expectedRevision: 'opaque-r4' }, { workspaceContext: workspace });
    expect(result.failed[0]!.id).toBe('two');
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual({ ids: ['one', 'two'], expectedRevision: 'opaque-r4' });
  });

  it('loads PNG bytes with the same actor scope and rejects external or other-project image URLs before fetch', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetcher);
    const blob = await fetchProjectFlowPng('p', '/api/projects/p/raw/od-snapshots/flow/one.png', { workspaceContext: workspace });
    expect(blob.type).toBe('image/png');
    const options = fetcher.mock.calls[0]![1];
    expect(new Headers(options?.headers).get('X-OD-workspace-member-id')).toBe('own-member');
    expect(options?.redirect).toBe('error');
    await expect(fetchProjectFlowPng('p', 'https://outside.test/one.png', { workspaceContext: workspace })).rejects.toMatchObject({ code: 'INVALID_FLOW_IMAGE' });
    await expect(fetchProjectFlowPng('p', '/api/projects/other/raw/one.png', { workspaceContext: workspace })).rejects.toMatchObject({ code: 'INVALID_FLOW_IMAGE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });


  it('accepts the dedicated immutable image path only with a content-addressed PNG basename', async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetcher);
    const valid = `/api/projects/p/flow/images/${'a'.repeat(64)}.png`;
    await expect(fetchProjectFlowPng('p', valid, { workspaceContext: workspace })).resolves.toMatchObject({ type: 'image/png' });
    for (const url of [valid.replace('.png', '.html'), valid.replace('a'.repeat(64), '../secret'), '/api/projects/p/flow/images/plain.png', valid.replace('/p/', '/other/')]) {
      await expect(fetchProjectFlowPng('p', url)).rejects.toMatchObject({ code: 'INVALID_FLOW_IMAGE' });
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects HTML returned as a snapshot and preserves access failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } })));
    await expect(fetchProjectFlowPng('p', '/api/projects/p/raw/one.png')).rejects.toMatchObject({ code: 'INVALID_FLOW_IMAGE' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { message: 'Denied', code: 'FORBIDDEN' } }, { status: 403 })));
    await expect(fetchProjectFlowPng('p', '/api/projects/p/raw/one.png')).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
});
