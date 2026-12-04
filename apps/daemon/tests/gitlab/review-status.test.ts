// Review status pushed to people — the daemon half. A merge reports the
// approvers proven for the merged head (so the hub can tell them too, not only
// the author), on both merge paths (the review page's Publish now and the
// author's own Publish when already approved); each event is reported exactly
// once; and `/work` carries `changes-requested` on a line whose review has an
// open request for changes, so the work bar can say "Changes requested".

import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectWorkResponse, PublishResult } from '@open-design/contracts';

import { gitAvailable } from './helpers.js';
import { workHarness, type WorkHarness } from './work-helpers.js';

describe.skipIf(!gitAvailable())('review status + notifications (daemon)', { timeout: 90_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  async function sendForReview(x: WorkHarness): Promise<{ iid: number; head: string }> {
    const head = await x.run(x.h.actorV, 'pricing.html', '<h1>b1</h1>', `run-${Math.random().toString(16).slice(2, 6)}`);
    const r = await x.post('/api/projects/p1/publish', { expectedOwnHead: head, title: 'Pricing & new hero' }, x.h.actorV);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { iid: (r.body as { iid: number }).iid, head };
  }

  it('review-page merge reports `merged` once with the approver ids and the review title', async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/merge`, { expectedLineHead: head }, w.h.actorU)).status).toBe(200);
    expect(w.reported.map((r) => r.kind)).toEqual(['opened', 'approved', 'merged']);
    expect(w.reported.filter((r) => r.kind === 'merged')).toHaveLength(1);
    expect(w.reported.at(-1)).toMatchObject({ kind: 'merged', actor: 'user-u', title: 'Pricing & new hero', approverGitlabIds: [42] });
    expect(w.reported[0]).toMatchObject({ kind: 'opened', title: 'Pricing & new hero' });
  });

  it("the author's own Publish on an approved review reports `merged` with the approvers", async () => {
    w = await workHarness();
    const { iid, head } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    const r = await w.post('/api/projects/p1/publish', { expectedOwnHead: head }, w.h.actorV);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((r.body as PublishResult).kind).toBe('merged');
    expect(w.reported.filter((e) => e.kind === 'merged')).toEqual([expect.objectContaining({ actor: 'user-v', approverGitlabIds: [42] })]);
  });

  it("/work: the author's line reads `changes-requested` after a request for changes, `in-review` again once it is approved", async () => {
    w = await workHarness();
    const { iid } = await sendForReview(w);
    expect((await w.post(`/api/projects/p1/reviews/${iid}/request-changes`, { note: 'Tighten the hero.' }, w.h.actorU)).status).toBe(200);
    const mine = (await w.get('/api/projects/p1/work', w.h.actorV)).body as ProjectWorkResponse;
    expect(mine.mine[0]!.publish).toMatchObject({ iid, state: 'changes-requested', canMerge: false });
    expect((await w.post(`/api/projects/p1/reviews/${iid}/approve`, {}, w.h.actorU)).status).toBe(200);
    const after = (await w.get('/api/projects/p1/work', w.h.actorV)).body as ProjectWorkResponse;
    expect(after.mine[0]!.publish).toMatchObject({ iid, state: 'approved', approvals: 1 });
  });
});
