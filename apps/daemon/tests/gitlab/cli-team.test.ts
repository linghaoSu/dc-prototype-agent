// F14d §9 — `od project create --gitlab-*`, `scaffold-retry`, `sync`,
// `publish`, `branches`, `branch` against a stub daemon: the same routes the
// web uses, `--json` verbatim, human output passes H9, exit codes 0/3/6.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import type { ProjectBranches, PublishPreflight, PublishResult } from '@open-design/contracts';
import { runOdCli } from '../helpers/subprocess.js';

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|refs|remote|clone|fetch|push|origin|merge|MR|repo|rebase|pull)\b/u;

const PRE: PublishPreflight = {
  ownHead: 'a'.repeat(40), teamHead: 'b'.repeat(40), mergeBase: 'b'.repeat(40), aheadOfTeam: 3, behindTeam: 0,
  changes: [{ path: 'pricing.html', status: 'A', kind: 'page' }, { path: 'index.html', status: 'M', kind: 'page' }, { path: 'old-hero.svg', status: 'D', kind: 'asset' }],
  clashes: [], policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: null, pagesUrl: null,
};
const BRANCHES: ProjectBranches = { team: { head: 'b'.repeat(40), updatedAt: Date.now() - 86_400_000 }, mine: [{ slug: 'main', ref: 'refs/heads/od/42-ada/main', head: 'a'.repeat(40), ahead: 12, behind: 0, review: null, isCurrent: true }], teammates: [{ owner: { gitlabId: 12, username: 'mei' }, slug: 'main', head: 'c'.repeat(40) }] };

interface Captured { method: string; url: string; body: string }
interface Mode { publish?: 'merged' | 'in_review' | 'clashes' | 'blocked' | 'forbidden' | 'moved'; preflightClashes?: boolean; scaffold?: 'pending-then-ready' | 'failed'; createStatus?: number; syncState?: 'pushed' | 'pending'; groups?: 'hub-down' | 'server-error' | 'local-mode' | 'garbage' }

async function startStub(mode: Mode = {}): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  let statusPolls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (req.method === 'POST' && url === '/api/workspaces') {
        const body = JSON.parse(raw);
        return send(201, { workspace: { workspaceId: 'g101', workspaceName: body.name, workspaceType: 'team', workspaceMemberId: 'g101:u1', role: 'owner' }, gitlab: { id: 101, fullPath: body.path, webUrl: `https://gitlab.example.test/groups/${body.path}`, visibility: body.visibility } });
      }
      if (url.startsWith('/api/gitlab/groups') && mode.groups === 'hub-down') return send(503, { error: { code: 'HUB_UNAVAILABLE', message: 'hub unavailable' } });
      if (url.startsWith('/api/gitlab/groups') && mode.groups === 'server-error') return send(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } });
      if (url.startsWith('/api/gitlab/groups') && mode.groups === 'local-mode') return send(404, { error: { code: 'NOT_AVAILABLE_IN_LOCAL_MODE', message: 'GitLab teams need a multi-user daemon' } });
      if (url.startsWith('/api/gitlab/groups') && mode.groups === 'garbage') { res.statusCode = 200; return res.end('<html>proxy</html>'); }
      if (url.startsWith('/api/gitlab/groups')) return send(200, { personal: { workspaceId: 'ws-me', fullPath: 'ada', mergePolicy: 'direct_merge' }, items: [
        { id: 100, fullPath: 'platform-design', fullName: 'Platform Design', accessLevel: 30, workspaceId: 'ws-100', mergePolicy: 'direct_merge', requiredApprovals: 0, projectCreationLevel: 'developer' },
        { id: 101, fullPath: 'locked-team', fullName: 'Locked Team', accessLevel: 30, workspaceId: 'ws-101', mergePolicy: 'direct_merge', requiredApprovals: 0, projectCreationLevel: 'maintainer' },
        { id: 102, fullPath: 'archive', fullName: 'Archive', accessLevel: 50, workspaceId: 'ws-102', mergePolicy: 'direct_merge', requiredApprovals: 0, projectCreationLevel: 'noone' },
      ], page: 1, perPage: 100, total: 3 });
      if (req.method === 'POST' && url === '/api/projects') {
        if (mode.createStatus === 409) return send(409, { error: { code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', message: 'GitLab projects need a multi-user daemon' } });
        const body = JSON.parse(raw);
        if (!body.gitlab) return send(200, { project: { id: body.id, name: body.name, metadata: { kind: 'prototype' } }, conversationId: 'c1' });
        return send(202, { project: { id: body.id, name: body.name, metadata: { kind: 'prototype', gitlab: { provider: 'gitlab', projectId: 0, pathWithNamespace: '', webUrl: '', defaultBranch: 'main', namespaceKind: body.gitlab.namespace === 'personal' ? 'personal' : 'group', scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: 1 } } } }, conversationId: 'c1' });
      }
      if (url === '/api/projects/p1/gitlab/status') {
        statusPolls += 1;
        const scaffold = mode.scaffold === 'failed'
          ? { state: 'failed', step: 'verify_access', code: 'GITLAB_MAINTAINER_REQUIRED', attempt: 1, updatedAt: 1 }
          : mode.scaffold === 'pending-then-ready' && statusPolls < 2
            ? { state: 'pending', step: 'bootstrap', code: null, attempt: 1, updatedAt: 1 }
            : { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: 1 };
        return send(200, { projectId: 'p1', gitlab: { provider: 'gitlab', projectId: 7, pathWithNamespace: 'platform-design/site', webUrl: 'x', defaultBranch: 'main', namespaceKind: 'group', scaffold }, clone: { state: 'ready', bytes: 1, lastFetchAt: 1, lastPushAt: 1, pushFailures: 0, lastErrorCode: null }, defaultBranchHead: 'b'.repeat(40), ownBranch: 'refs/heads/od/42-ada/main', scopeSufficient: true, scaffold, sync: { state: mode.syncState ?? 'pushed', lastPushVersionId: 'a'.repeat(40), pushFailures: 0, lastErrorCode: null }, review: null, pagesUrl: null, mergePolicy: PRE.policy });
      }
      if (req.method === 'POST' && url === '/api/projects/p1/gitlab/scaffold/retry') return send(202, { scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 2, updatedAt: 2 } });
      if (req.method === 'POST' && url === '/api/projects/p1/gitlab/fetch') return send(200, { fetched: true, throttled: false, head: 'b'.repeat(40), updatedRefs: ['refs/remotes/origin/main'], materializedFiles: 2, fetchedAt: 1 });
      if (req.method === 'POST' && url === '/api/projects/p1/gitlab/push') return send(200, { pushed: true, versionId: 'a'.repeat(40), at: 1 });
      if (req.method === 'POST' && url === '/api/projects/p1/publish/preflight') return send(200, mode.preflightClashes ? { ...PRE, behindTeam: 2, clashes: ['index.html'] } : PRE);
      if (req.method === 'POST' && url === '/api/projects/p1/publish') {
        const body = JSON.parse(raw);
        if (body.expectedOwnHead !== PRE.ownHead) return send(409, { error: { code: 'HISTORY_REF_MOVED', message: 'moved' } });
        if (mode.publish === 'blocked') return send(409, { error: { code: 'GITLAB_MERGE_BLOCKED', message: 'the team version changed; publish again', details: { reason: 'blocked', gitlabMessage: '405 Method Not Allowed' } } });
        if (mode.publish === 'moved') return send(409, { error: { code: 'GITLAB_MERGE_BLOCKED', message: 'moved', details: { reason: 'moved' } } });
        if (mode.publish === 'forbidden') return send(403, { error: { code: 'GITLAB_FORBIDDEN', message: 'GitLab: 403 Forbidden - You are not allowed to merge', details: { gitlabMessage: '403 Forbidden - You are not allowed to merge this merge request' } } });
        if (mode.publish === 'clashes') return send(409, { error: { code: 'PUBLISH_HAS_CLASHES', message: 'clashes', details: { clashes: ['index.html'] } } });
        const result: PublishResult = mode.publish === 'merged'
          ? { kind: 'merged', iid: 3, mergeCommit: 'c'.repeat(40), webUrl: 'https://gitlab.example.test/platform-design/site/-/merge_requests/3', pagesUrl: null }
          : { kind: 'in_review', iid: 3, webUrl: 'https://gitlab.example.test/platform-design/site/-/merge_requests/3', approvals: { required: 1, current: 0 }, pagesUrl: null };
        return send(200, result);
      }
      if (url === '/api/projects/p1/gitlab/branches' && req.method === 'GET') return send(200, BRANCHES);
      if (url === '/api/projects/p1/gitlab/branches' && req.method === 'POST') return send(201, { slug: JSON.parse(raw).slug, ref: `refs/heads/od/42-ada/${JSON.parse(raw).slug}`, head: 'a'.repeat(40), ahead: 0, behind: 0, review: null, isCurrent: false });
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000 });
  return { stdout, stderr, code };
}

const stripRefs = (s: string) => s.replace(/od\/\d+-[a-z0-9._-]+\/[a-z0-9-]+/gu, '').replace(/https?:\/\/\S+/gu, '');

describe('od project team verbs CLI (stub daemon)', () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('workspace create uses the same API as the UI', async () => {
    stub = await startStub();
    const result = await runCli(['workspace', 'create', '--name', 'AI Platform', '--path', 'ai-platform', '--visibility', 'internal', '--json', '--daemon-url', stub.baseUrl]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).workspace.workspaceId).toBe('g101');
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ name: 'AI Platform', path: 'ai-platform', visibility: 'internal' });
  });

  it('create --gitlab-group <full/path> resolves through /api/gitlab/groups?minAccessLevel=30&refresh=1 (the group\'s creation level decides) and sends gitlab.namespace; --wait prints step copy; unknown team → exit 6', async () => {
    stub = await startStub({ scaffold: 'pending-then-ready' });
    const r = await runCli(['project', 'create', '--name', 'Checkout redesign', '--gitlab-group', 'platform-design', '--daemon-url', stub.baseUrl]);
    expect(r.code, r.stderr).toBe(0);
    const groups = stub.requests.find((q) => q.url.startsWith('/api/gitlab/groups'))!;
    expect(groups.url).toContain('minAccessLevel=30');
    expect(groups.url).toContain('refresh=1');
    const create = stub.requests.find((q) => q.method === 'POST' && q.url === '/api/projects')!;
    expect(JSON.parse(create.body).gitlab).toEqual({ namespace: { groupId: 100 } });
    expect(r.stdout).toContain('Setting up the team space');
    expect(stripRefs(r.stdout)).not.toMatch(GIT_WORDS);
    const json = await runCli(['project', 'create', '--name', 'X', '--gitlab-personal', '--slug', 'x-1', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).project.metadata.gitlab.scaffold.state).toBe('pending');
    expect(JSON.parse(stub.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects').at(-1)!.body).gitlab).toEqual({ namespace: 'personal', slug: 'x-1' });
    const missing = await runCli(['project', 'create', '--name', 'X', '--gitlab-group', 'nope/team', '--daemon-url', stub.baseUrl]);
    expect(missing.code).toBe(6);
    expect(missing.stderr).toContain('not a team you can create projects in');
    // A Developer in a team whose creation level is Maintainer: same rule as the UI, nothing created.
    const creates = stub.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects').length;
    const locked = await runCli(['project', 'create', '--name', 'X', '--gitlab-group', 'locked-team', '--json', '--daemon-url', stub.baseUrl]);
    expect(locked.code).toBe(6);
    expect(JSON.parse(locked.stdout).error).toEqual({ code: 'PROJECT_CREATION_ROLE_REQUIRED', message: 'Locked Team does not let you create projects (Maintainers and above can)', requiredAccessLevel: 40 });
    expect(stub.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects')).toHaveLength(creates);
    await stub.close();
    stub = await startStub({ createStatus: 409 });
    const local = await runCli(['project', 'create', '--name', 'X', '--gitlab-personal', '--daemon-url', stub.baseUrl]);
    expect(local.code).toBe(6);
  });

  it('create --workspace follows the team\'s creation level like Home "Save to" (S3.1): its group when allowed, a readable refusal when not, local for a personal workspace', async () => {
    stub = await startStub();
    const posts = () => stub!.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects');
    const ok = await runCli(['project', 'create', '--name', 'Checkout', '--workspace', 'ws-100', '--workspace-member', 'm-100', '--json', '--daemon-url', stub.baseUrl]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(JSON.parse(posts().at(-1)!.body).gitlab).toEqual({ namespace: { groupId: 100 } });

    const before = posts().length;
    const locked = await runCli(['project', 'create', '--name', 'X', '--workspace', 'ws-101', '--workspace-member', 'm-101', '--json', '--daemon-url', stub.baseUrl]);
    expect(locked.code).toBe(6);
    expect(JSON.parse(locked.stdout).error).toEqual({ code: 'PROJECT_CREATION_ROLE_REQUIRED', message: 'Locked Team does not let you create projects (Maintainers and above can)', requiredAccessLevel: 40 });
    const nobody = await runCli(['project', 'create', '--name', 'X', '--workspace', 'ws-102', '--workspace-member', 'm-102', '--daemon-url', stub.baseUrl]);
    expect(nobody.code).toBe(6);
    expect(nobody.stderr).toContain('Archive does not let anyone create projects (PROJECT_CREATION_DISABLED)');
    expect(posts()).toHaveLength(before);

    const personal = await runCli(['project', 'create', '--name', 'Mine', '--workspace', 'ws-me', '--workspace-member', 'm-me', '--json', '--daemon-url', stub.baseUrl]);
    expect(personal.code, personal.stderr).toBe(0);
    expect(JSON.parse(posts().at(-1)!.body).gitlab).toBeUndefined();
  });

  it('create --workspace never falls back to a local project silently when the team list cannot be read (H4-C review ②)', async () => {
    for (const groups of ['hub-down', 'server-error', 'garbage'] as const) {
      stub = await startStub({ groups });
      const human = await runCli(['project', 'create', '--name', 'X', '--workspace', 'ws-100', '--workspace-member', 'm-100', '--daemon-url', stub.baseUrl]);
      expect(human.code, `${groups}: ${human.stderr}`).not.toBe(0);
      expect(human.stderr, groups).toContain('could not read which teams you can create projects in; nothing was created');
      const json = await runCli(['project', 'create', '--name', 'X', '--workspace', 'ws-100', '--workspace-member', 'm-100', '--json', '--daemon-url', stub.baseUrl]);
      expect(json.code, groups).not.toBe(0);
      expect(JSON.parse(json.stdout).ok, groups).toBe(false);
      expect(typeof JSON.parse(json.stdout).error.code, groups).toBe('string');
      expect(stub.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects'), groups).toHaveLength(0);
      await stub.close();
      stub = null;
    }
    // A daemon without GitLab teams says so: that is an answer, and the project stays local.
    stub = await startStub({ groups: 'local-mode' });
    const local = await runCli(['project', 'create', '--name', 'Mine', '--workspace', 'ws-100', '--workspace-member', 'm-100', '--json', '--daemon-url', stub.baseUrl]);
    expect(local.code, local.stderr).toBe(0);
    expect(JSON.parse(stub.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects').at(-1)!.body).gitlab).toBeUndefined();
  });

  it('scaffold-retry --wait: failed → plain-words reason and exit 6; sync: fetch then push only when pending; branches: vocabulary', async () => {
    stub = await startStub({ scaffold: 'failed' });
    const retry = await runCli(['project', 'scaffold-retry', 'p1', '--wait', '--daemon-url', stub.baseUrl]);
    expect(retry.code).toBe(6);
    expect(retry.stderr).toContain("manage this team's settings");
    expect(stub.requests.some((q) => q.method === 'POST' && q.url === '/api/projects/p1/gitlab/scaffold/retry')).toBe(true);
    await stub.close();
    stub = await startStub({ syncState: 'pending' });
    const sync = await runCli(['project', 'sync', 'p1', '--daemon-url', stub.baseUrl]);
    expect(sync.code, sync.stderr).toBe(0);
    expect(stub.requests.map((q) => `${q.method} ${q.url}`)).toEqual(['POST /api/projects/p1/gitlab/fetch', 'GET /api/projects/p1/gitlab/status', 'POST /api/projects/p1/gitlab/push']);
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ force: true });
    expect(sync.stdout).toContain('saved to the team space');
    expect(stripRefs(sync.stdout)).not.toMatch(GIT_WORDS);
    await stub.close();
    stub = await startStub({ syncState: 'pushed' });
    const synced = await runCli(['project', 'sync', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(synced.code).toBe(0);
    expect(JSON.parse(synced.stdout).push).toBeNull();
    const branches = await runCli(['project', 'branches', 'p1', '--daemon-url', stub.baseUrl]);
    expect(branches.code).toBe(0);
    expect(branches.stdout).toContain('Team version');
    expect(branches.stdout).toContain('Your work · current · 12 versions not yet published');
    expect(branches.stdout).toContain("mei's work");
    expect(stripRefs(branches.stdout)).not.toMatch(GIT_WORDS);
    const branchesJson = await runCli(['project', 'branches', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(branchesJson.stdout)).toEqual(BRANCHES);
    const line = await runCli(['project', 'branch', 'p1', 'hero-v2', '--daemon-url', stub.baseUrl]);
    expect(line.code).toBe(0);
    expect(JSON.parse(stub.requests.filter((q) => q.method === 'POST' && q.url === '/api/projects/p1/gitlab/branches').at(-1)!.body)).toEqual({ slug: 'hero-v2' });
    expect(stripRefs(line.stdout)).not.toMatch(GIT_WORDS);
  });

  it('publish: --dry-run prints the preflight; in_review → 0; merged → 0; clashes → 3; blocked/forbidden/moved → 6 with GitLab\'s message verbatim', async () => {
    stub = await startStub({ publish: 'in_review' });
    const dry = await runCli(['project', 'publish', 'p1', '--dry-run', '--daemon-url', stub.baseUrl]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('3 versions ahead of the team version');
    expect(dry.stdout).toContain('needs 1 approval');
    expect(dry.stdout).toContain('pricing.html');
    expect(stripRefs(dry.stdout)).not.toMatch(GIT_WORDS);
    expect(stub.requests.some((q) => q.url === '/api/projects/p1/publish')).toBe(false);
    const review = await runCli(['project', 'publish', 'p1', '--title', 'Hero', '--daemon-url', stub.baseUrl]);
    expect(review.code, review.stderr).toBe(0);
    expect(review.stdout).toContain('Sent for review · 0 of 1 approvals');
    expect(stripRefs(review.stdout)).not.toMatch(GIT_WORDS);
    const publishReq = stub.requests.filter((q) => q.url === '/api/projects/p1/publish').at(-1)!;
    expect(JSON.parse(publishReq.body)).toEqual({ expectedOwnHead: PRE.ownHead, title: 'Hero' });
    const reviewJson = await runCli(['project', 'publish', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(reviewJson.stdout).kind).toBe('in_review');
    await stub.close();
    stub = await startStub({ publish: 'merged' });
    const merged = await runCli(['project', 'publish', 'p1', '--daemon-url', stub.baseUrl]);
    expect(merged.code).toBe(0);
    expect(merged.stdout).toContain('Published to platform-design');
    await stub.close();
    stub = await startStub({ preflightClashes: true });
    const clashes = await runCli(['project', 'publish', 'p1', '--daemon-url', stub.baseUrl]);
    expect(clashes.code).toBe(3);
    expect(clashes.stderr).toContain('index.html changed on both sides');
    expect(stub.requests.some((q) => q.url === '/api/projects/p1/publish')).toBe(false);
    await stub.close();
    for (const mode of ['blocked', 'forbidden', 'moved'] as const) {
      stub = await startStub({ publish: mode });
      const r = await runCli(['project', 'publish', 'p1', '--daemon-url', stub.baseUrl]);
      expect(r.code, mode).toBe(6);
      if (mode === 'forbidden') expect(r.stderr).toContain("GitLab didn't allow this: 403 Forbidden - You are not allowed to merge this merge request");
      const j = await runCli(['project', 'publish', 'p1', '--json', '--daemon-url', stub.baseUrl]);
      expect(j.code).toBe(6);
      expect(JSON.parse(j.stdout).error.code).toBe(mode === 'forbidden' ? 'GITLAB_FORBIDDEN' : 'GITLAB_MERGE_BLOCKED');
      await stub.close();
      stub = null;
    }
  });
});
