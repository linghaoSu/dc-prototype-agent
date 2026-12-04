// F14e T-work-a/b/c/d — `/work`: lines from the requester's own clone, presence
// grouped by ref, `mergedInto` from a real merge in the fake GitLab, one
// throttled fetch per 30 s and zero network for file reads (K3), gates (K8),
// `history?ref=` read-only listing and grammar refusal before any spawn.

import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectHistoryResponse, ProjectWorkResponse } from '@open-design/contracts';

import { gitAvailable } from './helpers.js';
import { NS, U_LINE, V_LINE, mergeIntoTeam, workHarness, type WorkHarness } from './work-helpers.js';
const leak = (body: unknown, dataDir: string) => { const s = JSON.stringify(body); return s.includes(dataDir) || /glpat-/u.test(s) || /\/Users\/|\/tmp\//u.test(s); };

describe.skipIf(!gitAvailable())('GET /work (T-work)', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  it('T-work-a: team + mine + teammates from A\'s clone; counts match rev-list; presence grouped by ref; no host path or token', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    w.presence.push({ memberId: 'm-v', name: 'V', ref: V_LINE, mode: 'editing', heartbeatAt: 'x' }, { memberId: 'm-u', name: 'U', ref: U_LINE, mode: 'viewing' }, { memberId: 'm-x', name: 'X', ref: 'main', mode: 'running' }, { memberId: 'm-no-ref', name: 'N' });
    // A's run start fetched < 30 s ago, so the switcher's own fetch is throttled here (K3): age the row.
    const { upsertProjectGitLabSync } = await import('../../src/db.js');
    upsertProjectGitLabSync(w.h.db, { projectId: 'p1', userId: 'user-u', lastFetchAt: Date.now() - 60_000, updatedAt: Date.now() });
    const r = await w.get('/api/projects/p1/work', w.h.actorU);
    expect(r.status).toBe(200);
    const body = r.body as ProjectWorkResponse;
    expect(body.team.kind).toBe('team');
    expect(body.team.head?.versionId).toBe(w.h.gitlab.headOf(NS, 'refs/heads/main'));
    expect(body.team.presence.map((p) => p.memberId)).toEqual(['m-x']);
    expect(body.team.presence[0]!.mode).toBe('running');
    expect(body.mine).toHaveLength(1);
    expect(body.mine[0]).toMatchObject({ kind: 'mine', ref: U_LINE, isCurrent: true, slug: 'main', aheadOfTeam: 1, behindTeam: 0 });
    expect(body.mine[0]!.head?.versionId).toBe(a1);
    expect(body.mine[0]!.head?.actor.kind).toBe('user');
    expect(body.mine[0]!.presence.map((p) => p.memberId)).toEqual(['m-u']);
    expect(body.teammates).toHaveLength(1);
    expect(body.teammates[0]).toMatchObject({ kind: 'teammate', ref: V_LINE, aheadOfTeam: 1, behindTeam: 0, mergedInto: null });
    expect(body.teammates[0]!.owner?.displayName).toBe('user-v');
    expect(body.teammates[0]!.head?.versionId).toBe(b1);
    expect(body.teammates[0]!.head?.actor.kind).toBe('user');
    expect(body.teammates[0]!.presence).toEqual([{ memberId: 'm-v', displayName: 'V', avatarUrl: null, mode: 'editing', heartbeatAt: 'x' }]);
    expect(body.presenceStale).toBe(false);
    expect(body.fetchedAt).toBeGreaterThan(0);
    // rev-list agrees.
    const count = (from: string, to: string) => Number(execFileSync('git', ['rev-list', '--count', `${from}..${to}`], { cwd: w!.h.clones.cloneRootFor('user-u', 'p1').root, env: { ...process.env, GIT_DIR: w!.h.clones.cloneRootFor('user-u', 'p1').gitDir }, encoding: 'utf8' }).trim());
    expect(count(body.team.head!.versionId, b1)).toBe(body.teammates[0]!.aheadOfTeam);
    expect(leak(body, w.h.dataDir)).toBe(false);
    // Stale relay → dots greyed, nothing else changes (K2).
    w.healthy.current = false;
    expect((await w.get('/api/projects/p1/work', w.h.actorU)).body.presenceStale).toBe(true);
  });

  it('T-work-b: after the fake merges B\'s line, B\'s line is mergedInto team head, A\'s history rows reachable from team carry mergedInto, an unrelated line stays null', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    const merge = mergeIntoTeam(w.h, NS, `refs/heads/${V_LINE}`);
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const body = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(body.team.head?.versionId).toBe(merge);
    expect(body.teammates[0]!.mergedInto?.versionId).toBe(merge);
    expect(body.teammates[0]!.head?.mergedInto?.versionId).toBe(merge);
    expect(body.mine[0]!.mergedInto).toBeNull();
    expect(body.mine[0]!.head?.versionId).toBe(a1);
    // History rows: A's own line (a1 not published; the bootstrap it grew from is).
    const own = (await w.get('/api/projects/p1/history', w.h.actorU)).body as ProjectHistoryResponse;
    expect(own.versions.find((v) => v.versionId === a1)?.mergedInto ?? null).toBeNull();
    expect(own.versions.find((v) => v.kind === 'import')?.mergedInto?.versionId).toBe(merge);
    // B's line listed through ?ref= — b1 is published.
    const theirs = (await w.get(`/api/projects/p1/history?ref=${encodeURIComponent(V_LINE)}`, w.h.actorU)).body as ProjectHistoryResponse;
    expect(theirs.versions.find((v) => v.versionId === b1)?.mergedInto?.versionId).toBe(merge);
  });

  it('T-work-c: two /work 5 s apart → one fetch, second throttled; POST /gitlab/fetch force still fetches; file/raw reads make zero requests (F14c I8)', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const fetches = () => w!.h.spawned.filter((s) => s.argv[0] === 'fetch' || s.argv.includes('fetch')).length;
    const { upsertProjectGitLabSync } = await import('../../src/db.js');
    upsertProjectGitLabSync(w.h.db, { projectId: 'p1', userId: 'user-u', lastFetchAt: Date.now() - 60_000, updatedAt: Date.now() });
    const before = fetches();
    const first = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    const afterFirst = fetches();
    expect(afterFirst).toBeGreaterThan(before);
    expect(first.throttled).toBe(false);
    const second = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(second.throttled).toBe(true);
    expect(fetches()).toBe(afterFirst);
    // Reads in between: zero network.
    await w.get(`/api/projects/p1/history/${a1}/raw/index.html`, w.h.actorU);
    await w.get('/api/projects/p1/history', w.h.actorU);
    expect(fetches()).toBe(afterFirst);
    // A forced fetch through the F14c service still goes out (the switcher never passes force).
    const forced = await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    expect(forced.throttled).toBe(false);
    expect(fetches()).toBeGreaterThan(afterFirst);
  });

  it('T-work-e: a repeat /work with unchanged commits re-spawns no per-line git reads (commit facts are memoized by id); a new commit is still seen', async () => {
    w = await workHarness();
    await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const perLine = () => w!.h.spawned.filter((s) => s.argv.includes('rev-list') || s.argv.includes('log') || s.argv.includes('merge-base')).length;
    const first = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    const afterFirst = perLine();
    expect(afterFirst).toBeGreaterThan(0);
    const second = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(perLine()).toBe(afterFirst);
    const strip = (b: ProjectWorkResponse) => JSON.parse(JSON.stringify(b, (k, v) => (k === 'at' || k === 'fetchedAt' ? 0 : v)));
    expect(strip(second)).toEqual(strip(first));
    // A new own commit moves the head: its facts are computed fresh.
    const a2 = await w.run(w.h.actorU, 'index.html', '<h1>a2</h1>', 'run-a2');
    const third = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(third.mine[0]!.head?.versionId).toBe(a2);
    expect(third.mine[0]!.aheadOfTeam).toBe(2);
  });

  it('T-work-d: single-user → 409; non-GitLab → 404; no actor → 200 with mine: []; history?ref=<other> → read-only listing; ref=../x → 400 GITLAB_REF_INVALID with zero spawns', async () => {
    w = await workHarness();
    await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    // Anonymous: team from nothing (no clone to read without an actor), mine empty, no fetch.
    const reqBefore = w.h.gitlab.requestLog.length;
    const anon = await w.get('/api/projects/p1/work', null);
    expect(anon.status).toBe(200);
    expect(anon.body.mine).toEqual([]);
    expect(anon.body.teammates).toEqual([]);
    expect(w.h.gitlab.requestLog.length).toBe(reqBefore);
    // Non-GitLab project → 404.
    const { insertProject } = await import('../../src/db.js');
    insertProject(w.h.db, { id: 'm1', name: 'M', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
    expect((await w.get('/api/projects/m1/work', w.h.actorU)).status).toBe(404);
    expect((await w.get('/api/projects/m1/work', w.h.actorU)).body.error.code).toBe('PROJECT_NOT_GITLAB');
    expect((await w.get('/api/projects/nope/work', w.h.actorU)).status).toBe(404);
    // history?ref= teammate → read-only listing of B's line, remote.branch still A's own.
    const theirs = await w.get(`/api/projects/p1/history?ref=${encodeURIComponent(V_LINE)}`, w.h.actorU);
    expect(theirs.status).toBe(200);
    const listing = theirs.body as ProjectHistoryResponse;
    expect(listing.available && listing.readOnly).toBe(true);
    expect(listing.versions[0]!.versionId).toBe(b1);
    expect(listing.available && listing.remote?.branch).toBe(U_LINE);
    // history?ref=main → the team version.
    const team = await w.get('/api/projects/p1/history?ref=main', w.h.actorU);
    expect(team.body.readOnly).toBe(true);
    expect(team.body.versions[0].versionId).toBe(w.h.gitlab.headOf(NS, 'refs/heads/main'));
    // Grammar failure: 400 before any spawn.
    const spawnedBefore = w.h.spawned.length;
    for (const bad of ['../x', 'refs/tags/v1', 'feature/x', 'od/x/y', 'od/43-user-v/Bad', 'HEAD']) {
      const r = await w.get(`/api/projects/p1/history?ref=${encodeURIComponent(bad)}`, w.h.actorU);
      expect(r.status, bad).toBe(400);
      expect(r.body.error.code).toBe('GITLAB_REF_INVALID');
    }
    expect(w.h.spawned.length).toBe(spawnedBefore);
  });

  it('T-rv-m (F14f): after B sends for review, A\'s /work shows the teammate line in review; after merge publish null and mergedInto set', async () => {
    w = await workHarness();
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    const sent = await w.post('/api/projects/p1/publish', { expectedOwnHead: b1, title: 'Pricing' }, w.h.actorV);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const iid = sent.body.iid as number;
    // B's own view remembers the review too.
    const own = (await w.get('/api/projects/p1/work', w.h.actorV)).body as ProjectWorkResponse;
    expect(own.mine[0]!.publish).toMatchObject({ iid, state: 'in-review', approvals: 0, required: 1, canMerge: false });
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const body = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(body.teammates).toHaveLength(1);
    expect(body.teammates[0]!.publish).toMatchObject({ iid, state: 'in-review', approvals: 0, required: 1, canMerge: false });
    expect(body.teammates[0]!.publish!.webUrl).toContain('/-/merge_requests/');
    expect(leak(body, w.h.dataDir)).toBe(false);
    // A approves and publishes it through the review routes.
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    const approvedView = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(approvedView.teammates[0]!.publish).toMatchObject({ iid, state: 'approved', approvals: 1, canMerge: true });
    expect((await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: b1 }, w.h.actorU)).status).toBe(200);
    const after = (await w.get('/api/projects/p1/work', w.h.actorU)).body as ProjectWorkResponse;
    expect(after.teammates[0]!.publish).toBeNull();
    expect(after.teammates[0]!.mergedInto?.versionId).toBe(w.h.gitlab.headOf(NS, 'refs/heads/main'));
  }, 90_000);

  it('K8: single-user daemon → 409 GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE on /work and copy-page', async () => {
    w = await workHarness({ multiUser: false });
    const r = await w.get('/api/projects/p1/work', w.h.actorU);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    const c = await w.post('/api/projects/p1/work/copy-page', { fromRef: 'main', paths: ['index.html'] }, w.h.actorU);
    expect(c.status).toBe(409);
  });
});
