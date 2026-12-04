// Document-first lifecycle — the HTTP surface on a real (single-user) daemon:
// a project with no pages gets a requirements document, it is confirmed
// directly (no team version → confirmed at once), and the file API refuses
// every write, rename and delete of the confirmed version file.

import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequirementSummary, RequirementsConfirmPreview, RequirementsConfirmResponse, RequirementsListResponse, RequirementsStatusResponse } from '@open-design/contracts';

import { startServer } from '../../src/server.js';

describe('requirements document routes', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const json = async (resp: Response) => ({ status: resp.status, body: await resp.json().catch(() => null) as any });
  const post = (route: string, body: unknown) => fetch(`${baseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(json);

  it('authors, confirms directly, and refuses file-API changes to the confirmed version', async () => {
    const id = `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    expect((await post('/api/projects', { id, name: id })).status).toBe(200);
    const none = await json(await fetch(`${baseUrl}/api/projects/${id}/requirements/main`));
    expect(none.status).toBe(200);
    expect((none.body as RequirementsStatusResponse).status).toBe('none');

    expect((await post(`/api/projects/${id}/files`, { name: 'docs/requirements.md', content: '# R\n\n## 业务规则\n金额超过 1 万需要二级审批。\n' })).status).toBe(200);
    const draft = (await json(await fetch(`${baseUrl}/api/projects/${id}/requirements/main`))).body as RequirementsStatusResponse;
    expect(draft).toMatchObject({ status: 'draft', team: false, permissions: { canConfirm: true } });

    const preview = (await json(await fetch(`${baseUrl}/api/projects/${id}/requirements/main/confirm-preview`))).body as RequirementsConfirmPreview;
    expect(preview).toMatchObject({ version: 1, replacesPending: null, otherChanges: [], teamAhead: null });

    const stale = await post(`/api/projects/${id}/requirements/main/confirm`, { mode: 'direct', expectedContentSha256: 'a'.repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('REQ_DOC_CHANGED');
    const confirmed = await post(`/api/projects/${id}/requirements/main/confirm`, { mode: 'direct', expectedContentSha256: draft.contentSha256 });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body as RequirementsConfirmResponse).toMatchObject({ version: 1, outcome: 'confirmed', status: { status: 'confirmed', current: 1 } });

    // The file API never changes a confirmed version.
    const write = await post(`/api/projects/${id}/files`, { name: 'docs/requirements/v1.md', content: 'forged' });
    expect(write.status).toBe(400);
    const rename = await post(`/api/projects/${id}/files/rename`, { from: 'docs/requirements/v1.md', to: 'docs/old.md' });
    expect(rename.status).toBe(409);
    expect(rename.body.error.code).toBe('REQ_VERSION_IMMUTABLE');
    const del = await json(await fetch(`${baseUrl}/api/projects/${id}/files/${encodeURIComponent('docs/requirements/v1.md')}`, { method: 'DELETE' }));
    expect(del.status).toBe(409);
    const folder = await json(await fetch(`${baseUrl}/api/projects/${id}/folders`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'docs' }) }));
    expect(folder.status).toBe(409);
    expect(folder.body.error.code).toBe('REQ_VERSION_IMMUTABLE');
    const after = (await json(await fetch(`${baseUrl}/api/projects/${id}/requirements/main`))).body as RequirementsStatusResponse;
    expect(after).toMatchObject({ status: 'confirmed', current: 1 });

    // A run cannot answer an open question with a new requirements action, and asks only the three shapes.
    const bad = await post('/api/runs', { projectId: id, message: 'x', requirementsDoc: { mode: 'design' } });
    expect(bad.status).toBe(400);
    const missing = await post('/api/runs', { projectId: id, message: 'x', requirementsDoc: { mode: 'design', version: 9 } });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('REQ_VERSION_NOT_FOUND');
  });

  it('many requirements: two confirmed independently with their own version numbers; ids that escape are refused', async () => {
    const id = `req-multi-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    expect((await post('/api/projects', { id, name: id })).status).toBe(200);
    const base = `/api/projects/${id}/requirements`;
    const get = async (route: string) => json(await fetch(`${baseUrl}${route}`));
    const patch = (route: string, body: unknown) => fetch(`${baseUrl}${route}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(json);

    expect((await get(base)).body as RequirementsListResponse).toMatchObject({ requirements: [], team: false });
    const a = await post(base, { title: 'Order list', id: 'orders', content: '# 订单列表\n\n## 列表\n显示订单。\n' });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body as RequirementSummary).toMatchObject({ id: 'orders', status: 'draft', draftPath: 'docs/requirements/orders/requirements.md' });
    const b = await post(base, { title: '订单详情', content: '# 订单详情\n\n## 详情\n显示明细。\n' });
    expect(b.status).toBe(201);
    const bId = (b.body as RequirementSummary).id;
    expect(bId).toMatch(/^req-[a-z0-9]{6}$/);

    const confirm = async (reqId: string) => {
      const st = (await get(`${base}/${reqId}`)).body as RequirementsStatusResponse;
      return post(`${base}/${reqId}/confirm`, { mode: 'direct', expectedContentSha256: st.contentSha256 });
    };
    expect((await confirm('orders')).body).toMatchObject({ version: 1, outcome: 'confirmed' });
    expect((await confirm(bId)).body).toMatchObject({ version: 1, outcome: 'confirmed' });
    // A second version of `orders` only.
    expect((await post(`/api/projects/${id}/files`, { name: 'docs/requirements/orders/requirements.md', content: '# 订单列表\n\n## 列表\n显示订单和金额。\n' })).status).toBe(200);
    expect((await confirm('orders')).body).toMatchObject({ version: 2, status: { reqId: 'orders', current: 2 } });
    expect((await get(`${base}/${bId}`)).body).toMatchObject({ reqId: bId, current: 1, status: 'confirmed' });
    expect((await get(`${base}/orders/versions/1`)).body).toMatchObject({ version: 1, path: 'docs/requirements/orders/v1.md', state: 'superseded', content: expect.stringContaining('显示订单。') });
    const list = (await get(base)).body as RequirementsListResponse;
    expect(list.requirements.map((r) => [r.id, r.current])).toEqual([['orders', 2], [bId, 1]]);
    // Requirement main does not exist yet, but answers (status none) for the original single-document UI.
    expect((await get(`${base}/main`)).body).toMatchObject({ reqId: 'main', status: 'none', path: 'docs/requirements.md' });

    // Rename + archive; nothing is deleted.
    expect((await patch(`${base}/${bId}`, { title: '详情', archived: true })).body).toMatchObject({ id: bId, title: '详情', archived: true, current: 1 });

    // The file API never writes a version or metadata file of any requirement.
    expect((await post(`/api/projects/${id}/files`, { name: 'docs/requirements/orders/v3.md', content: 'forged' })).status).toBe(400);
    expect((await post(`/api/projects/${id}/files`, { name: `docs/requirements/${bId}/requirement.json`, content: '{}' })).status).toBe(400);
    const del = await json(await fetch(`${baseUrl}/api/projects/${id}/files/${encodeURIComponent('docs/requirements/orders/v1.md')}`, { method: 'DELETE' }));
    expect(del.status).toBe(409);

    // Ids that try to leave the requirements directory never reach the filesystem.
    for (const bad of ['..%2F..%2Fetc', 'A', 'v1', 'a%2Fb']) {
      expect((await get(`${base}/${bad}`)).status, bad).toBe(400);
    }
    expect((await post(base, { title: 'x', id: '../x' })).status).toBe(400);
    expect((await get(`${base}/nope`)).status).toBe(404);
    // The pre-multi un-scoped mutation routes are gone.
    expect((await post(`${base}/confirm`, { mode: 'direct', expectedContentSha256: 'a'.repeat(64) })).status).toBe(404);
    // The first "write the requirements" run on a project with nothing yet targets main, which always exists;
    // a requirement that was never created is refused before any agent is chosen.
    const fresh = `req-fresh-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    expect((await post('/api/projects', { id: fresh, name: fresh })).status).toBe(200);
    const first = await post('/api/runs', { projectId: fresh, message: 'x', agentId: 'no-such-agent-for-tests', requirementsDoc: { mode: 'author' } });
    expect(first.body?.error?.code, JSON.stringify(first.body)).not.toBe('REQ_NOT_FOUND');
    const never = await post('/api/runs', { projectId: fresh, message: 'x', agentId: 'no-such-agent-for-tests', requirementsDoc: { mode: 'author', reqId: 'never-made' } });
    expect(never.status).toBe(404);
    expect(never.body.error.code).toBe('REQ_NOT_FOUND');
    // A run asked for a requirement id that escapes is refused.
    expect((await post('/api/runs', { projectId: id, message: 'x', requirementsDoc: { mode: 'author', reqId: '../x' } })).status).toBe(400);
  });
});
