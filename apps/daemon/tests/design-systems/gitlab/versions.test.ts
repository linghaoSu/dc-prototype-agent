// F14h T-tag-a / T-tag-b / T-tag-c / T-lease — a version is a tag that exists
// only after a merge (H1), never moves (H2), and its digest is the tag tree's
// package digest (H3); the tag push rides inside the publish lease (J6).

import { afterEach, describe, expect, it } from 'vitest';

import { getDesignSystemGitLab, getDesignSystemVersionProposal, upsertDesignSystemVersionProposal } from '../../../src/db.js';
import { createDesignSystemVersion } from '../../../src/services/design-runtime/design-system-version.js';
import { packageFromTree } from '../../../src/services/design-systems/gitlab/package-from-tree.js';
import { createReviewService } from '../../../src/services/gitlab/review.js';
import { readHead, repoRunOpts } from '../../../src/services/project-history/repo.js';
import { TV, gitAvailable } from '../../gitlab/helpers.js';
import { DS_ID, dsHarness, type DsHarness } from './helpers.js';

const pushArgvs = (d: DsHarness) => d.h.spawned.filter((c) => c.argv.includes('push')).map((c) => c.argv.slice(c.argv.indexOf('push')));
const tagPushes = (d: DsHarness) => pushArgvs(d).filter((a) => a.some((x) => x.startsWith('refs/tags/')));

describe.skipIf(!gitAvailable())('F14h versions (T-tag-a/b/c, T-lease)', { timeout: 120_000 }, () => {
  let d: DsHarness | null = null;
  afterEach(async () => { if (d) await d.close(); d = null; });
  const ctx = { controlKey: 'odc_test' };

  it('scaffold with kind:design-system records protected_tags v* (create 30) and no CI file', async () => {
    d = await dsHarness();
    expect(d.h.gitlab.protectedTagsOf(d.ds().metadata.gitlab.pathWithNamespace)).toEqual([{ name: 'v*', create_access_level: 30 }]);
    const main = d.h.gitlab.headOf(d.ds().metadata.gitlab.pathWithNamespace, 'refs/heads/main');
    expect(main).toMatch(/^[0-9a-f]{40}$/u);
    expect(d.h.gitlab.logFirstParent(d.ds().metadata.gitlab.pathWithNamespace, 'refs/heads/main')[0]).toContain('OD-Kind: bootstrap');
  });

  it('T-tag-a: an open proposal never tags — DS_VERSION_HEAD_MISMATCH, zero push argv, row unchanged', async () => {
    d = await dsHarness({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0', notes: 'Warmer' });
    expect(r.kind).toBe('in_review');
    const row = getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0');
    expect(row?.state).toBe('open');
    const before = tagPushes(d).length;
    await expect(d.versions.finishPublishing(d.h.actorU, d.ds(), '1.1.0')).rejects.toMatchObject({ code: 'DS_VERSION_HEAD_MISMATCH' });
    expect(tagPushes(d).length).toBe(before);
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')?.state).toBe('open');
    expect(d.h.gitlab.tagsOf(d.ds().metadata.gitlab.pathWithNamespace).size).toBe(0);
    expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBeNull();
  });

  it('E-h2 seam: proposing the same version again while its review is open re-runs publish — review_updated before approval, published (merge + tag under the requester) after V approves', async () => {
    d = await dsHarness({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const first = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' });
    expect(first.kind).toBe('in_review');
    const iid = (first as { iid: number }).iid;
    const again = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' });
    expect(again).toMatchObject({ kind: 'review_updated', version: '1.1.0', iid });
    const h = d;
    expect(h.h.gitlab.mergeRequests().filter((m) => m.project === h.ds().metadata.gitlab.pathWithNamespace)).toHaveLength(1);
    await fetch(`${h.h.gitlab.url}/api/v4/projects/${h.ds().metadata.gitlab.projectId}/merge_requests/${iid}/approve`, { method: 'POST', headers: { authorization: `Bearer ${TV}` } });
    const before = tagPushes(h).length;
    const third = await h.versions.proposeVersion(h.h.actorU, h.ds(), ctx, { version: '1.1.0' });
    expect(third, JSON.stringify(third)).toMatchObject({ kind: 'published', version: '1.1.0', iid });
    expect(tagPushes(h).length).toBe(before + 1);
    expect(getDesignSystemVersionProposal(h.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
    // A published version cannot be proposed again.
    await expect(h.versions.proposeVersion(h.h.actorU, h.ds(), ctx, { version: '1.1.0' })).rejects.toMatchObject({ code: 'DS_VERSION_NOT_INCREASING' });
  });

  it('E-h2 review path: the F14f review merge (a Developer other than the proposer) tags inside the merge lease with the MERGER\'s token; proposal tagged, one tag push, no `tag` lease', async () => {
    d = await dsHarness({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
    const h = d;
    // The review service as `server.ts` wires it: the same `onMerged` hook publish.ts receives.
    const review = createReviewService({
      db: h.h.db, git: h.h.git, api: h.h.api, remote: h.h.remote, lease: h.h.lease, clones: h.h.clones, publish: h.publish,
      mergePolicyFor: async () => h.policy.current,
      emit: (_id, p) => h.h.events.push(p as never),
      log: (m) => h.h.logs.push(m),
      onMerged: async ({ actor, project: p, iid, token }) => {
        if ((p.metadata.gitlab as { kind?: string }).kind !== 'design-system') return;
        await h.versions.onMerged(actor, h.ds(), iid, token);
      },
    });
    await h.edit(h.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const proposed = await h.versions.proposeVersion(h.h.actorU, h.ds(), ctx, { version: '1.1.0' });
    expect(proposed.kind).toBe('in_review');
    const iid = (proposed as { iid: number }).iid;
    expect(getDesignSystemVersionProposal(h.h.db, DS_ID, '1.1.0')?.state).toBe('open');
    // V (Developer, not the author) approves and merges through the review shell.
    await review.approve(h.h.actorV, h.ds(), ctx, iid);
    const dto = await review.get(h.h.actorV, h.ds(), ctx, iid);
    expect(dto.canMerge, JSON.stringify(dto)).toBe(true);
    const before = tagPushes(h).length;
    const leasesBefore = h.h.purposes.length;
    const merged = await review.merge(h.h.actorV, h.ds(), ctx, iid, dto.lineHead);
    expect(merged.state).toBe('merged');
    // H1: the tag exists now, exactly once, pushed with V's token (the merger), inside the `merge` lease.
    expect(tagPushes(h).length).toBe(before + 1);
    const tagPush = h.h.gitlab.pushedRefspecs.filter((p) => p.ref === 'refs/tags/v1.1.0');
    expect(tagPush).toHaveLength(1);
    expect(tagPush[0]!.tokenTail).toBe(TV.slice(-4));
    expect(tagPush[0]!.result).toBe('ok');
    const purposes = h.h.purposes.slice(leasesBefore);
    expect(purposes).toContain('merge');
    expect(purposes).not.toContain('tag');
    expect(getDesignSystemVersionProposal(h.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
    expect(getDesignSystemGitLab(h.h.db, DS_ID)?.latestVersion).toBe('1.1.0');
    expect(getDesignSystemGitLab(h.h.db, DS_ID)?.latestCommit).toBe(h.h.gitlab.headOf(h.ds().metadata.gitlab.pathWithNamespace, 'refs/heads/main'));
  });

  it('T-tag-b + T-lease: direct-merge publish → exactly one tag push after /merge, one lease; latest.commit === main head; digest === packageFromTree digest', async () => {
    d = await dsHarness();
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const leasesBefore = d.h.purposes.length;
    const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0', notes: 'Warmer neutrals' });
    expect(r.kind, JSON.stringify(r)).toBe('published');
    // One `push` lease for the own line (ownLine.push) + one `publish` lease that carried fetch/push/MR/merge/tag.
    const purposes = d.h.purposes.slice(leasesBefore);
    expect(purposes.filter((p) => p === 'publish').length).toBe(1);
    expect(purposes).not.toContain('tag');
    const ns = d.ds().metadata.gitlab.pathWithNamespace;
    const tags = tagPushes(d);
    expect(tags.length).toBe(1);
    expect(tags[0]!.at(-1)).toBe('refs/tags/v1.1.0:refs/tags/v1.1.0');
    // The tag push came after the merge call.
    const mergeIdx = d.h.gitlab.requestLog.findIndex((e) => e.method === 'PUT' && /\/merge$/u.test(e.path));
    const tagIdx = d.h.gitlab.pushedRefspecs.findIndex((p) => p.ref === 'refs/tags/v1.1.0');
    expect(mergeIdx).toBeGreaterThanOrEqual(0);
    expect(tagIdx).toBeGreaterThanOrEqual(0);
    expect(d.h.gitlab.pushedRefspecs[tagIdx]!.result).toBe('ok');
    const main = d.h.gitlab.headOf(ns, 'refs/heads/main');
    expect(d.h.gitlab.tagsOf(ns).get('v1.1.0')).toBe(main);
    const row = getDesignSystemGitLab(d.h.db, DS_ID)!;
    expect(row.latestVersion).toBe('1.1.0');
    expect(row.latestTag).toBe('v1.1.0');
    expect(row.latestCommit).toBe(main);
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
    // H3: digest recomputed from the tree equals what the row recorded.
    const { repo } = await d.ownLine.ensure(d.h.actorU, d.ds());
    const head = await readHead(d.h.git, { ...repo, ref: 'refs/remotes/origin/main' });
    expect(head).toBe(main);
    const tree = await packageFromTree(d.h.git, repo, main, { designSystemId: DS_ID, name: 'Acme DS' });
    expect(tree.version).toBe('1.1.0');
    expect(createDesignSystemVersion(tree.pkg).digest).toBe(row.latestDigest);
    expect(r.kind === 'published' && r.digest).toBe(row.latestDigest);
    // The tag object is annotated with the release notes body.
    const body = (await d.h.git.run('cat-file', ['-p', 'refs/tags/v1.1.0'], repoRunOpts(repo))).stdout.toString('utf8');
    expect(body).toContain('Version 1.1.0');
    expect(body).toContain('Warmer neutrals');
    // Hub + SSE were told once.
    expect(d.hubNotifications).toHaveLength(1);
    expect(d.hubNotifications[0]!.latest.version).toBe('1.1.0');
    expect(d.dsEvents.filter((e) => e.type === 'design-system-changed')).toHaveLength(1);
    // The mirror holds the tag.
    const mirror = d.versions.mirrorDir(DS_ID);
    const peeled = await d.h.git.run('rev-parse', ['--verify', 'refs/tags/v1.1.0^{commit}'], { cwd: mirror, gitDir: mirror });
    expect(peeled.stdout.toString('utf8').trim()).toBe(main);
    // materializeVersion (H3 path) agrees.
    const v = await d.versions.materializeVersion(null, d.ds(), 'v1.1.0', main);
    expect(v.digest).toBe(row.latestDigest);
    await expect(d.versions.materializeVersion(null, d.ds(), 'v1.1.0', 'a'.repeat(40))).rejects.toMatchObject({ code: 'DS_VERSION_TAG_EXISTS' });
  });

  it('T-tag-c: remote tag at another target → DS_VERSION_TAG_EXISTS and no push; at the same target → adopted, no push', async () => {
    d = await dsHarness();
    const ns = d.ds().metadata.gitlab.pathWithNamespace;
    // Someone created v1.1.0 pointing at the bootstrap commit, from outside the daemon.
    const bootstrap = d.h.gitlab.headOf(ns, 'refs/heads/main');
    await d.h.gitlab.seedCommit(ns, 'refs/tags/v1.1.0', { 'stray.txt': 'x' }, 'stray tag');
    const stray = d.h.gitlab.headOf(ns, 'refs/tags/v1.1.0');
    expect(stray).not.toBe(bootstrap);
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    const before = tagPushes(d).length;
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' })).rejects.toMatchObject({ code: 'DS_VERSION_TAG_EXISTS' });
    expect(tagPushes(d).length).toBe(before);
    // The merge already happened (the tag is what was refused): the proposal stays `merged`, `latest` untouched.
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')?.state).toBe('merged');
    expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestVersion).toBeNull();
    // Same-target adopt: point the remote tag at the actual merged head, then finish publishing → no push, row tagged.
    const main = d.h.gitlab.headOf(ns, 'refs/heads/main');
    // Move the stray tag: the fake exposes no API for that, so rewrite the bare ref directly (a maintainer fixing it in GitLab).
    const { execFileSync } = await import('node:child_process');
    const bare = d.h.gitlab.projects().find((p) => p.pathWithNamespace === ns)!.bareDir;
    execFileSync('git', ['update-ref', 'refs/tags/v1.1.0', main], { cwd: bare });
    const pushesBefore = tagPushes(d).length;
    const out = await d.versions.finishPublishing(d.h.actorU, d.ds(), '1.1.0');
    expect(out.adopted).toBe(true);
    expect(out.commit).toBe(main);
    expect(tagPushes(d).length).toBe(pushesBefore);
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
    expect(getDesignSystemGitLab(d.h.db, DS_ID)?.latestCommit).toBe(main);
  });

  it('a push GitLab rejects keeps the proposal merged (Finish publishing reappears) and tags on the next attempt', async () => {
    d = await dsHarness();
    const ns = d.ds().metadata.gitlab.pathWithNamespace;
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    d.h.gitlab.rejectTagPush(ns, 'v1.1.0');
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' })).rejects.toMatchObject({ code: 'GITLAB_PUSH_REJECTED' });
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')).toMatchObject({ state: 'merged', errorCode: 'GITLAB_PUSH_REJECTED' });
    expect(d.h.gitlab.tagsOf(ns).has('v1.1.0')).toBe(false);
    const leases = d.h.purposes.length;
    const out = await d.versions.finishPublishing(d.h.actorU, d.ds(), '1.1.0');
    expect(d.h.purposes.slice(leases)).toEqual(['tag']);
    expect(out.adopted).toBe(false);
    expect(d.h.gitlab.tagsOf(ns).get('v1.1.0')).toBe(d.h.gitlab.headOf(ns, 'refs/heads/main'));
    expect(getDesignSystemVersionProposal(d.h.db, DS_ID, '1.1.0')?.state).toBe('tagged');
  });

  it('a manifest that has never carried a version proposes its first one (the proposal writes it)', async () => {
    d = await dsHarness();
    // An imported design system whose manifest.json has no "version" field.
    await d.edit(d.h.actorU, { 'manifest.json': `${JSON.stringify({ schemaVersion: 'od-design-system-project/v1', id: DS_ID, name: 'Imported', category: 'Imported', files: { design: 'DESIGN.md', tokens: 'tokens.css' } }, null, 2)}\n` });
    const r = await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '2.0.0', notes: 'first' });
    expect(r.kind, JSON.stringify(r)).toBe('published');
    expect(tagPushes(d).at(-1)!.at(-1)).toBe('refs/tags/v2.0.0:refs/tags/v2.0.0');
  });

  it('proposal gates: not increasing, proposal exists, package invalid', async () => {
    d = await dsHarness();
    await d.edit(d.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    await d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.0.5' })).rejects.toMatchObject({ code: 'DS_VERSION_NOT_INCREASING' });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.1.0' })).rejects.toMatchObject({ code: 'DS_VERSION_NOT_INCREASING' });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: 'v1.2.0' })).rejects.toMatchObject({ code: 'DS_VERSION_INVALID' });
    upsertDesignSystemVersionProposal(d.h.db, { designSystemId: DS_ID, version: '1.2.0', mrIid: 99, proposerHubUserId: 'user-v', state: 'open', updatedAt: 1 });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.2.0' })).rejects.toMatchObject({ code: 'DS_VERSION_PROPOSAL_EXISTS' });
    await d.edit(d.h.actorU, { 'manifest.json': '{ not json' });
    await expect(d.versions.proposeVersion(d.h.actorU, d.ds(), ctx, { version: '1.3.0' })).rejects.toMatchObject({ code: 'DS_PACKAGE_INVALID' });
  });
});
