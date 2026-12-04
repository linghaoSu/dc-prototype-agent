// F14f T-rv-a…l, n — review, approve and publish inside Design Loom against the
// fake GitLab: the author never approves (R2, before any network), the author
// never counts, merge goes through `mergeWithPrecondition` with the head the
// reviewer looked at (R3/J4), GitLab 403 verbatim with no re-lease (R1), the
// requester's token per action (R4), the merge base as compare base (R5),
// conflicts block only Publish now (R6), gates (R9), and no ref/token/path in
// any DTO (T-rv-n).

import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectHistoryCompareResponse, ProjectReview, ProjectReviewList, PublishResult } from '@open-design/contracts';

import type { RunActor } from '../../src/auth/principal.js';
import { gitAvailable, T, TC, TV } from './helpers.js';
import { NS, V_LINE, workHarness, type WorkHarness } from './work-helpers.js';

const HEX40 = /[0-9a-f]{40}/u;
const REF_RE = /\bod\/\d+-[a-z0-9._-]+\/[a-z0-9-]+|refs\/(?:heads|remotes)\//u;

describe.skipIf(!gitAvailable())('reviews (T-rv)', { timeout: 90_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  /** B (= V, Developer) changes `file` on the own line and sends it for review; returns `{ iid, head }`. */
  async function sendForReview(x: WorkHarness, file = 'pricing.html', body = '<h1>b1</h1>', as: RunActor = x.h.actorV): Promise<{ iid: number; head: string }> {
    const head = await x.run(as, file, body, `run-${file}-${Math.random().toString(16).slice(2, 6)}`);
    const r = await x.post('/api/projects/p1/publish', { expectedOwnHead: head, title: 'Pricing & new hero' }, as);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const res = r.body as PublishResult;
    expect(res.kind, JSON.stringify(res)).toBe('in_review');
    return { iid: (res as { iid: number }).iid, head };
  }
  const approveOnGitLab = (x: WorkHarness, iid: number, token: string) => fetch(`${x.h.gitlab.url}/api/v4/projects/${x.project().metadata.gitlab.projectId}/merge_requests/${iid}/approve`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  const bareGit = (x: WorkHarness, args: string[]) => execFileSync('git', args, { cwd: x.h.gitlab.projects().find((p) => p.pathWithNamespace === NS)!.bareDir, encoding: 'utf8' }).trim();

  it('T-rv-a/b: author B POST approve → 403 REVIEW_SELF_APPROVAL with no GitLab call; B approving through GitLab does not count, mergeBlockedBy approvals', async () => {
    w = await workHarness();
    const { iid } = await sendForReview(w);
    const logBefore = w.h.gitlab.approvalsLog.length;
    const self = await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorV);
    expect(self.status).toBe(403);
    expect(self.body.error.code).toBe('REVIEW_SELF_APPROVAL');
    expect(w.h.gitlab.approvalsLog.length).toBe(logBefore);
    // B self-approves in the GitLab UI (CE allows it).
    expect((await approveOnGitLab(w, iid, TV)).status).toBe(201);
    const a = await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const dto = a.body as ProjectReview;
    expect(dto.approvals).toMatchObject({ count: 0, required: 1, policy: 'requires_approval', self: false, author: false });
    expect(dto.approvals.approvedBy.map((x) => x.gitlabId)).toEqual([43]);
    expect(dto.canMerge).toBe(false);
    expect(dto.mergeBlockedBy).toBe('approvals');
    expect(dto.canApprove).toBe(true);
    // The author's own view.
    const b = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorV)).body as ProjectReview;
    expect(b.approvals).toMatchObject({ author: true, self: true, count: 0 });
    expect(b.canApprove).toBe(false);
  });

  it('T-rv-c/e: nobody approved → merge 409 PUBLISH_APPROVALS_REQUIRED, no PUT; A approves → canMerge, merge → merged through mergeWithPrecondition (retry null) with sha = lineHead and A\'s token', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    const blocked = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatchObject({ code: 'PUBLISH_APPROVALS_REQUIRED', details: { required: 1, current: 0 } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
    const approved = await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((approved.body as ProjectReview)).toMatchObject({ canMerge: true, mergeBlockedBy: null, canUnapprove: true, approvals: { count: 1, self: true } });
    expect(w.events.at(-1)).toMatchObject({ type: 'review-changed', reason: 'approved', approvals: { current: 1 } });
    // T-rv-e: spy the choke point.
    const real = w.publish.mergeWithPrecondition;
    const calls: unknown[][] = [];
    (w.publish as { mergeWithPrecondition: typeof real }).mergeWithPrecondition = (...args) => { calls.push(args); return real(...args); };
    const merged = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect((merged.body as ProjectReview).state).toBe('merged');
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBeNull(); // retry: null
    expect(calls[0]![5]).toBe(head);
    expect(w.h.gitlab.mergeLog).toEqual([{ iid, token4: T.slice(0, 4), sha: head }]);
    expect(w.h.gitlab.requestLog.filter((r) => r.path.endsWith('/merge')).every((r) => r.authorization === `Bearer ${T}`)).toBe(true);
    expect(w.h.gitlab.headOf(NS, 'refs/heads/main')).toBe(bareGit(w, ['rev-parse', 'refs/heads/main']));
    expect(bareGit(w, ['rev-list', '--parents', '-1', 'refs/heads/main']).split(' ')).toContain(head);
    expect(w.events.at(-2)).toMatchObject({ type: 'review-changed', state: 'merged', reason: 'merged' });
    expect(w.events.at(-1)).toMatchObject({ type: 'work-changed' });
    expect(w.reported.map((r) => r.kind)).toEqual(['opened', 'approved', 'merged']);
    // Author's open review pointer stays until the author's next /work notices (D-g: no directory here).
    const again = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe('merged');
  });

  it('T-rv-d: failNext(merge-forbidden) → 403 GITLAB_FORBIDDEN verbatim, one PUT /merge, no re-lease for another user', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    const leasesBefore = w.h.leases.length;
    w.h.gitlab.failNext('merge-forbidden');
    const r = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('GITLAB_FORBIDDEN');
    expect(r.body.error.details.gitlabMessage).toBe('403 Forbidden - You are not allowed to merge this merge request');
    expect(w.h.gitlab.requestLog.filter((x) => x.method === 'PUT' && x.path.endsWith('/merge'))).toHaveLength(1);
    const leases = w.h.leases.slice(leasesBefore);
    expect(leases).toHaveLength(1);
    expect(leases.every((l) => l.runtimeKey === 'odr_user-u')).toBe(true);
    expect(w.h.gitlab.mergeRequests().find((m) => m.iid === iid)!.state).toBe('opened');
  });

  it('T-rv-f: B pushed again after the reviewer looked → merge 409 GITLAB_MERGE_BLOCKED{moved}, mergeLog empty; DTO reports moved', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    await w.run(w.h.actorV, 'pricing.html', '<h1>b2</h1>', 'run-b2');
    const r = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'moved' } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(dto.lineHead).not.toBe(head);
    // Batch 1 item 4: A approved the earlier head; the refreshed head needs a fresh approval.
    expect(dto).toMatchObject({ canMerge: false, mergeBlockedBy: 'approvals', canApprove: true, approvals: { count: 0 } });
    // GitLab ahead of the fetched clone → moved: simulate through a stubbed mergeRequest.
    const realMr = w.h.api.mergeRequest.bind(w.h.api);
    (w.h.api as { mergeRequest: typeof realMr }).mergeRequest = async (...args) => ({ ...(await realMr(...args)), sha: 'f'.repeat(40) });
    const moved = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(moved).toMatchObject({ canMerge: false, mergeBlockedBy: 'moved' });
  });

  it('T-rv-g: every action rides the requester\'s token; lease operation is approve / api / merge with projectId', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    await w.h.clones.ensureUserClone(w.h.actorC, w.project()); // C's first clone leases `clone` (F14c); not an action lease
    const from = w.h.leases.length;
    expect((await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/unapprove`, {}, w.h.actorU)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/request-changes`, { note: 'smaller hero' }, w.h.actorC)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorC)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU)).status).toBe(200);
    const ops = w.h.leases.slice(from).map((l) => `${l.runtimeKey}:${l.purpose.operation}`);
    expect(ops).toEqual(['odr_user-u:api', 'odr_user-u:approve', 'odr_user-u:approve', 'odr_user-c:api', 'odr_user-c:approve', 'odr_user-u:merge']);
    expect(w.h.leases.slice(from).every((l) => l.purpose.projectId === 'p1')).toBe(true);
    expect(w.h.gitlab.approvalsLog).toEqual([
      { iid, token4: T.slice(0, 4), action: 'approve' },
      { iid, token4: T.slice(0, 4), action: 'unapprove' },
      { iid, token4: TC.slice(0, 4), action: 'note' },
      { iid, token4: TC.slice(0, 4), action: 'approve' },
    ]);
    expect(w.h.gitlab.mergeLog).toEqual([{ iid, token4: T.slice(0, 4), sha: head }]);
  });

  it('T-rv-h: required 2, C Developer: A + C approve → A canMerge; GitLab stricter than the hint → 403 verbatim; hint says not-allowed → 409 with no PUT; level unknown → 503, no PUT', async () => {
    w = await workHarness({ policy: { mergePolicy: 'requires_approval', requiredApprovals: 2 } });
    const { iid, head } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    const afterOne = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(afterOne).toMatchObject({ canMerge: false, mergeBlockedBy: 'approvals', approvals: { count: 1, required: 2 } });
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorC)).status).toBe(200);
    const a = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(a).toMatchObject({ canMerge: true, approvals: { count: 2 } });
    // C is Developer (30) in the group → the hint says allowed (D-d); the protected branch (merge level 40) is GitLab's call.
    w.h.gitlab.accessLevel(TC, NS, 20);
    const c = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorC)).body as ProjectReview;
    expect(c).toMatchObject({ canMerge: true, approvals: { count: 2 } });
    const forbidden = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorC);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('GITLAB_FORBIDDEN');
    expect(w.h.gitlab.requestLog.filter((x) => x.method === 'PUT' && x.path.endsWith('/merge'))).toHaveLength(1);
    // Finding 3: the group level below 30 → the DTO says not-allowed AND the server enforces it (R1), no PUT reaches GitLab.
    w.h.gitlab.setGroupMember(100, 44, 20);
    const c2 = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorC)).body as ProjectReview;
    expect(c2).toMatchObject({ canMerge: false, mergeBlockedBy: 'not-allowed' });
    const blocked = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorC);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'not-allowed' } });
    expect(w.h.gitlab.requestLog.filter((x) => x.method === 'PUT' && x.path.endsWith('/merge'))).toHaveLength(1);
    // Member level unavailable (GitLab hiccup) is not "below 30": the DTO hides the button, the merge answers 503 retryable, no PUT.
    const realMember = w.h.api.groupMember.bind(w.h.api);
    (w.h.api as { groupMember: typeof realMember }).groupMember = async () => { throw new Error('boom'); };
    const unknown = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(unknown).toMatchObject({ canMerge: false, mergeBlockedBy: 'not-allowed' });
    const unavailable = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error).toMatchObject({ code: 'GITLAB_UNAVAILABLE', details: { retryable: true, reason: 'member-level-unknown' } });
    (w.h.api as { groupMember: typeof realMember }).groupMember = realMember;
    expect(w.h.gitlab.mergeRequests().find((m) => m.iid === iid)!.state).toBe('opened');
    expect((await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU)).status).toBe(200);
  });

  it('T-rv-i: team advanced after B branched → only B\'s pages; mergeBase = git merge-base; compare.from = mergeBase; /history/compare agrees', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    // A publishes a non-overlapping page directly (fake seed onto main).
    await w.h.gitlab.seedCommit(NS, 'main', { 'about.html': '<h1>about</h1>' });
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(dto.changes.map((c) => c.path)).toEqual(['pricing.html']);
    expect(dto.changes[0]).toMatchObject({ status: 'M', kind: 'page', compare: { from: dto.mergeBase, to: head } });
    expect(dto.lineHead).toBe(head);
    expect(dto.teamHead).toBe(w.h.gitlab.headOf(NS, 'refs/heads/main'));
    expect(dto.mergeBase).toBe(bareGit(w, ['merge-base', head, 'refs/heads/main']));
    expect(dto.mergeBase).not.toBe(dto.teamHead);
    expect(dto.conflicts).toEqual({ blocked: false, paths: [] });
    const cmp = await w.get(`/api/projects/p1/history/compare?from=${dto.mergeBase}&to=${dto.lineHead}`, w.h.actorU);
    expect(cmp.status, JSON.stringify(cmp.body)).toBe(200);
    expect((cmp.body as ProjectHistoryCompareResponse).files.map((f) => f.path)).toEqual(['pricing.html']);
    // List: no clone work, B's review listed with the count.
    const list = (await w.get('/api/projects/p1/reviews', w.h.actorU)).body as ProjectReviewList;
    expect(list.reviews).toHaveLength(1);
    expect(list.reviews[0]).toMatchObject({ iid, state: 'opened', title: 'Pricing & new hero', line: { title: "user-v's work", slug: 'main' }, approvals: { count: 0, required: 1 } });
  });

  it('T-rv-j: overlapping change on both sides → conflicts blocked, mergeBlockedBy conflicts, merge 409 {conflicts, paths}, approve still 200', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w, 'index.html', '<h1>b-index</h1>');
    await w.h.gitlab.seedCommit(NS, 'main', { 'index.html': '<h1>team-index</h1>' });
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(dto.conflicts).toEqual({ blocked: true, paths: ['index.html'] });
    expect(dto).toMatchObject({ canMerge: false, mergeBlockedBy: 'conflicts', canApprove: true });
    const approved = await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU);
    expect(approved.status).toBe(200);
    expect((approved.body as ProjectReview).mergeBlockedBy).toBe('conflicts');
    const r = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'conflicts', paths: ['index.html'] } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
  });

  it('B17: a changed stylesheet in a review names the pages that load it', async () => {
    w = await workHarness();
    await w.run(w.h.actorV, 'index.html', '<link rel="stylesheet" href="app.css"><h1>home</h1>', 'run-index');
    const { iid } = await sendForReview(w, 'app.css', 'body{color:red}');
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    const css = dto.changes.find((c) => c.path === 'app.css')!;
    expect(css).toMatchObject({ status: 'A', kind: 'code', affectsPages: ['index.html'] });
    expect(dto.changes.find((c) => c.path === 'index.html')!.affectsPages).toBeUndefined();
    // B18: the route carries the page-centric layout — the page once, "via" the stylesheet it loads.
    const indexStatus = dto.changes.find((c) => c.path === 'index.html')!.status;
    expect(dto.layout).toEqual({
      pages: [{ path: 'index.html', status: indexStatus, via: ['app.css'] }],
      files: { count: 1, affectedPages: 1, stylesAndScripts: [{ path: 'app.css', status: 'A', affectsPages: ['index.html'] }], resources: [] },
      snapshots: [],
    });
  });

  it('B5: a code file both sides changed — kept as "yours" by the daemon\'s merge=ours driver but refused by GitLab\'s own merge — blocks Publish now as needing a combine; no PUT /merge', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w, 'app.js', 'export const a = 1; // b\n');
    await w.h.gitlab.seedCommit(NS, 'main', { 'app.js': 'export const a = 2; // team\n' });
    const approved = await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(dto.conflicts).toEqual({ blocked: true, paths: ['app.js'] });
    expect(dto).toMatchObject({ canMerge: false, mergeBlockedBy: 'conflicts' });
    const r = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'conflicts', paths: ['app.js'] } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
  });

  it('B5: non-overlapping edits to a code file on both sides merge cleanly on GitLab too → not blocked', async () => {
    w = await workHarness();
    const base = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    await w.h.gitlab.seedCommit(NS, 'main', { 'app.js': base });
    const mine = base.replace('export const v1 = 1;', 'export const v1 = 100;');
    const { iid } = await sendForReview(w, 'app.js', mine);
    await w.h.gitlab.seedCommit(NS, 'main', { 'app.js': base.replace('export const v10 = 10;', 'export const v10 = 1000;') });
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(dto.conflicts).toEqual({ blocked: false, paths: [] });
  });

  it('T-rv-k: single-user → 409; non-GitLab → 404; direct_merge → required 0 and canMerge for a Maintainer; no actor → 403', async () => {
    w = await workHarness({ multiUser: false });
    expect((await w.get('/api/projects/p1/reviews', w.h.actorU)).body.error.code).toBe('GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE');
    expect((await w.post('/api/projects/p1/reviews/1/approve', {}, w.h.actorU)).status).toBe(409);
    await w.close();
    w = await workHarness({ policy: { mergePolicy: 'direct_merge', requiredApprovals: 0 } });
    const { insertProject } = await import('../../src/db.js');
    insertProject(w.h.db, { id: 'm1', name: 'M', metadata: { kind: 'prototype' }, createdAt: 1, updatedAt: 1 });
    expect((await w.get('/api/projects/m1/reviews', w.h.actorU)).body.error.code).toBe('PROJECT_NOT_GITLAB');
    expect((await w.get('/api/projects/p1/reviews', null)).status).toBe(403);
    expect((await w.get('/api/projects/p1/reviews/999', w.h.actorU)).body.error.code).toBe('REVIEW_NOT_FOUND');
    // Under direct_merge publish merges straight away; open an MR by hand to see the DTO.
    const head = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    const mrRes = await fetch(`${w.h.gitlab.url}/api/v4/projects/${w.project().metadata.gitlab.projectId}/merge_requests`, { method: 'POST', headers: { authorization: `Bearer ${TV}`, 'content-type': 'application/json' }, body: JSON.stringify({ source_branch: V_LINE, target_branch: 'main', title: 'direct' }) });
    const { iid } = (await mrRes.json()) as { iid: number };
    const dto = (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body as ProjectReview;
    expect(dto.approvals).toMatchObject({ required: 0, policy: 'direct_merge', count: 0 });
    expect(dto).toMatchObject({ canMerge: true, mergeBlockedBy: null, lineHead: head });
    // A hand-made MR from an unrelated branch is not a review.
    await w.h.gitlab.seedCommit(NS, 'feature/x', { 'x.html': 'x' });
    const foreign = await fetch(`${w.h.gitlab.url}/api/v4/projects/${w.project().metadata.gitlab.projectId}/merge_requests`, { method: 'POST', headers: { authorization: `Bearer ${TV}`, 'content-type': 'application/json' }, body: JSON.stringify({ source_branch: 'feature/x', target_branch: 'main', title: 'foreign' }) });
    const foreignIid = ((await foreign.json()) as { iid: number }).iid;
    expect((await w.get(`/api/projects/p1/reviews/${foreignIid}`, w.h.actorU)).body.error.code).toBe('REVIEW_NOT_FOUND');
    expect(((await w.get('/api/projects/p1/reviews', w.h.actorU)).body as ProjectReviewList).reviews.map((r) => r.iid)).toEqual([iid]);
  });

  it('T-rv-o: an od/* MR targeting a non-default branch is not a review — GET 409 REVIEW_TARGET_MISMATCH, approve/merge refused, no PUT /merge, not listed', async () => {
    w = await workHarness();
    const head = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.gitlab.seedCommit(NS, 'some-other-branch', { 'other.html': '<h1>other</h1>' });
    const mrRes = await fetch(`${w.h.gitlab.url}/api/v4/projects/${w.project().metadata.gitlab.projectId}/merge_requests`, { method: 'POST', headers: { authorization: `Bearer ${TV}`, 'content-type': 'application/json' }, body: JSON.stringify({ source_branch: V_LINE, target_branch: 'some-other-branch', title: 'sideways' }) });
    const { iid } = (await mrRes.json()) as { iid: number };
    const got = await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU);
    expect(got.status).toBe(409);
    expect(got.body.error.code).toBe('REVIEW_TARGET_MISMATCH');
    expect(JSON.stringify(got.body)).not.toContain('some-other-branch');
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).body.error.code).toBe('REVIEW_TARGET_MISMATCH');
    expect(w.h.gitlab.approvalsLog).toEqual([]);
    // Even an approval recorded on GitLab directly does not let the daemon merge sideways.
    expect((await approveOnGitLab(w, iid, T)).status).toBe(201);
    const merged = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(merged.status).toBe(409);
    expect(merged.body.error.code).toBe('REVIEW_TARGET_MISMATCH');
    expect(w.h.gitlab.mergeLog).toEqual([]);
    expect(w.h.gitlab.headOf(NS, 'refs/heads/some-other-branch')).not.toBe(head);
    expect(((await w.get('/api/projects/p1/reviews', w.h.actorU)).body as ProjectReviewList).reviews).toEqual([]);
    // The choke point itself refuses too (self-sufficient, R3).
    await expect(w.publish.mergeWithPrecondition(T, null, w.project(), iid, { mergePolicy: 'direct_merge', requiredApprovals: 0 }, head)).rejects.toMatchObject({ code: 'REVIEW_TARGET_MISMATCH' });
    expect(w.h.gitlab.mergeLog).toEqual([]);
  });

  it('T-rv-p: the line ref vanished from GitLab while the MR stayed open → GET 409 GITLAB_MERGE_BLOCKED{moved}; merge refused with no PUT (conflict gate fails closed)', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    // GitLab lost the source branch (fake: bare + U's tracking ref, the fetch refspec does not prune) but the MR is still `opened` with the old sha.
    bareGit(w, ['update-ref', '-d', `refs/heads/${V_LINE}`]);
    const { gitDir } = w.h.clones.cloneRootFor(w.h.actorU.hubUserId, 'p1');
    execFileSync('git', ['--git-dir', gitDir, 'update-ref', '-d', `refs/remotes/origin/${V_LINE}`]);
    const realMr = w.h.api.mergeRequest.bind(w.h.api);
    (w.h.api as { mergeRequest: typeof realMr }).mergeRequest = async (...args) => ({ ...(await realMr(...args)), sha: head });
    const got = await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU);
    expect(got.status).toBe(409);
    expect(got.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'moved' } });
    expect(JSON.stringify(got.body)).not.toMatch(REF_RE);
    const merged = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU);
    expect(merged.status).toBe(409);
    expect(merged.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'moved' } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
  });

  it('T-rv-l: request-changes by A who approved → marker note, A removed from approved_by, note stripped in DTO; unapprove when not approved → 409', async () => {
    w = await workHarness();
    const { iid } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    const r = await w.post(`/api/projects/p1/reviews/${iid}/request-changes`, { note: 'Please tighten the hero copy.' }, w.h.actorU);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const dto = r.body as ProjectReview;
    expect(dto.requestedChanges).toHaveLength(1);
    expect(dto.requestedChanges[0]).toMatchObject({ note: 'Please tighten the hero copy.', by: { gitlabId: 42 } });
    expect(dto.approvals).toMatchObject({ count: 0, self: false });
    expect(dto.canApprove).toBe(true);
    const mr = w.h.gitlab.mergeRequests().find((m) => m.iid === iid)!;
    expect(mr.notes[0]!.body).toBe('[design-loom:request-changes] Please tighten the hero copy.');
    expect(mr.approved_by).toEqual([]);
    expect(w.events.at(-1)).toMatchObject({ type: 'review-changed', reason: 'changes-requested' });
    expect(w.reported.at(-1)).toMatchObject({ kind: 'changes_requested', actor: 'user-u' });
    const un = await w.post(`/api/projects/p1/reviews/${iid}/unapprove`, {}, w.h.actorU);
    expect(un.status).toBe(409);
    expect(un.body.error.code).toBe('REVIEW_NOT_APPROVED_BY_YOU');
    expect((await w.post(`/api/projects/p1/reviews/${iid}/request-changes`, { note: '' }, w.h.actorU)).status).toBe(400);
    // Approve twice → 409 REVIEW_ALREADY_APPROVED.
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).body.error.code).toBe('REVIEW_ALREADY_APPROVED');
  });

  it('T-rv-n: no DTO field carries a ref, a token, a host path or the data dir; line.title is "<owner>\'s work"', async () => {
    w = await workHarness();
    const { iid } = await sendForReview(w);
    const bodies = [
      (await w.get(`/api/projects/p1/reviews/${iid}`, w.h.actorU)).body,
      (await w.get('/api/projects/p1/reviews', w.h.actorU)).body,
      (await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).body,
    ];
    for (const body of bodies) {
      const s = JSON.stringify(body);
      expect(s).not.toContain(w.h.dataDir);
      expect(s).not.toMatch(/glpat-/u);
      expect(s).not.toMatch(/\/Users\/|\/tmp\/|\/var\//u);
      expect(s).not.toMatch(REF_RE);
    }
    const dto = bodies[0] as ProjectReview;
    expect(dto.line).toEqual({ title: "user-v's work", slug: 'main' });
    expect(dto.author.displayName).toBe('user-v');
    // Version ids are the only 40-hex values and they are compare handles.
    expect(HEX40.test(dto.lineHead)).toBe(true);
    expect(dto.webUrl).toContain('/-/merge_requests/');
  });
});
