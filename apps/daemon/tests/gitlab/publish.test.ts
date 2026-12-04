// F14d T4-a…f — publish: approvals counted by the daemon (author excluded),
// exactly one `PUT /merge` per request with `sha`, requester's bearer, no
// squash, MR + source branch kept; races and blocks map to typed codes;
// conflicted preflight → PUBLISH_HAS_CLASHES with nothing sent; clean-behind →
// a two-parent combine commit on the own line (no porcelain merge).

import { execFileSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { RunActor } from '../../src/auth/principal.js';
import { getProjectGitLabScaffold, getProjectGitLabSync } from '../../src/db.js';
import { __resetGitLabCloneResolverForTests, FLOW_INTERNAL_ACCESS, installGitLabCloneResolver, writeProjectFile } from '../../src/projects.js';
import type { GitLabProjectRecord } from '../../src/services/gitlab/clone.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { createOwnLineService, type OwnLineService } from '../../src/services/gitlab/own-line.js';
import { createPublishService, type MergePolicy, type PublishService } from '../../src/services/gitlab/publish.js';
import { createProjectHistoryService, type ProjectHistoryService } from '../../src/services/project-history/index.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

interface Pub { h: ScaffoldHarness; history: ProjectHistoryService; ownLine: OwnLineService; publish: PublishService; policy: { current: MergePolicy }; project: () => GitLabProjectRecord; merges: () => Array<{ iid: number; token4: string; sha: string }> }

describe.skipIf(!gitAvailable())('publish (T4)', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null;
  });

  async function setup(policy: MergePolicy, id = 'p1'): Promise<Pub> {
    h = await scaffoldHarness();
    h.insertGitLabProject(id, { namespaceKind: 'group', groupId: 100, workspaceId: 'ws-100' });
    await h.scaffold.start(h.actorU, id, { namespace: { groupId: 100 }, slug: id, templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }] });
    await h.scaffold.settle(id);
    expect(getProjectGitLabScaffold(h.db, id)?.state, h.logs.join(' | ')).toBe('ready');
    const dataDir = h.dataDir;
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => h!.events.push(p as never), log: (m) => h!.logs.push(m) });
    const hh = h;
    const history = await createProjectHistoryService({
      projectsDir: path.join(h.dataDir, 'projects'), dataDir: h.dataDir, multiUser: true, hasActiveRun: () => false, coalesceMs: 0, log: () => {},
      gitlab: {
        isScaffoldReady: (project) => (project.metadata?.gitlab as { scaffold?: { state?: string } })?.scaffold?.state === 'ready',
        ownRepo: (actor, project) => ownLine.ownRepo(actor, hh.project(project.id)),
      },
    });
    const pol = { current: policy };
    const publish = createPublishService({
      db: h.db, git: h.git, api: h.api, remote: h.remote, lease: h.lease, clones: h.clones, ownLine,
    limits: { maxFileBytes: 1024 * 1024 }, hasActiveRun: () => false,
      gitlabUrl: () => hh.gitlab.url,
      mergePolicyFor: async () => pol.current,
      emit: (_id, p) => hh.events.push(p as never),
      log: (m) => hh.logs.push(m),
      sleep: async () => {},
    });
    return { h, history, ownLine, publish, policy: pol, project: () => hh.project(id), merges: () => hh.gitlab.mergeLog };
  }

  async function run(p: Pub, actor: RunActor, file: string, body: string, runId: string): Promise<string> {
    await p.h.clones.ensureUserClone(actor, p.project());
    const root = p.h.clones.cloneRootFor(actor.hubUserId, p.project().id).root;
    await writeFile(path.join(root, file), body);
    const r = await p.history.commitRun({ project: p.project(), runId, paths: [file], actor, prompt: runId });
    expect(r.kind, JSON.stringify(r)).toBe('committed');
    await p.ownLine.push(actor, p.project(), { versionId: (r as { versionId: string }).versionId, trigger: 'run' });
    return (r as { versionId: string }).versionId;
  }

  const ctx = { controlKey: 'odc_test' };

  /** A Flow save as the Flow service records it: only its own files, on the requester's line. */
  async function flowSave(p: Pub, actor: RunActor, layout: number): Promise<void> {
    const image = `od-flow/images/${String(layout).repeat(64).slice(0, 64)}.png`;
    await p.h.clones.ensureUserClone(actor, p.project());
    const projectsDir = path.join(p.h.dataDir, 'projects');
    await writeProjectFile(projectsDir, p.project().id, 'od-flow/flow.json', `{"version":1,"layout":${layout}}`, { actor, [FLOW_INTERNAL_ACCESS]: true }, p.project().metadata);
    await writeProjectFile(projectsDir, p.project().id, image, Buffer.from(`png-${layout}`), { actor, [FLOW_INTERNAL_ACCESS]: true }, p.project().metadata);
    const r = await p.history.commitNow({ project: p.project(), actor, path: 'od-flow/flow.json', extraPaths: [image], kind: 'chore', title: 'update prototype Flow', [FLOW_INTERNAL_ACCESS]: true });
    expect(r.kind, JSON.stringify(r)).toBe('committed');
    await p.ownLine.push(actor, p.project(), { versionId: (r as { versionId: string }).versionId, trigger: 'edit' });
  }

  it('#9: preflight says how many of the versions ahead are canvas snapshots; they are still published', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    await flowSave(p, p.h.actorU, 1);
    await flowSave(p, p.h.actorU, 2);
    const pre = await p.publish.preflight(p.h.actorU, p.project(), ctx);
    expect(pre).toMatchObject({ aheadOfTeam: 3, aheadOfTeamCanvasSnapshots: 2 });
    expect(pre.changes.map((c) => c.path)).toContain('od-flow/flow.json');
  });
  const restCalls = (x: ScaffoldHarness) => x.gitlab.requestLog.filter((r) => r.path.startsWith('/api/v4/')).map((r) => `${r.method} ${r.path.slice('/api/v4/'.length).split('?')[0]}`);

  it('T4-a: requires_approval/1 → MR opened, no merge; U self-approves → still none; V approves → one /merge with U\'s token', async () => {
    const p = await setup({ mergePolicy: 'requires_approval', requiredApprovals: 1 });
    const v1 = await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    const pre = await p.publish.preflight(p.h.actorU, p.project(), ctx);
    expect(pre).toMatchObject({ ownHead: v1, aheadOfTeam: 1, behindTeam: 0, clashes: [], policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: null });
    expect(pre.changes).toEqual([{ path: 'index.html', status: 'M', kind: 'page' }]);
    expect(p.h.purposes.at(-1)).toBe('fetch');
    const leasesBefore = p.h.purposes.length;
    const res = await p.publish.publish(p.h.actorU, p.project(), ctx, { title: 'Hero', expectedOwnHead: v1 });
    expect(res).toMatchObject({ kind: 'in_review', approvals: { required: 1, current: 0 } });
    expect(p.h.purposes.slice(leasesBefore)).toEqual(['publish']); // T-lease-count
    expect(p.merges()).toHaveLength(0);
    const mrs = p.h.gitlab.mergeRequests();
    expect(mrs).toHaveLength(1);
    expect(mrs[0]).toMatchObject({ source_branch: 'od/42-user-u/main', target_branch: 'main', title: 'Hero', state: 'opened' });
    expect(getProjectGitLabSync(p.h.db, 'p1', 'user-u')?.openMrIid).toBe(mrs[0]!.iid);
    expect(p.h.events.some((e) => e.type === 'review-changed' && e.state === 'opened')).toBe(true);
    // U self-approves in GitLab; the daemon excludes the author → still in review, zero /merge.
    await fetch(`${p.h.gitlab.url}/api/v4/projects/${p.project().metadata.gitlab.projectId}/merge_requests/${mrs[0]!.iid}/approve`, { method: 'POST', headers: { authorization: 'Bearer glpat-fake-user-u-0001-SECRET-abcdefgh' } });
    const again = await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 });
    expect(again).toMatchObject({ kind: 'review_updated', approvals: { required: 1, current: 0 } });
    expect(p.merges()).toHaveLength(0);
    // V approves → publish merges with U's bearer, sha precondition = own head.
    await fetch(`${p.h.gitlab.url}/api/v4/projects/${p.project().metadata.gitlab.projectId}/merge_requests/${mrs[0]!.iid}/approve`, { method: 'POST', headers: { authorization: 'Bearer glpat-fake-user-v-0001-SECRET-ijklmnop' } });
    const merged = await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 });
    expect(merged.kind).toBe('merged');
    expect(p.merges()).toHaveLength(1);
    expect(p.merges()[0]).toMatchObject({ iid: mrs[0]!.iid, token4: 'glpa', sha: v1 });
    expect(p.h.gitlab.requestLog.filter((r) => r.path.endsWith('/merge')).every((r) => r.authorization?.includes('user-u'))).toBe(true);
    expect(p.h.gitlab.headOf('platform-design/p1', 'refs/heads/main')).toBe((merged as { mergeCommit: string }).mergeCommit);
    expect(p.h.events.at(-1)).toMatchObject({ type: 'review-changed', state: 'merged' });
    expect(getProjectGitLabSync(p.h.db, 'p1', 'user-u')?.openMrIid).toBeNull();
  });

  it('T4-b: direct_merge → one PUT /merge with sha === own head, squash:false, requester bearer; MR and source branch remain', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const v1 = await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    // T-lease-count: preflight [fetch]; publish [publish]; branch create (push of another line) [push].
    let leases = p.h.purposes.length;
    await p.publish.preflight(p.h.actorU, p.project(), ctx);
    expect(p.h.purposes.slice(leases)).toEqual(['fetch']);
    leases = p.h.purposes.length;
    const res = await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 });
    expect(p.h.purposes.slice(leases)).toEqual(['publish']);
    expect(res.kind).toBe('merged');
    expect(p.merges()).toHaveLength(1);
    expect(p.merges()[0]!.sha).toBe(v1);
    const mergeReq = p.h.gitlab.requestLog.find((r) => r.path.endsWith('/merge'))!;
    expect(mergeReq.body).toMatchObject({ sha: v1, squash: false, should_remove_source_branch: false, merge_when_pipeline_succeeds: false });
    expect(mergeReq.authorization).toBe('Bearer glpat-fake-user-u-0001-SECRET-abcdefgh');
    expect(p.h.gitlab.mergeRequests()[0]!.state).toBe('merged');
    expect(p.h.gitlab.refsOf('platform-design/p1').has('refs/heads/od/42-user-u/main')).toBe(true);
    // The local team pointer advanced and the own line followed it (F14e §4.3: no "team moved"
    // after one's own merge); a second publish has nothing to publish.
    const mergeCommit = (res as { mergeCommit: string }).mergeCommit;
    expect(p.h.gitlab.headOf('platform-design/p1', 'refs/heads/od/42-user-u/main')).toBe(mergeCommit);
    const after = await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: mergeCommit });
    expect(after).toEqual({ kind: 'nothing_to_publish' });
    expect(p.merges()).toHaveLength(1);
    // Branch create (a push of another own line) → exactly one `push` lease.
    leases = p.h.purposes.length;
    await p.ownLine.push(p.h.actorU, p.project(), { versionId: null, trigger: 'manual', ref: 'refs/heads/od/42-user-u/hero' });
    expect(p.h.purposes.slice(leases)).toEqual(['push']);
    expect(p.h.gitlab.refsOf('platform-design/p1').has('refs/heads/od/42-user-u/hero')).toBe(true);
  });

  it('waits for GitLab\'s post-push mergeability check instead of failing the one /merge with 405', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const v1 = await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    p.h.gitlab.checkMergeability(2);
    const res = await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 });
    expect(res.kind).toBe('merged');
    expect(p.merges()).toHaveLength(1);
  });

  it('T4-c: two publishers — A merges; B non-conflicting merges too (combine commit); B conflicting → 405 → GITLAB_MERGE_BLOCKED{blocked}, one /merge from B, no force', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const a = await run(p, p.h.actorU, 'a.html', '<h1>a</h1>', 'run-a');
    const b = await run(p, p.h.actorV, 'b.html', '<h1>b</h1>', 'run-b');
    // Both preflight against the same team head.
    const preA = await p.publish.preflight(p.h.actorU, p.project(), ctx);
    const preB = await p.publish.preflight(p.h.actorV, p.project(), ctx);
    expect(preA.teamHead).toBe(preB.teamHead);
    expect((await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: a })).kind).toBe('merged');
    // B: behind by A's merge, clean → combine commit on B's line, then merge.
    const resB = await p.publish.publish(p.h.actorV, p.project(), ctx, { expectedOwnHead: b });
    expect(resB.kind).toBe('merged');
    // The head GitLab merged is B's combine version (B's line then followed the team version).
    const bHead = p.merges().at(-1)!.sha;
    expect(p.h.gitlab.headOf('platform-design/p1', 'refs/heads/od/43-user-v/main')).toBe((resB as { mergeCommit: string }).mergeCommit);
    const bare = p.h.gitlab.projects()[0]!.bareDir;
    const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', bHead], { cwd: bare, encoding: 'utf8' }).trim().split(' ');
    expect(parents).toHaveLength(3); // combine commit: two parents
    expect(execFileSync('git', ['log', '-1', '--format=%B', bHead], { cwd: bare, encoding: 'utf8' })).toContain('OD-Kind: merge');
    expect(p.merges().filter((m) => m.token4 === 'glpa')).toHaveLength(2); // both tokens start with glpa; count total
    // Conflict: U and V both change index.html; U merges first, V's merge is blocked by GitLab (405).
    const u2 = await run(p, p.h.actorU, 'index.html', '<h1>u2</h1>', 'run-u2');
    const v2 = await run(p, p.h.actorV, 'index.html', '<h1>v2</h1>', 'run-v2');
    expect((await p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: u2 })).kind).toBe('merged');
    const mergesBefore = p.merges().length;
    // V's own preflight now sees the clash (the daemon narrows before GitLab ever would).
    await expect(p.publish.publish(p.h.actorV, p.project(), ctx, { expectedOwnHead: v2 })).rejects.toThrow(expect.objectContaining({ code: 'PUBLISH_HAS_CLASHES', status: 409, details: { clashes: ['index.html'] } }));
    expect(p.merges().length).toBe(mergesBefore);
    // GitLab-side block (the race the preflight cannot see): blockMerge → 405 → GITLAB_MERGE_BLOCKED{blocked}, exactly one /merge.
    const w = await run(p, p.h.actorU, 'w.html', '<h1>w</h1>', 'run-w');
    const preW = await p.publish.preflight(p.h.actorU, p.project(), ctx);
    expect(preW.review).toBeNull();
    // Open the MR ourselves so we can block it, then publish updates + merges.
    const mrRes = await fetch(`${p.h.gitlab.url}/api/v4/projects/${p.project().metadata.gitlab.projectId}/merge_requests`, { method: 'POST', headers: { authorization: 'Bearer glpat-fake-user-u-0001-SECRET-abcdefgh', 'content-type': 'application/json' }, body: JSON.stringify({ source_branch: 'od/42-user-u/main', target_branch: 'main', title: 'w' }) });
    const mr = (await mrRes.json()) as { iid: number };
    p.h.gitlab.blockMerge(mr.iid);
    const before = p.merges().length;
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: w })).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_MERGE_BLOCKED', status: 409, details: expect.objectContaining({ reason: 'blocked' }) }));
    expect(p.merges().length).toBe(before + 1);
    expect(p.h.spawned.some((s) => s.argv.includes('push') && s.argv.some((a) => a.startsWith('+') || a === '--force'))).toBe(false);
    expect(p.h.gitlab.requestLog.filter((r) => r.path.endsWith('/merge')).every((r) => r.authorization === 'Bearer glpat-fake-user-u-0001-SECRET-abcdefgh' || r.authorization === 'Bearer glpat-fake-user-v-0001-SECRET-ijklmnop')).toBe(true);
  }, 60_000); // four runs + four publishes against the fake: ~25 s on a loaded laptop

  it('T4-d: failNext(merge-forbidden) → 403 GITLAB_FORBIDDEN with the fake\'s message verbatim; one /merge total', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const v1 = await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    p.h.gitlab.failNext('merge-forbidden');
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 })).rejects.toThrow(expect.objectContaining({
      code: 'GITLAB_FORBIDDEN', status: 403, details: expect.objectContaining({ gitlabMessage: '403 Forbidden - You are not allowed to merge this merge request' }),
    }));
    expect(p.h.gitlab.requestLog.filter((r) => r.method === 'PUT' && r.path.endsWith('/merge'))).toHaveLength(1);
    // No retry under another identity: every REST call carried U's bearer.
    expect(p.h.gitlab.requestLog.filter((r) => r.path.startsWith('/api/v4/')).every((r) => r.authorization === 'Bearer glpat-fake-user-u-0001-SECRET-abcdefgh')).toBe(true);
  });

  it('T4-e: source advanced between GET and merge → 409 reason moved, one /merge; stale expectedOwnHead → 409 HISTORY_REF_MOVED before any network write', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const v1 = await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    p.h.gitlab.failNext('sha-mismatch');
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 })).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_MERGE_BLOCKED', details: expect.objectContaining({ reason: 'moved' }) }));
    expect(p.h.gitlab.requestLog.filter((r) => r.method === 'PUT' && r.path.endsWith('/merge'))).toHaveLength(1);
    // Stale expectedOwnHead: a run landed after the sheet opened.
    const v2 = await run(p, p.h.actorU, 'index.html', '<h1>v2</h1>', 'run-2');
    const writesBefore = p.h.gitlab.requestLog.filter((r) => r.method !== 'GET' && !r.path.endsWith('/git-upload-pack') && !r.path.includes('info/refs')).length;
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 })).rejects.toThrow(expect.objectContaining({ code: 'HISTORY_REF_MOVED', status: 409 }));
    expect(p.h.gitlab.requestLog.filter((r) => r.method !== 'GET' && !r.path.endsWith('/git-upload-pack') && !r.path.includes('info/refs')).length).toBe(writesBefore);
    expect(p.h.gitlab.mergeRequests().filter((m) => m.state === 'opened')).toHaveLength(1); // the one from the first attempt
    void v2;
  });

  it('T4-g: a 401 at MR create after the push does not replay the closure — one push, one reveal, GITLAB_FORBIDDEN, no second /merge; a live source head ≠ the preflighted head → moved, /merge carries the preflighted head', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const v1 = await run(p, p.h.actorU, 'index.html', '<h1>v1</h1>', 'run-1');
    const revealsBefore = p.h.purposes.length;
    const pushesBefore = p.h.gitlab.pushLog.length;
    p.h.gitlab.failNext('mr-create-auth');
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 })).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_FORBIDDEN' }));
    expect(p.h.purposes.slice(revealsBefore)).toEqual(['publish']); // no re-lease → no replay
    expect(p.h.gitlab.pushLog.length - pushesBefore).toBeLessThanOrEqual(1); // v1 was already on the line
    expect(p.h.gitlab.requestLog.filter((r) => r.method === 'POST' && r.path.endsWith('/merge_requests'))).toHaveLength(1);
    expect(p.merges()).toHaveLength(0);
    // Now let the line advance on GitLab between the daemon's push and its GET /merge_requests/:iid (a run-finish push racing publish).
    const own = 'refs/heads/od/42-user-u/main';
    const realMergeRequest = p.h.api.mergeRequest.bind(p.h.api);
    let seeded: string | null = null;
    (p.h.api as { mergeRequest: typeof realMergeRequest }).mergeRequest = async (...args) => {
      if (!seeded) seeded = await p.h.gitlab.seedCommit('platform-design/p1', own, { 'late.html': 'late' });
      return realMergeRequest(...args);
    };
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: v1 })).rejects.toThrow(expect.objectContaining({ code: 'GITLAB_MERGE_BLOCKED', details: expect.objectContaining({ reason: 'moved' }) }));
    expect(seeded).not.toBeNull();
    expect(p.merges()).toHaveLength(0); // never merged a head the daemon did not preflight
    expect(p.h.gitlab.headOf('platform-design/p1', 'refs/heads/main')).not.toBe(seeded);
  });

  it('T4-f: conflicted preflight → PUBLISH_HAS_CLASHES and no push/MR after the fetch; clean-behind → two-parent combine on the own line, local main untouched, no merge/checkout spawned', async () => {
    const p = await setup({ mergePolicy: 'direct_merge', requiredApprovals: 0 });
    const boot = p.h.gitlab.headOf('platform-design/p1', 'refs/heads/main');
    // Teammate lands index.html on main directly (fake seed) while U also changed it; V's line already exists (from the bootstrap).
    const u1 = await run(p, p.h.actorU, 'index.html', '<h1>u</h1>', 'run-u');
    const vb = await run(p, p.h.actorV, 'v.html', '<h1>v</h1>', 'run-v');
    await p.h.gitlab.seedCommit('platform-design/p1', 'main', { 'index.html': '<h1>team</h1>' });
    const pre = await p.publish.preflight(p.h.actorU, p.project(), ctx);
    expect(pre.behindTeam).toBe(1);
    expect(pre.clashes).toEqual(['index.html']);
    const pushesBefore = p.h.gitlab.pushLog.length;
    const mrsBefore = p.h.gitlab.mergeRequests().length;
    await expect(p.publish.publish(p.h.actorU, p.project(), ctx, { expectedOwnHead: u1 })).rejects.toThrow(expect.objectContaining({ code: 'PUBLISH_HAS_CLASHES', details: { clashes: ['index.html'] } }));
    expect(p.h.gitlab.pushLog.length).toBe(pushesBefore);
    expect(p.h.gitlab.mergeRequests().length).toBe(mrsBefore);
    // Clean-behind for V: V changed another file; team moved (index.html) → combine commit.
    const preV = await p.publish.preflight(p.h.actorV, p.project(), ctx);
    expect(preV.behindTeam).toBeGreaterThan(0);
    expect(preV.clashes).toEqual([]);
    const spawnedBefore = p.h.spawned.length;
    const res = await p.publish.publish(p.h.actorV, p.project(), ctx, { expectedOwnHead: vb });
    expect(res.kind).toBe('merged');
    const vRoot = p.h.clones.cloneRootFor('user-v', 'p1');
    const local = (r: string) => execFileSync('git', ['rev-parse', '--verify', r], { cwd: vRoot.root, env: { ...process.env, GIT_DIR: vRoot.gitDir }, encoding: 'utf8' }).trim();
    // The combine version is the head GitLab merged; afterwards V's line followed the team version.
    const own = p.merges().at(-1)!.sha;
    expect(local('refs/heads/od/43-user-v/main')).toBe((res as { mergeCommit: string }).mergeCommit);
    const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', own], { cwd: vRoot.root, env: { ...process.env, GIT_DIR: vRoot.gitDir }, encoding: 'utf8' }).trim().split(' ');
    expect(parents.slice(1).sort()).toEqual([vb, preV.teamHead].sort());
    const msg = execFileSync('git', ['log', '-1', '--format=%B', own], { cwd: vRoot.root, env: { ...process.env, GIT_DIR: vRoot.gitDir }, encoding: 'utf8' });
    expect(msg).toContain('OD-Kind: merge');
    expect(msg).toContain(`OD-Merge-Base: ${preV.mergeBase}`);
    expect(msg).toContain('OD-Work: main');
    // Local `main` in V's clone was only fast-forwarded to origin, never written by the combine.
    expect(local('refs/heads/main')).toBe(local('refs/remotes/origin/main'));
    const verbs = p.h.spawned.slice(spawnedBefore).map((s) => s.argv.find((a, i) => i > 0 && !a.startsWith('-') && s.argv[i - 1] !== '-c'));
    expect(verbs).not.toContain('merge');
    expect(verbs).not.toContain('checkout');
    expect(verbs).toContain('merge-tree');
    void boot;
  });
});
