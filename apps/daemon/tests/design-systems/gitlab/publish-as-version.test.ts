// F14h one approval — the Publish sheet's "publish as version": the review
// that carries the unpublished edits also carries the version commit
// (manifest.json.version + CHANGELOG), so ONE review publishes the content and
// the version; the merge (in the review shell) tags `v<version>` inside its
// lease. Proposing a version the team version already carries (approved in
// GitLab) only tags — no second, content-free review.

import { afterEach, describe, expect, it } from 'vitest';

import { getDesignSystemGitLab, getDesignSystemVersionProposal } from '../../../src/db.js';
import { createReviewService } from '../../../src/services/gitlab/review.js';
import { readHead } from '../../../src/services/project-history/repo.js';
import { TV, gitAvailable } from '../../gitlab/helpers.js';
import { DS_ID, dsHarness, type DsHarness } from './helpers.js';

const ctx = { controlKey: 'odc_test' };
const tagPushes = (d: DsHarness) => d.h.spawned.filter((c) => c.argv.includes('push')).map((c) => c.argv.slice(c.argv.indexOf('push'))).filter((a) => a.some((x) => x.startsWith('refs/tags/')));
const dsMrs = (d: DsHarness) => d.h.gitlab.mergeRequests().filter((m) => m.project === d.ds().metadata.gitlab.pathWithNamespace);

function reviewFor(d: DsHarness) {
  return createReviewService({
    db: d.h.db, git: d.h.git, api: d.h.api, remote: d.h.remote, lease: d.h.lease, clones: d.h.clones, publish: d.publish,
    mergePolicyFor: async () => d.policy.current,
    emit: (_id, p) => d.h.events.push(p as never),
    log: (m) => d.h.logs.push(m),
    onMerged: async ({ actor, project: p, iid, token }) => {
      if ((p.metadata.gitlab as { kind?: string }).kind !== 'design-system') return;
      await d.versions.onMerged(actor, d.ds(), iid, token);
    },
  });
}

describe.skipIf(!gitAvailable())('F14h publish as version — one approval', { timeout: 180_000 }, () => {
  let d: DsHarness | null = null;
  afterEach(async () => { if (d) await d.close(); d = null; });

  it('content edits + the version option → ONE review carrying both; approving and merging it tags v1.1.0 (no second review)', async () => {
    d = await dsHarness({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
    const h = d;
    await h.edit(h.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const pre = await h.publish.preflight(h.h.actorU, h.ds(), ctx);
    const out = await h.versions.publishWithVersion(h.h.actorU, h.ds(), ctx, { version: '1.1.0', notes: 'Warmer', title: 'Warmer primary', expectedOwnHead: pre.ownHead });
    expect(out, JSON.stringify(out)).toMatchObject({ kind: 'in_review', version: '1.1.0' });
    const iid = (out as { iid: number }).iid;
    expect(dsMrs(h)).toHaveLength(1);
    expect(dsMrs(h)[0]!.title).toBe('Warmer primary');
    // The reviewed line carries the edit AND the version commit.
    const ns = h.ds().metadata.gitlab.pathWithNamespace;
    const line = h.h.gitlab.logFirstParent(ns, `refs/heads/${dsMrs(h)[0]!.source_branch}`);
    expect(line[0]).toContain('OD-DS-Version: 1.1.0');
    expect(line.some((m) => m.includes('edit tokens'))).toBe(true);
    expect(getDesignSystemVersionProposal(h.h.db, DS_ID, '1.1.0')).toMatchObject({ state: 'open', mrIid: iid });
    // V approves and merges in the review shell → the tag, inside the merge lease.
    const review = reviewFor(h);
    await review.approve(h.h.actorV, h.ds(), ctx, iid);
    const dto = await review.get(h.h.actorV, h.ds(), ctx, iid);
    const merged = await review.merge(h.h.actorV, h.ds(), ctx, iid, dto.lineHead);
    expect(merged.state).toBe('merged');
    expect(h.h.gitlab.tagsOf(ns).get('v1.1.0')).toBe(h.h.gitlab.headOf(ns, 'refs/heads/main'));
    expect(getDesignSystemGitLab(h.h.db, DS_ID)?.latestVersion).toBe('1.1.0');
    expect(getDesignSystemVersionProposal(h.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
    expect(dsMrs(h)).toHaveLength(1);
  });

  it('direct merge: one publish → merged + tagged; the result names the version', async () => {
    d = await dsHarness();
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const pre = await d.publish.preflight(d.h.actorU, d.ds(), ctx);
    const out = await d.versions.publishWithVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0', expectedOwnHead: pre.ownHead });
    expect(out, JSON.stringify(out)).toMatchObject({ kind: 'merged', version: '1.1.0' });
    expect(tagPushes(d)).toHaveLength(1);
    expect(dsMrs(d)).toHaveLength(1);
    expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBe('1.1.0');
  });

  it('a line that moved since the sheet previewed it → HISTORY_REF_MOVED, nothing written', async () => {
    d = await dsHarness();
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const { repo } = await d.ownLine.ensure(d.h.actorU, d.ds());
    const head = await readHead(d.h.git, repo);
    await expect(d.versions.publishWithVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0', expectedOwnHead: 'a'.repeat(40) })).rejects.toMatchObject({ code: 'HISTORY_REF_MOVED' });
    expect(await readHead(d.h.git, repo)).toBe(head);
    expect(dsMrs(d)).toHaveLength(0);
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')).toBeNull();
  });

  it('Propose version on a team version that already carries it (merged in GitLab) only tags — no new review, one tag push', async () => {
    d = await dsHarness({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
    const h = d;
    await h.edit(h.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const pre = await h.publish.preflight(h.h.actorU, h.ds(), ctx);
    const sent = await h.versions.publishWithVersion(h.h.actorU, h.ds(), ctx, { version: '1.1.0', expectedOwnHead: pre.ownHead });
    const iid = (sent as { iid: number }).iid;
    // Approved and merged directly in GitLab (no daemon request saw the merge).
    const pid = h.ds().metadata.gitlab.projectId;
    await fetch(`${h.h.gitlab.url}/api/v4/projects/${pid}/merge_requests/${iid}/approve`, { method: 'POST', headers: { authorization: `Bearer ${TV}` } });
    const ns0 = h.ds().metadata.gitlab.pathWithNamespace;
    const sha = h.h.gitlab.headOf(ns0, `refs/heads/${dsMrs(h)[0]!.source_branch}`);
    const m = await fetch(`${h.h.gitlab.url}/api/v4/projects/${pid}/merge_requests/${iid}/merge`, { method: 'PUT', headers: { authorization: `Bearer ${TV}`, 'content-type': 'application/json' }, body: JSON.stringify({ sha }) });
    expect(m.status).toBe(200);
    // The requester's clone learns about it on its next fetch.
    await h.h.clones.fetchUserClone(h.h.actorU, h.ds(), { force: true });
    const mrsBefore = dsMrs(h).length;
    const before = tagPushes(h).length;
    const out = await h.versions.proposeVersion(h.h.actorU, h.ds(), ctx, { version: '1.1.0', alsoWorkspaceId: 'ws-me' });
    expect(out, JSON.stringify(out)).toMatchObject({ kind: 'published', version: '1.1.0', dependents: 3 });
    // The requester's workspace reaches the count, as it does for /dependents before publishing.
    expect(h.dependentsCalls.at(-1)).toEqual({ designSystemId: h.ds().designSystemId, alsoWorkspaceId: 'ws-me' });
    expect(dsMrs(h)).toHaveLength(mrsBefore);
    expect(tagPushes(h).length).toBe(before + 1);
    const ns = h.ds().metadata.gitlab.pathWithNamespace;
    expect(h.h.gitlab.tagsOf(ns).get('v1.1.0')).toBe(h.h.gitlab.headOf(ns, 'refs/heads/main'));
    expect(getDesignSystemVersionProposal(h.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
  });

  it('Propose version for a proposal already marked approved (merged, tag missing) tags instead of refusing', async () => {
    d = await dsHarness();
    const ns = d.ds().metadata.gitlab.pathWithNamespace;
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    d.h.gitlab.rejectTagPush(ns, 'v1.1.0');
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' })).rejects.toMatchObject({ code: 'GITLAB_PUSH_REJECTED' });
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')?.state).toBe('merged');
    const mrsBefore = dsMrs(d).length;
    const out = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' });
    expect(out, JSON.stringify(out)).toMatchObject({ kind: 'published', version: '1.1.0' });
    expect(dsMrs(d)).toHaveLength(mrsBefore);
    expect(d.h.gitlab.tagsOf(ns).get('v1.1.0')).toBe(d.h.gitlab.headOf(ns, 'refs/heads/main'));
  });
});
