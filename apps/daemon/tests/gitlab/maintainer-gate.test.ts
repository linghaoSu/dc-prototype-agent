// F14d T-gate-a/b — the Maintainer check is live against GitLab at create time
// (`GET /groups/:id/members/all/:uid`), never the hub's cached picker answer;
// a demotion between `verify_access` and `protect` fails at `protect` with the
// same code, pushes no own line and keeps the repo.

import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';

import { getProjectGitLabScaffold } from '../../src/db.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

describe.skipIf(!gitAvailable())('maintainer gate (T-gate)', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null;
  });

  it('T-gate-a: hub cache says Maintainer, GitLab members/all says Developer → 403 GITLAB_MAINTAINER_REQUIRED, zero POST /projects', async () => {
    h = await scaffoldHarness();
    // The picker (hub cache) would have listed group 200 for U had it been stale; GitLab says U is 30 there.
    h.insertGitLabProject('g1', { namespaceKind: 'group', groupId: 200 });
    await h.scaffold.start(h.actorU, 'g1', { namespace: { groupId: 200 }, slug: 'g1', templateFiles: [] });
    await h.scaffold.settle('g1');
    const row = getProjectGitLabScaffold(h.db, 'g1')!;
    expect(row.state).toBe('failed');
    expect(row.step).toBe('verify_access');
    expect(row.lastErrorCode).toBe('GITLAB_MAINTAINER_REQUIRED');
    const rest = h.gitlab.requestLog.filter((r) => r.path.startsWith('/api/v4/'));
    // A Developer: the group's own creation level (default Maintainer) decides, read live.
    expect(rest.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v4/groups/200/members/all/42', 'GET /api/v4/groups/200']);
    expect(h.gitlab.projectCount()).toBe(0);
    expect(h.gitlab.pushLog).toHaveLength(0);
    // Exactly one `api` lease was spent.
    expect(h.purposes).toEqual(['api']);
    // Absent membership (404) is the same refusal.
    h.insertGitLabProject('g2', { namespaceKind: 'group', groupId: 999 });
    await h.scaffold.start(h.actorU, 'g2', { namespace: { groupId: 999 }, slug: 'g2', templateFiles: [] });
    await h.scaffold.settle('g2');
    expect(getProjectGitLabScaffold(h.db, 'g2')?.lastErrorCode).toBe('GITLAB_MAINTAINER_REQUIRED');
    expect(h.gitlab.projectCount()).toBe(0);
  });

  it('T-gate-c: a Developer creates in a team whose project creation level is developer; nobody does under noone', async () => {
    h = await scaffoldHarness();
    h.gitlab.setGroupProjectCreationLevel(200, 'developer');
    h.insertGitLabProject('g4', { namespaceKind: 'group', groupId: 200 });
    await h.scaffold.start(h.actorU, 'g4', { namespace: { groupId: 200 }, slug: 'g4', templateFiles: [] });
    await h.scaffold.settle('g4');
    expect(getProjectGitLabScaffold(h.db, 'g4')?.state, h.logs.join(' | ')).toBe('ready');
    expect(h.gitlab.projectCount()).toBe(1);
    // Under `noone` even a Maintainer is refused live, before any POST /projects.
    h.gitlab.setGroupProjectCreationLevel(100, 'noone');
    h.insertGitLabProject('g5', { namespaceKind: 'group', groupId: 100 });
    await h.scaffold.start(h.actorU, 'g5', { namespace: { groupId: 100 }, slug: 'g5', templateFiles: [] });
    await h.scaffold.settle('g5');
    expect(getProjectGitLabScaffold(h.db, 'g5')).toMatchObject({ state: 'failed', step: 'verify_access', lastErrorCode: 'GITLAB_MAINTAINER_REQUIRED' });
    expect(h.gitlab.projectCount()).toBe(1);
  });

  it('T-gate-b: Maintainer at verify_access, demoted before protect → failed{protect, GITLAB_MAINTAINER_REQUIRED}; no own line; repo kept', async () => {
    h = await scaffoldHarness();
    h.insertGitLabProject('g3', { namespaceKind: 'group', groupId: 100 });
    h.beforeStep.current = (step) => { if (step === 'protect') h!.gitlab.setGroupMember(100, 42, 30); };
    await h.scaffold.start(h.actorU, 'g3', { namespace: { groupId: 100 }, slug: 'g3', templateFiles: [] });
    await h.scaffold.settle('g3');
    const row = getProjectGitLabScaffold(h.db, 'g3')!;
    expect(row.state, h.logs.join(' | ')).toBe('failed');
    expect(row.step).toBe('protect');
    expect(row.lastErrorCode).toBe('GITLAB_MAINTAINER_REQUIRED');
    expect(h.gitlab.pushLog.some((p) => p.refspecs.some((r) => r.startsWith('refs/heads/od/')))).toBe(false);
    expect(h.gitlab.projectCount()).toBe(1);
    expect(h.gitlab.requestLog.some((r) => r.method === 'DELETE' && /\/projects\/\d+$/u.test(r.path))).toBe(false);
    // GitLab's own message rides along, verbatim.
    const meta = h.project('g3').metadata.gitlab;
    expect(meta.scaffold).toMatchObject({ state: 'failed', step: 'protect', code: 'GITLAB_MAINTAINER_REQUIRED' });
    expect(meta.webUrl).toContain('/platform-design/g3');
    // Promoted again → retry finishes.
    h.gitlab.setGroupMember(100, 42, 40);
    h.beforeStep.current = null;
    await h.scaffold.retry(h.actorU, 'g3');
    await h.scaffold.settle('g3');
    expect(getProjectGitLabScaffold(h.db, 'g3')?.state, h.logs.join(' | ')).toBe('ready');
  });
});
