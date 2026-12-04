// The review-event body the daemon hands the hub: the review title rides as
// `reviewTitle` (the hub stores it in the inbox payload so a notification names
// the review), and a `merged` event carries the approvers so they are told too.

import { describe, expect, it } from 'vitest';

import { createReviewEventReporter } from '../../src/services/gitlab/review-events.js';

describe('createReviewEventReporter', () => {
  it('forwards reviewTitle and approverGitlabIds; omits approvers when none are known', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const report = createReviewEventReporter({
      hub: { postReviewEvent: async (_k, _w, _p, body) => { posted.push(body); return { status: 202 }; } },
      projectName: () => 'Checkout',
      log: () => undefined,
    });
    const project = { id: 'p1', metadata: { gitlab: { workspaceId: 'g1' } } } as never;
    const actor = { hubUserId: 'u' } as never;
    await report(actor, project, { controlKey: 'odc_x' } as never, { iid: 7, kind: 'merged', title: 'New hero', authorGitlabId: 43, lineTitle: "Mei's work", approverGitlabIds: [42, 44] });
    await report(actor, project, { controlKey: 'odc_x' } as never, { iid: 7, kind: 'opened', title: 'New hero', authorGitlabId: 43, lineTitle: "Mei's work" });
    expect(posted[0]).toEqual({ iid: 7, kind: 'merged', authorGitlabId: 43, projectName: 'Checkout', lineTitle: "Mei's work", reviewTitle: 'New hero', approverGitlabIds: [42, 44] });
    expect(posted[1]).toEqual({ iid: 7, kind: 'opened', authorGitlabId: 43, projectName: 'Checkout', lineTitle: "Mei's work", reviewTitle: 'New hero' });
  });
});
