// F14f §11 step 2 — the review-surface REST methods against the daemon fake:
// `approve` / `unapprove` / `createNote` / `listNotes` / `mergeRequests(state)`
// round-trip, a 403 on approve surfaces verbatim as GITLAB_FORBIDDEN, unapprove
// of nothing resolves null, and CE's `approved_by[].user` carries username/name.

import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';

import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import { gitAvailable, T, TV, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

describe.skipIf(!gitAvailable())('gitlab-api review methods (F14f)', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => { if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); } h = null; });

  it('approve / unapprove / notes / list(state) against the fake; 403 on approve is GITLAB_FORBIDDEN verbatim', async () => {
    h = await scaffoldHarness();
    const project = await h.gitlab.createProject({ pathWithNamespace: 'platform-design/api', seed: { 'index.html': 'x' }, groupId: 100, creatorId: 42 });
    await h.gitlab.seedCommit('platform-design/api', 'od/43-user-v/main', { 'a.html': 'a' });
    const api = createGitLabApi({ gitlabUrl: () => h!.gitlab.url });
    const mr = await api.createMergeRequest(TV, project.id, { source_branch: 'od/43-user-v/main', target_branch: 'main', title: 'A', squash: false, remove_source_branch: false });
    expect((await api.mergeRequests(T, project.id, 'opened')).map((m) => m.iid)).toEqual([mr.iid]);
    expect(await api.mergeRequests(T, project.id, 'merged')).toEqual([]);
    expect(await api.unapprove(T, project.id, mr.iid)).toBeNull();
    const approved = await api.approve(T, project.id, mr.iid);
    expect(approved.approved_by).toEqual([{ user: { id: 42, username: 'user-u', name: 'user-u' }, approved_at: expect.any(String) }]);
    expect(h.gitlab.approvalsLog).toEqual([{ iid: mr.iid, token4: 'glpa', action: 'unapprove' }, { iid: mr.iid, token4: 'glpa', action: 'approve' }]);
    const note = await api.createNote(T, project.id, mr.iid, '[design-loom:request-changes] tighten the hero');
    expect(note.body).toContain('tighten the hero');
    expect((await api.listNotes(T, project.id, mr.iid)).map((n) => n.body)).toEqual(['[design-loom:request-changes] tighten the hero']);
    expect((await api.unapprove(T, project.id, mr.iid))?.approved_by).toEqual([]);
    h.gitlab.failNext('approve-forbidden');
    await expect(api.approve(T, project.id, mr.iid)).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_FORBIDDEN', status: 403, details: expect.objectContaining({ gitlabMessage: '403 Forbidden - You are not allowed to approve this merge request' }) }));
    expect((await api.mergeRequests(T, project.id, 'all')).length).toBe(1);
  });
});
