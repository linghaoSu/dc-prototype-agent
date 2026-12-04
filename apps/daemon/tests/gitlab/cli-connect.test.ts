// F14i T-cli-a/b — `od project connect` against a stub daemon: the plan and the
// TTY-aware `--yes` gate (a non-TTY is never asked: plan, exit 2, zero POSTs),
// `--yes --wait` to READY, `--json` without `--yes`, a failed move, and the
// obvious local refusals. Human output passes the team-work vocabulary and
// prints no 40-hex id or work-line ref.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { runOdCli } from '../helpers/subprocess.js';

// scripts/guard.ts TEAM_WORK_VOCABULARY_RE; "GitLab" is the one allowed product noun.
const TEAM_WORK_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;
const REF_RE = /\bod\/\d+-[a-z0-9._-]+\/[a-z0-9-]+/u;
const HEX40 = /[0-9a-f]{40}/u;

const HEAD = 'a'.repeat(40);
const NOW = Date.now();

interface Captured { method: string; url: string; body: string }

interface Stub {
  baseUrl: string;
  requests: Captured[];
  state: { scaffoldStates: string[]; connectStatus: number; connectError: { code: string; message: string } | null };
  close: () => Promise<void>;
}

async function startStub(): Promise<Stub> {
  const requests: Captured[] = [];
  const state: Stub['state'] = { scaffoldStates: ['ready'], connectStatus: 202, connectError: null };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (url === '/api/projects/p1') return send(200, { project: { id: 'p1', name: 'Checkout redesign', metadata: { kind: 'prototype', name: 'Checkout redesign', history: { mode: 'managed' } } } });
      if (url === '/api/projects/gl') return send(200, { project: { id: 'gl', name: 'Moved', metadata: { kind: 'prototype', name: 'Moved', gitlab: { provider: 'gitlab', projectId: 7, pathWithNamespace: 'g/p' } } } });
      if (url === '/api/projects/imp') return send(200, { project: { id: 'imp', name: 'Folder', metadata: { kind: 'prototype', name: 'Folder', baseDir: '/somewhere' } } });
      if (url.startsWith('/api/projects/p1/history')) {
        return send(200, { available: true, readOnly: false, total: 12, versions: [{ versionId: HEAD, kind: 'run', title: 'Hero', createdAt: NOW, actor: { kind: 'user', displayName: 'Ada' }, isCurrent: true, files: { added: 0, modified: 1, deleted: 0, renamed: 0, pages: ['index.html'], pagesTruncated: false }, contended: false, skipped: [] }], nextCursor: null, current: HEAD });
      }
      if (url.startsWith('/api/gitlab/groups')) return send(200, { items: [{ id: 100, fullPath: 'platform-design', fullName: 'Platform Design', accessLevel: 40 }] });
      if (url.startsWith('/api/projects/p1/gitlab/repositories')) return send(200, { items: [{ repositoryId: 71, pathWithNamespace: 'platform-design/existing', blockers: [] }], nextCursor: null });
      if (url === '/api/projects/p1/gitlab/connect/preview') return send(200, { repository: { repositoryId: 71, pathWithNamespace: 'platform-design/existing' }, source: { projectId: 'p1', priorVersionId: HEAD }, remoteVersionId: 'b'.repeat(40), blockers: [], conflicts: [], canAssociate: true });
      if (url === '/api/projects/p1/gitlab/connect' && req.method === 'POST') {
        if (state.connectError) return send(state.connectStatus, { error: state.connectError });
        return send(202, { project: { id: 'p1' }, scaffold: { state: 'pending', step: 'verify_access', code: null, attempt: 1, updatedAt: NOW }, source: { kind: 'managed', priorVersionId: HEAD } });
      }
      if (url === '/api/projects/p1/gitlab/status') {
        const next = state.scaffoldStates.shift() ?? 'ready';
        if (next === 'ready') return send(200, { gitlab: { pathWithNamespace: 'platform-design/p1', namespaceKind: 'group' }, scaffold: { state: 'ready', step: 'probe_pages', code: null, attempt: 1, updatedAt: NOW } });
        if (next === 'failed') return send(200, { gitlab: { pathWithNamespace: 'platform-design/p1', namespaceKind: 'group' }, scaffold: { state: 'failed', step: 'own_line', code: 'GITLAB_UNAVAILABLE', attempt: 1, updatedAt: NOW } });
        return send(200, { gitlab: { pathWithNamespace: 'platform-design/p1', namespaceKind: 'group' }, scaffold: { state: 'pending', step: next, code: null, attempt: 1, updatedAt: NOW } });
      }
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, state, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000 });
  return { stdout, stderr, code };
}

describe('od project connect (F14i T-cli-a/b)', { timeout: 180_000 }, () => {
  let stub: Stub | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });
  it('R3a lists and previews real API DTOs, then confirms only explicit versions with mutually exclusive creation flags', async () => {
    stub = await startStub();
    const list = await runCli(['project', 'gitlab', 'repositories', '--gitlab-group', '100', '--search', 'exist', '--cursor', '2', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(list.code, list.stderr).toBe(0); expect(JSON.parse(list.stdout).items[0].repositoryId).toBe(71);
    const listing = new URL(stub.requests.find(r => r.url.includes('/gitlab/repositories'))!.url, stub.baseUrl);
    expect(listing.pathname).toBe('/api/projects/p1/gitlab/repositories');
    expect(Object.fromEntries(listing.searchParams)).toEqual({ groupId: '100', search: 'exist', cursor: '2' });
    const preview = await runCli(['project', 'connect', 'p1', '--existing-repository', '71', '--preview', '--json', '--daemon-url', stub.baseUrl]);
    expect(preview.code, preview.stderr).toBe(0); expect(JSON.parse(preview.stdout).remoteVersionId).toBe('b'.repeat(40));
    expect(stub.requests.some(r => r.url.endsWith('/gitlab/connect'))).toBe(false);
    const confirm = await runCli(['project', 'connect', 'p1', '--existing-repository', '71', '--expected-local-version', HEAD, '--expected-remote-version', 'b'.repeat(40), '--yes', '--json', '--daemon-url', stub.baseUrl]);
    expect(confirm.code, confirm.stderr).toBe(0);
    expect(JSON.parse(stub.requests.find(r => r.url.endsWith('/gitlab/connect'))!.body)).toEqual({ repositoryId: 71, expectedLocalVersionId: HEAD, expectedRemoteVersionId: 'b'.repeat(40) });
    const count = stub.requests.length;
    const mixed = await runCli(['project', 'connect', 'p1', '--existing-repository', '71', '--gitlab-personal', '--yes', '--daemon-url', stub.baseUrl]);
    expect(mixed.code).toBe(2); expect(stub.requests).toHaveLength(count);
    const stale = await runCli(['project', 'connect', 'p1', '--existing-repository', '71', '--expected-local-version', 'c'.repeat(40), '--expected-remote-version', 'b'.repeat(40), '--yes', '--json', '--daemon-url', stub.baseUrl]);
    expect(stale.code).toBe(6); expect(JSON.parse(stale.stdout).error.code).toBe('GITLAB_ASSOCIATION_REF_MOVED');
    expect(stub.requests.filter(r => r.url.endsWith('/gitlab/connect'))).toHaveLength(1);
  });

  it('T-cli-a: non-TTY without --yes prints the plan and exits 2 with zero POSTs; --json without --yes is { confirmed:false, plan }', async () => {
    stub = await startStub();
    const plan = await runCli(['project', 'connect', 'p1', '--gitlab-group', 'platform-design', '--daemon-url', stub.baseUrl]);
    expect(plan.code).toBe(2);
    expect(plan.stdout).toContain('Move "Checkout redesign" to Platform Design?');
    expect(plan.stdout).toContain('12 versions come along');
    expect(plan.stdout).toContain('--yes');
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    const json = await runCli(['project', 'connect', 'p1', '--gitlab-group', '100', '--json', '--daemon-url', stub.baseUrl]);
    expect(json.code).toBe(2);
    const body = JSON.parse(json.stdout);
    expect(body.confirmed).toBe(false);
    expect(body.plan).toMatchObject({ name: 'Checkout redesign', versions: 12 });
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('T-cli-a: --yes posts the route body and exits 0; --yes --wait follows the steps to READY; a failed move exits 6', async () => {
    stub = await startStub();
    const yes = await runCli(['project', 'connect', 'p1', '--gitlab-group', 'platform-design', '--slug', 'checkout', '--yes', '--daemon-url', stub.baseUrl]);
    expect(yes.code, yes.stderr).toBe(0);
    const post = stub.requests.filter((r) => r.url.endsWith('/gitlab/connect')).at(-1)!;
    expect(JSON.parse(post.body)).toEqual({ namespace: { groupId: 100 }, slug: 'checkout' });
    expect(yes.stdout).toContain('Platform Design');
    stub.state.scaffoldStates = ['bootstrap', 'own_line', 'ready'];
    const wait = await runCli(['project', 'connect', 'p1', '--gitlab-personal', '--yes', '--wait', '--daemon-url', stub.baseUrl]);
    expect(wait.code, wait.stderr).toBe(0);
    expect(wait.stdout).toContain('Preparing your work…');
    expect(JSON.parse(stub.requests.filter((r) => r.url.endsWith('/gitlab/connect')).at(-1)!.body)).toEqual({ namespace: 'personal' });
    stub.state.scaffoldStates = ['failed'];
    const failed = await runCli(['project', 'connect', 'p1', '--gitlab-group', '100', '--yes', '--wait', '--daemon-url', stub.baseUrl]);
    expect(failed.code).toBe(6);
    expect(failed.stderr).toContain('Your project is here and safe');
  });

  it('T-cli-a: an already-GitLab project and an imported folder are refused locally (exit 6, zero POSTs); a route refusal carries its code', async () => {
    stub = await startStub();
    const already = await runCli(['project', 'connect', 'gl', '--gitlab-group', '100', '--yes', '--daemon-url', stub.baseUrl]);
    expect(already.code).toBe(6);
    expect(already.stderr).toContain('GITLAB_CONNECT_ALREADY_GITLAB');
    const imported = await runCli(['project', 'connect', 'imp', '--gitlab-group', '100', '--yes', '--daemon-url', stub.baseUrl]);
    expect(imported.code).toBe(6);
    expect(imported.stderr).toContain('GITLAB_CONNECT_IMPORTED_FOLDER');
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    // Usage: neither / both of the two --gitlab-* flags → exit 2.
    expect((await runCli(['project', 'connect', 'p1', '--daemon-url', stub.baseUrl])).code).toBe(2);
    expect((await runCli(['project', 'connect', 'p1', '--gitlab-group', '100', '--gitlab-personal', '--daemon-url', stub.baseUrl])).code).toBe(2);
    // A route refusal keeps its code and status mapping.
    stub.state.connectStatus = 409;
    stub.state.connectError = { code: 'GITLAB_CONNECT_FORBIDDEN', message: 'only the project\'s owner can move it to a team' };
    const forbidden = await runCli(['project', 'connect', 'p1', '--gitlab-group', '100', '--yes', '--daemon-url', stub.baseUrl]);
    expect(forbidden.code).toBe(6);
    expect(forbidden.stderr).toContain('GITLAB_CONNECT_FORBIDDEN');
    stub.state.connectStatus = 428;
    stub.state.connectError = { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'wider access needed' };
    expect((await runCli(['project', 'connect', 'p1', '--gitlab-group', '100', '--yes', '--daemon-url', stub.baseUrl])).code).toBe(3);
  });

  it('T-cli-b: the plan, the progress and the result pass the team-work vocabulary and print no id or work-line ref', async () => {
    stub = await startStub();
    stub.state.scaffoldStates = ['bootstrap', 'own_line', 'ready'];
    const runs = [
      await runCli(['project', 'connect', 'p1', '--gitlab-group', 'platform-design', '--daemon-url', stub.baseUrl]),
      await runCli(['project', 'connect', 'p1', '--gitlab-group', 'platform-design', '--yes', '--wait', '--daemon-url', stub.baseUrl]),
    ];
    for (const run of runs) {
      const text = `${run.stdout}\n${run.stderr}`.replace(/GitLab/gu, '');
      expect(TEAM_WORK_VOCABULARY_RE.test(text), text).toBe(false);
      expect(REF_RE.test(text), text).toBe(false);
      expect(HEX40.test(text), text).toBe(false);
    }
  });
});
