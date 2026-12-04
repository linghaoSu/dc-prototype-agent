// Document-first lifecycle — `od doc req …` against a fake daemon: the same
// routes as the web, `--json`, the non-TTY plan/exit 2 without --yes, and the
// exit codes scripts rely on (3 = nothing confirmed to design from / stale pages).

import { describe, expect, it } from 'vitest';
import type { RequirementsStatusResponse } from '@open-design/contracts';

import { runRequirementsCli } from '../../src/cli/requirements.js';

const DRAFT: RequirementsStatusResponse = {
  reqId: 'main',
  title: '订单审批',
  path: 'docs/requirements.md',
  status: 'draft',
  contentSha256: 'f'.repeat(64),
  sections: [{ id: 'intro', title: '', sha: 'x' }],
  basedOn: null,
  current: null,
  pending: null,
  versions: [],
  openAnnotations: 1,
  team: true,
  changesSinceBase: [],
  teamAhead: null,
  permissions: { canConfirm: true, reason: null },
};

const PREVIEW = { version: 1, replacesPending: null, openAnnotations: 1, otherChanges: [], teamAhead: null, permissions: { canConfirm: true, reason: null }, team: true };

function harness(routes: Record<string, (body: unknown) => { status?: number; body: unknown }>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const pathname = new URL(url).pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: pathname, body });
    const handler = routes[`${method} ${pathname}`];
    if (!handler) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no route' } }), { status: 404 });
    const res = handler(body);
    return new Response(JSON.stringify(res.body), { status: res.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const deps = { baseUrl: async () => 'http://daemon.test', fetch: fetchImpl, env: {}, stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), isTTY: false };
  return { calls, out, err, deps };
}

describe('od doc req', () => {
  it('status --json prints the route body and exits 3 for a draft', async () => {
    const h = harness({ 'GET /api/projects/p1/requirements/main': () => ({ body: DRAFT }) });
    const code = await runRequirementsCli(['status', '--project', 'p1', '--json'], h.deps);
    expect(code).toBe(3);
    expect(JSON.parse(h.out.join(''))).toEqual(DRAFT);
  });

  it('confirm without --yes on a non-TTY prints the plan (with the annotation count) and exits 2 without posting', async () => {
    const h = harness({ 'GET /api/projects/p1/requirements/main': () => ({ body: DRAFT }), 'GET /api/projects/p1/requirements/main/confirm-preview': () => ({ body: PREVIEW }) });
    const code = await runRequirementsCli(['confirm', '--project', 'p1'], h.deps);
    expect(code).toBe(2);
    expect(h.out.join('')).toMatch(/v1/);
    expect(h.out.join('')).toMatch(/1 open annotation/);
    expect(h.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('confirm --review --yes posts the review mode with the sha it read', async () => {
    const h = harness({
      'GET /api/projects/p1/requirements/main': () => ({ body: DRAFT }),
      'GET /api/projects/p1/requirements/main/confirm-preview': () => ({ body: PREVIEW }),
      'POST /api/projects/p1/requirements/main/confirm': (body) => ({ body: { version: 1, outcome: 'in_review', publish: { kind: 'in_review', iid: 4, webUrl: 'https://gitlab/mr/4', approvals: { required: 1, current: 0 }, pagesUrl: null }, status: { ...DRAFT, status: 'in-review', pending: 1 }, echo: body } }),
    });
    const code = await runRequirementsCli(['confirm', '--project', 'p1', '--review', '--yes', '--json'], h.deps);
    expect(code).toBe(0);
    expect(h.calls.at(-1)).toEqual({ method: 'POST', path: '/api/projects/p1/requirements/main/confirm', body: { mode: 'review', expectedContentSha256: DRAFT.contentSha256 } });
  });

  it('a Reporter is stopped before anything is posted (exit 4, REQ_CONFIRM_FORBIDDEN)', async () => {
    const h = harness({
      'GET /api/projects/p1/requirements/main': () => ({ body: DRAFT }),
      'GET /api/projects/p1/requirements/main/confirm-preview': () => ({ body: { ...PREVIEW, permissions: { canConfirm: false, reason: 'role' } } }),
    });
    expect(await runRequirementsCli(['confirm', '--project', 'p1', '--yes'], h.deps)).toBe(4);
    expect(h.err.join('')).toMatch(/REQ_CONFIRM_FORBIDDEN/);
    expect(h.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('other unpublished changes need --include-other-changes; a team that is ahead stops the confirm', async () => {
    const others = harness({
      'GET /api/projects/p1/requirements/main': () => ({ body: DRAFT }),
      'GET /api/projects/p1/requirements/main/confirm-preview': () => ({ body: { ...PREVIEW, otherChanges: ['pages/list.html'] } }),
      'POST /api/projects/p1/requirements/main/confirm': () => ({ body: { version: 1, outcome: 'confirmed', publish: null, status: DRAFT } }),
    });
    expect(await runRequirementsCli(['confirm', '--project', 'p1', '--yes'], others.deps)).toBe(4);
    expect(others.err.join('')).toMatch(/pages\/list\.html/);
    expect(await runRequirementsCli(['confirm', '--project', 'p1', '--yes', '--include-other-changes'], others.deps)).toBe(0);
    expect(others.calls.at(-1)!.body).toMatchObject({ includeOtherChanges: true });
    const ahead = harness({
      'GET /api/projects/p1/requirements/main': () => ({ body: DRAFT }),
      'GET /api/projects/p1/requirements/main/confirm-preview': () => ({ body: { ...PREVIEW, teamAhead: 3 } }),
    });
    expect(await runRequirementsCli(['confirm', '--project', 'p1', '--yes'], ahead.deps)).toBe(4);
    expect(ahead.err.join('')).toMatch(/REQ_TEAM_AHEAD/);
  });

  it('withdraw and align post to their routes', async () => {
    const h = harness({
      'POST /api/projects/p1/requirements/main/withdraw': () => ({ body: DRAFT }),
      'POST /api/projects/p1/requirements/main/pages/align': () => ({ body: { file: 'pages/a.html', state: 'current', latest: 2, changedSections: [] } }),
    });
    expect(await runRequirementsCli(['withdraw', '--project', 'p1', '--version', '2', '--yes'], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/projects/p1/requirements/main/withdraw', body: { version: 2 } });
    expect(await runRequirementsCli(['align', '--project', 'p1', 'pages/a.html'], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/projects/p1/requirements/main/pages/align', body: { file: 'pages/a.html' } });
  });

  it('design defaults to the current version and posts requirementsDoc to /api/runs', async () => {
    const h = harness({
      'GET /api/projects/p1/requirements/main': () => ({ body: { ...DRAFT, status: 'confirmed', current: 2 } }),
      'POST /api/runs': () => ({ status: 202, body: { runId: 'run-9' } }),
    });
    expect(await runRequirementsCli(['design', '--project', 'p1', '--prompt', '设计列表页'], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/runs', body: { projectId: 'p1', message: '设计列表页', requirementsDoc: { mode: 'design', reqId: 'main', version: 2 } } });
  });

  it('pages (project-wide) exits 3 when a page is stale and names the requirement', async () => {
    const link = { file: 'a.html', reqId: 'main', state: 'stale', latest: 2, designedFrom: { reqId: 'main', docVersion: 1, contentSha256: 'x', sections: {}, scope: 'all', at: 'now' }, changedSections: [{ id: 'rules', title: '业务规则', change: 'changed' }] };
    const h = harness({
      'GET /api/projects/p1/requirements/pages': () => ({ body: { pages: [{ file: 'a.html', state: 'stale', links: [link] }], stale: 1 } }),
    });
    expect(await runRequirementsCli(['pages', '--project', 'p1'], h.deps)).toBe(3);
    expect(h.out.join('')).toMatch(/a\.html\tmain\tstale\tv1 → latest v2\tchanged: 业务规则 \(changed\)/);
  });

  it('per requirement: `<req> <verb>` addresses that requirement’s routes; a bad id is a usage error', async () => {
    const h = harness({
      'GET /api/projects/p1/requirements/checkout': () => ({ body: { ...DRAFT, reqId: 'checkout', path: 'docs/requirements/checkout/requirements.md' } }),
      'GET /api/projects/p1/requirements/checkout/confirm-preview': () => ({ body: PREVIEW }),
      'POST /api/projects/p1/requirements/checkout/confirm': () => ({ body: { version: 1, outcome: 'confirmed', publish: null, status: DRAFT } }),
      'GET /api/projects/p1/requirements/checkout/pages': () => ({ body: { reqId: 'checkout', current: 1, pages: [] } }),
    });
    expect(await runRequirementsCli(['checkout', 'confirm', '--project', 'p1', '--yes'], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/projects/p1/requirements/checkout/confirm' });
    expect(await runRequirementsCli(['checkout', 'pages', '--project', 'p1', '--json'], h.deps)).toBe(0);
    expect(await runRequirementsCli(['../x', 'status', '--project', 'p1'], h.deps)).toBe(2);
    expect(await runRequirementsCli(['checkout', '--project', 'p1'], h.deps)).toBe(2);
  });

  it('list / new / rename / archive use the project-level routes', async () => {
    const summary = { id: 'checkout', title: '结算', group: '交易', order: 1, archived: false, createdAt: 't', draftPath: 'docs/requirements/checkout/requirements.md', status: 'draft', current: null, pending: null, hasDraftChanges: true, teamAhead: null, openAnnotations: 0, updatedAt: null, linkedPages: 2, pagesNeedingUpdate: 1, onLine: true };
    const h = harness({
      'GET /api/projects/p1/requirements': () => ({ body: { requirements: [summary, { ...summary, id: 'old', archived: true, pagesNeedingUpdate: 0 }], team: false, permissions: { canConfirm: true, reason: null } } }),
      'POST /api/projects/p1/requirements': (body) => ({ status: 201, body: { ...summary, ...(body as object) } }),
      'PATCH /api/projects/p1/requirements/checkout': (body) => ({ body: { ...summary, ...(body as object) } }),
    });
    expect(await runRequirementsCli(['list', '--project', 'p1', '--json'], h.deps)).toBe(3);
    expect(JSON.parse(h.out.at(-1)!).requirements.map((r: { id: string }) => r.id)).toEqual(['checkout']);
    expect(await runRequirementsCli(['new', '--project', 'p1', '--title', '结算', '--id', 'checkout', '--group', '交易'], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: '/api/projects/p1/requirements', body: { title: '结算', id: 'checkout', group: '交易' } });
    expect(await runRequirementsCli(['rename', 'checkout', '--project', 'p1', '--title', '结算流程', '--group', ''], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/projects/p1/requirements/checkout', body: { title: '结算流程', group: null } });
    expect(await runRequirementsCli(['archive', 'checkout', '--project', 'p1'], h.deps)).toBe(0);
    expect(h.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { archived: true } });
  });

  it('design targets several requirements and narrows to sections', async () => {
    const h = harness({
      'GET /api/projects/p1/requirements/b': () => ({ body: { ...DRAFT, reqId: 'b', status: 'confirmed', current: 3 } }),
      'POST /api/runs': () => ({ status: 202, body: { runId: 'run-9' } }),
    });
    expect(await runRequirementsCli(['a', 'design', '--project', 'p1', '--version', '2', '--sections', '列表,导出', '--also', 'b,c@draft'], h.deps)).toBe(0);
    expect(h.calls.at(-1)!.body).toMatchObject({ requirementsDoc: { mode: 'design', reqId: 'a', version: 2, sections: ['列表', '导出'], also: [{ reqId: 'b', version: 3 }, { reqId: 'c', version: 'draft' }] } });
  });

  it('digest reads the department overview without a project and exits 3 when pages need an update', async () => {
    const h = harness({
      'GET /api/workspaces/w1/requirements/digest': () => ({ body: { workspaceId: 'w1', projects: [
        { projectId: 'p1', name: '商城', generating: 2, digest: { requirements: 3, inReview: 1, requirementsWithStalePages: 1, stalePages: 2 } },
        { projectId: 'p2', name: '后台', generating: 0, digest: null, error: 'UNAVAILABLE' },
      ] } }),
    });
    expect(await runRequirementsCli(['digest', '--workspace', 'w1'], h.deps)).toBe(3);
    expect(h.out.join('')).toMatch(/p1\t商城\t3 requirements · 1 in review · 1 with pages to update \(2 pages\)\t2 running/);
    expect(h.out.join('')).toMatch(/p2\t后台\tunavailable \(UNAVAILABLE\)/);
    expect(await runRequirementsCli(['digest'], h.deps)).toBe(2);
  });
});
