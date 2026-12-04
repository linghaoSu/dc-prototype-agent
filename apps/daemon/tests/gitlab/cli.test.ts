// F14c §8 — `od project gitlab status|fetch` speak to the same `/gitlab/*`
// routes as the UI, `--json` echoes the DTOs verbatim, human output uses
// "Team version" / "Your work" / "Last checked" and no git vocabulary, and
// the exit codes follow the spec: 6 on 409/403, 3 on 428.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import type { ProjectGitLabFetchResponse, ProjectGitLabStatus } from '@open-design/contracts';
import { runOdCli } from '../helpers/subprocess.js';

// H9 (extended to gitlab.*): no git words in human output.
const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|refs|remote|clone|fetch|push|origin)\b/iu;

const STATUS: ProjectGitLabStatus = {
  projectId: 'p1',
  gitlab: { provider: 'gitlab', projectId: 7, pathWithNamespace: 'design/site', webUrl: 'https://gitlab.example.test/design/site', defaultBranch: 'main', visibility: 'internal', namespaceId: 100 },
  clone: { state: 'ready', bytes: 4096, lastFetchAt: 1_757_500_000_000, lastPushAt: null, pushFailures: 0, lastErrorCode: null },
  defaultBranchHead: 'a'.repeat(40),
  ownBranch: 'refs/heads/od/42-ada/main',
  scopeSufficient: true,
};
const FETCHED: ProjectGitLabFetchResponse = { fetched: true, throttled: false, head: 'b'.repeat(40), updatedRefs: ['refs/remotes/origin/main'], materializedFiles: 3, fetchedAt: 1_757_500_100_000 };

interface Captured { method: string; url: string; body: string }

async function startStub(mode: { fetchStatus?: number; statusStatus?: number } = {}): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (url === '/api/projects/p1/gitlab/status') {
        if (mode.statusStatus === 409) return send(409, { error: { code: 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', message: 'GitLab projects need a multi-user daemon' } });
        return send(200, STATUS);
      }
      if (req.method === 'POST' && url === '/api/projects/p1/gitlab/fetch') {
        if (mode.fetchStatus === 428) return send(428, { error: { code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'wider access needed', details: { reconsentPath: '/api/auth/gitlab/reconsent' } } });
        if (mode.fetchStatus === 403) return send(403, { error: { code: 'GITLAB_ACTOR_REQUIRED', message: 'this action needs a signed-in user' } });
        if (mode.fetchStatus === 409) return send(409, { error: { code: 'WORK_LINE_BUSY', message: 'another sync is in progress' } });
        const body = raw ? JSON.parse(raw) : {};
        return send(200, body.force ? FETCHED : { ...FETCHED, fetched: false, throttled: true, updatedRefs: [], materializedFiles: 0 });
      }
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
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 30_000 });
  return { stdout, stderr, code };
}

describe('od project gitlab CLI (stub daemon)', () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('status/fetch hit the gitlab routes; --json echoes DTOs; human output uses the product vocabulary', async () => {
    stub = await startStub();
    const status = await runCli(['project', 'gitlab', 'status', 'p1', '--daemon-url', stub.baseUrl]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain('Team version');
    expect(status.stdout).toContain('Your work');
    expect(status.stdout).toContain('Last checked');
    expect(status.stdout).toContain('od/42-ada/main');
    expect(status.stdout).not.toMatch(/[0-9a-f]{40}/u);
    expect(status.stdout.replace(/od\/42-ada\/main/gu, '')).not.toMatch(GIT_WORDS);
    const statusJson = await runCli(['project', 'gitlab', 'status', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(statusJson.code).toBe(0);
    expect(JSON.parse(statusJson.stdout)).toEqual(STATUS);
    const fetched = await runCli(['project', 'gitlab', 'fetch', 'p1', '--force', '--daemon-url', stub.baseUrl]);
    expect(fetched.code).toBe(0);
    expect(fetched.stdout).toContain('Checked for team changes');
    expect(fetched.stdout).toContain('3 files refreshed');
    expect(fetched.stdout).not.toMatch(GIT_WORDS);
    const post = stub.requests.find((r) => r.method === 'POST');
    expect(post?.url).toBe('/api/projects/p1/gitlab/fetch');
    expect(JSON.parse(post!.body)).toEqual({ force: true });
    const throttled = await runCli(['project', 'gitlab', 'fetch', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(JSON.parse(throttled.stdout).throttled).toBe(true);
    const throttledHuman = await runCli(['project', 'gitlab', 'fetch', 'p1', '--daemon-url', stub.baseUrl]);
    expect(throttledHuman.stdout).toContain('Already up to date');
    expect(throttledHuman.stdout).not.toMatch(GIT_WORDS);
    expect(stub.requests.every((r) => r.url.startsWith('/api/projects/p1/gitlab/'))).toBe(true);
    const usage = await runCli(['project', 'gitlab', '--daemon-url', stub.baseUrl]);
    expect(usage.code).toBe(2);
  });

  it('exit codes: 428 → 3, 409/403 → 6; --json carries the error envelope', async () => {
    stub = await startStub({ fetchStatus: 428 });
    const scope = await runCli(['project', 'gitlab', 'fetch', 'p1', '--json', '--daemon-url', stub.baseUrl]);
    expect(scope.code).toBe(3);
    expect(JSON.parse(scope.stdout).error.code).toBe('GITLAB_SCOPE_UPGRADE_REQUIRED');
    await stub.close();
    stub = await startStub({ fetchStatus: 403 });
    const noActor = await runCli(['project', 'gitlab', 'fetch', 'p1', '--daemon-url', stub.baseUrl]);
    expect(noActor.code).toBe(6);
    expect(noActor.stderr).toContain('GITLAB_ACTOR_REQUIRED');
    await stub.close();
    stub = await startStub({ fetchStatus: 409 });
    expect((await runCli(['project', 'gitlab', 'fetch', 'p1', '--daemon-url', stub.baseUrl])).code).toBe(6);
    await stub.close();
    stub = await startStub({ statusStatus: 409 });
    expect((await runCli(['project', 'gitlab', 'status', 'p1', '--daemon-url', stub.baseUrl])).code).toBe(6);
  });
});
