// Batch 1 items 4 and 5 — an approval counts only for the head it was given
// for (publish auto-merge and review merge alike), the line owner never counts
// even when a teammate opened the review, an open "request changes" blocks the
// merge until that member approves a later head, and a clean auto-combine at
// publish time writes the team's bytes into the user's work tree (refused
// while the user has a live run or unsaved edits on the combined paths).

import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectReview, PublishResult } from '@open-design/contracts';

import type { RunActor } from '../../src/auth/principal.js';
import { gitAvailable, T, TC, TV } from './helpers.js';
import { NS, V_LINE, workHarness, type WorkHarness } from './work-helpers.js';

describe.skipIf(!gitAvailable())('approvals are bound to the head they approved', { timeout: 90_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  async function sendForReview(x: WorkHarness, file = 'pricing.html', body = '<h1>b1</h1>', as: RunActor = x.h.actorV): Promise<{ iid: number; head: string }> {
    const head = await x.run(as, file, body, `run-${file}-${Math.random().toString(16).slice(2, 6)}`);
    const r = await x.post('/api/projects/p1/publish', { expectedOwnHead: head }, as);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((r.body as PublishResult).kind, JSON.stringify(r.body)).toBe('in_review');
    return { iid: (r.body as { iid: number }).iid, head };
  }
  const glPost = (x: WorkHarness, iid: number, action: 'approve' | 'unapprove', token: string) => fetch(`${x.h.gitlab.url}/api/v4/projects/${x.project().metadata.gitlab.projectId}/merge_requests/${iid}/${action}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  const review = async (x: WorkHarness, iid: number, as: RunActor) => (await x.get(`/api/projects/p1/reviews/${iid}`, as)).body as ProjectReview;

  it('approve at X, push Y: publish does not merge, the review merge is refused, the approval reads stale; re-approving the new head counts', async () => {
    w = await workHarness();
    const { iid, head: x } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: x }, w.h.actorU)).status).toBe(200);
    // V changes the page again; the approval was for X.
    const y = await w.run(w.h.actorV, 'pricing.html', '<h1>unreviewed</h1>', 'run-y');
    const pub = await w.post('/api/projects/p1/publish', { expectedOwnHead: y }, w.h.actorV);
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body).toMatchObject({ kind: 'review_updated', approvals: { required: 1, current: 0 } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
    const dto = await review(w, iid, w.h.actorU);
    expect(dto.lineHead).toBe(y);
    expect(dto).toMatchObject({ canMerge: false, mergeBlockedBy: 'approvals', canApprove: true, approvals: { count: 0, self: true } });
    expect(dto.approvals.approvedBy.find((a) => a.gitlabId === 42)?.staleApproval).toBe(true);
    const merge = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: y }, w.h.actorU);
    expect(merge.status).toBe(409);
    expect(merge.body.error).toMatchObject({ code: 'PUBLISH_APPROVALS_REQUIRED', details: { required: 1, current: 0 } });
    expect(w.h.gitlab.mergeLog).toEqual([]);
    // U looks again and approves Y.
    const again = await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: y }, w.h.actorU);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ canMerge: true, approvals: { count: 1 } });
    // Approving a head the reviewer did not see is refused.
    const stale = await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: x }, w.h.actorC);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'moved' } });
    expect((await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: y }, w.h.actorU)).status).toBe(200);
    expect(w.h.gitlab.mergeLog).toEqual([{ iid, token4: T.slice(0, 4), sha: y }]);
  });

  it('a GitLab approval given before the head moved does not count; one given after it does', async () => {
    w = await workHarness();
    const { iid } = await sendForReview(w);
    expect((await glPost(w, iid, 'approve', TC)).status).toBe(201);
    expect((await review(w, iid, w.h.actorU)).approvals.count).toBe(1);
    const y = await w.run(w.h.actorV, 'pricing.html', '<h1>later</h1>', 'run-later');
    const moved = await review(w, iid, w.h.actorU);
    expect(moved.lineHead).toBe(y);
    expect(moved).toMatchObject({ canMerge: false, mergeBlockedBy: 'approvals', approvals: { count: 0 } });
    expect(moved.approvals.approvedBy[0]!.staleApproval).toBe(true);
    expect((await glPost(w, iid, 'unapprove', TC)).status).toBe(201);
    await new Promise((r) => setTimeout(r, 5));
    expect((await glPost(w, iid, 'approve', TC)).status).toBe(201);
    expect(await review(w, iid, w.h.actorU)).toMatchObject({ canMerge: true, approvals: { count: 1 } });
  });

  it('the line owner never counts, even when a teammate opened the review', async () => {
    w = await workHarness();
    const head = await w.run(w.h.actorV, 'pricing.html', '<h1>v</h1>', 'run-v');
    // U opens the review of V's line by hand in GitLab: U is the MR author, V owns the line.
    const mrRes = await fetch(`${w.h.gitlab.url}/api/v4/projects/${w.project().metadata.gitlab.projectId}/merge_requests`, { method: 'POST', headers: { authorization: `Bearer ${T}`, 'content-type': 'application/json' }, body: JSON.stringify({ source_branch: V_LINE, target_branch: 'main', title: 'by u' }) });
    const { iid } = (await mrRes.json()) as { iid: number };
    const asOwner = await review(w, iid, w.h.actorV);
    expect(asOwner.canApprove).toBe(false);
    const self = await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: head }, w.h.actorV);
    expect(self.status).toBe(403);
    expect(self.body.error.code).toBe('REVIEW_SELF_APPROVAL');
    // V approves through GitLab directly: still not counted.
    expect((await glPost(w, iid, 'approve', TV)).status).toBe(201);
    const dto = await review(w, iid, w.h.actorC);
    expect(dto).toMatchObject({ canMerge: false, mergeBlockedBy: 'approvals', approvals: { count: 0 } });
    const merge = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorC);
    expect(merge.status).toBe(409);
    expect(merge.body.error.code).toBe('PUBLISH_APPROVALS_REQUIRED');
    expect(w.h.gitlab.mergeLog).toEqual([]);
  });

  it('an open request for changes blocks merging until that member approves a later head', async () => {
    w = await workHarness();
    const { iid, head: x } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: x }, w.h.actorU)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/request-changes`, { note: 'hero is too big' }, w.h.actorC)).status).toBe(200);
    const dto = await review(w, iid, w.h.actorU);
    expect(dto).toMatchObject({ canMerge: false, mergeBlockedBy: 'changes-requested', approvals: { count: 1 } });
    expect(dto.requestedChanges.map((r) => r.by.gitlabId)).toEqual([44]);
    const merge = await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: x }, w.h.actorU);
    expect(merge.status).toBe(409);
    expect(merge.body.error).toMatchObject({ code: 'GITLAB_MERGE_BLOCKED', details: { reason: 'changes-requested' } });
    // The author publishing again does not slip past it either.
    const pub = await w.post('/api/projects/p1/publish', { expectedOwnHead: x }, w.h.actorV);
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.kind).toBe('review_updated');
    expect(w.h.gitlab.mergeLog).toEqual([]);
    // V addresses it; U and C approve the new head → mergeable.
    const y = await w.run(w.h.actorV, 'pricing.html', '<h1>smaller hero</h1>', 'run-fix');
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: y }, w.h.actorU)).status).toBe(200);
    expect(await review(w, iid, w.h.actorU)).toMatchObject({ canMerge: false, mergeBlockedBy: 'changes-requested' });
    await new Promise((r) => setTimeout(r, 5));
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, { expectedLineHead: y }, w.h.actorC)).status).toBe(200);
    const ok = await review(w, iid, w.h.actorU);
    expect(ok).toMatchObject({ canMerge: true, mergeBlockedBy: null, approvals: { count: 2 } });
    expect(ok.requestedChanges).toEqual([]);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: y }, w.h.actorU)).status).toBe(200);
  });
});

describe.skipIf(!gitAvailable())('a clean auto-combine at publish updates the work tree', { timeout: 90_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });
  const show = (x: WorkHarness, actor: RunActor, rev: string) => {
    const { root, gitDir } = x.h.clones.cloneRootFor(actor.hubUserId, 'p1');
    return execFileSync('git', ['show', rev], { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' });
  };

  it('after the combine the work tree has the teammate\'s bytes and a later commit keeps them', async () => {
    w = await workHarness();
    const mine = await w.run(w.h.actorV, 'v.html', '<h1>v</h1>', 'run-v');
    await w.h.gitlab.seedCommit(NS, 'main', { 'about.html': '<h1>team about</h1>', 'index.html': '<h1>team index</h1>' });
    const r = await w.post('/api/projects/p1/publish', { expectedOwnHead: mine }, w.h.actorV);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.kind).toBe('in_review');
    const root = w.h.clones.cloneRootFor('user-v', 'p1').root;
    expect(await readFile(path.join(root, 'about.html'), 'utf8')).toBe('<h1>team about</h1>');
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>team index</h1>');
    expect(await readFile(path.join(root, 'v.html'), 'utf8')).toBe('<h1>v</h1>');
    const next = await w.run(w.h.actorV, 'other.html', '<h1>other</h1>', 'run-other');
    expect(show(w, w.h.actorV, `${next}:about.html`)).toBe('<h1>team about</h1>');
    expect(show(w, w.h.actorV, `${next}:index.html`)).toBe('<h1>team index</h1>');
  });

  it('refuses before combining while the user has a live run or unsaved edits on a combined page', async () => {
    w = await workHarness();
    const mine = await w.run(w.h.actorV, 'v.html', '<h1>v</h1>', 'run-v');
    await w.h.gitlab.seedCommit(NS, 'main', { 'about.html': '<h1>team about</h1>' });
    const own = () => w!.local(w!.h.actorV, `refs/heads/${V_LINE}`);
    w.running.current = true;
    const busy = await w.post('/api/projects/p1/publish', { expectedOwnHead: mine }, w.h.actorV);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('WORK_LINE_BUSY');
    expect(own()).toBe(mine);
    w.running.current = false;
    const root = w.h.clones.cloneRootFor('user-v', 'p1').root;
    await writeFile(path.join(root, 'about.html'), '<h1>my unsaved about</h1>');
    const dirty = await w.post('/api/projects/p1/publish', { expectedOwnHead: mine }, w.h.actorV);
    expect(dirty.status).toBe(409);
    expect(dirty.body.error).toMatchObject({ code: 'WORK_LINE_BUSY', details: { reason: 'unsaved', paths: ['about.html'] } });
    expect(own()).toBe(mine);
    expect(await readFile(path.join(root, 'about.html'), 'utf8')).toBe('<h1>my unsaved about</h1>');
    expect(w.h.gitlab.mergeRequests()).toEqual([]);
  });
});
