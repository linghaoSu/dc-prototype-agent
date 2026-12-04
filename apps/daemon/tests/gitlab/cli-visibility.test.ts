// F16b — `od project visibility` / `od ds visibility` speak to the same routes
// as the web editor: no value reads (project: `GET …/gitlab/visibility`, which
// refreshes from GitLab; design system: `GET …/gitlab`), a value writes
// (`PUT …/gitlab/visibility { visibility }`). Explicit workspace flags ride
// along as headers, `--json` echoes the DTO, and exit codes follow the
// project's GitLab verbs (409/403 → 6, 2 on usage).

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { runOdCli } from '../helpers/subprocess.js';

const GITLAB = { provider: 'gitlab', projectId: 7, pathWithNamespace: 'design/site', webUrl: 'https://gitlab.example.test/design/site', defaultBranch: 'main', visibility: 'internal', namespaceId: 100 };

interface Captured { method: string; url: string; body: string; headers: http.IncomingHttpHeaders }

async function startStub(mode: { putStatus?: number } = {}) {
  const requests: Captured[] = [];
  let visibility = 'internal';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw, headers: req.headers });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      const put = req.method === 'PUT';
      if (put && mode.putStatus === 403) return send(403, { error: { code: 'GITLAB_VISIBILITY_FORBIDDEN', message: 'you need to be a Maintainer of this GitLab repository to change its visibility' } });
      if (put && mode.putStatus === 409) return send(409, { error: { code: 'GITLAB_VISIBILITY_REJECTED', message: 'GitLab: public is not allowed in a internal group.' } });
      if (url === '/api/projects/local/gitlab/visibility') return send(409, { error: { code: 'GITLAB_NOT_CONNECTED', message: 'connect this project to GitLab first; until then it stays private' } });
      if (url === '/api/projects/p1/gitlab/visibility') {
        if (put) visibility = JSON.parse(raw).visibility;
        return send(200, { projectId: 'p1', visibility, gitlab: { ...GITLAB, visibility } });
      }
      if (url === '/api/design-systems/acme/gitlab/visibility' && put) {
        visibility = JSON.parse(raw).visibility;
        return send(200, { designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: { visibility } });
      }
      if (url === '/api/design-systems/acme/gitlab' && req.method === 'GET') {
        return send(200, { designSystemId: 'acme', backingProjectId: 'ds-acme', gitlab: { visibility } });
      }
      if (url === '/api/design-systems/acme') return send(200, { designSystem: { title: 'Acme' } });
      send(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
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

const WS = ['--workspace', 'ws-1', '--workspace-member', 'm-1'];

describe('od project|ds visibility (stub daemon)', () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('project: no value reads GitLab\'s current value; a value PUTs it; workspace headers ride along', async () => {
    stub = await startStub();
    const read = await runCli(['project', 'visibility', 'p1', ...WS, '--daemon-url', stub.baseUrl]);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('design/site is internal');
    const get = stub.requests.find((r) => r.url === '/api/projects/p1/gitlab/visibility')!;
    expect(get.method).toBe('GET');
    expect(get.headers['x-od-workspace-id']).toBe('ws-1');
    expect(get.headers['x-od-workspace-member-id']).toBe('m-1');

    const write = await runCli(['project', 'visibility', 'p1', 'public', '--json', ...WS, '--daemon-url', stub.baseUrl]);
    expect(write.code).toBe(0);
    expect(JSON.parse(write.stdout)).toMatchObject({ projectId: 'p1', visibility: 'public' });
    const put = stub.requests.find((r) => r.method === 'PUT')!;
    expect(put.url).toBe('/api/projects/p1/gitlab/visibility');
    expect(JSON.parse(put.body)).toEqual({ visibility: 'public' });
    expect(put.headers['x-od-workspace-id']).toBe('ws-1');

    const human = await runCli(['project', 'visibility', 'p1', 'private', '--daemon-url', stub.baseUrl]);
    expect(human.stdout).toContain('is now private');

    expect((await runCli(['project', 'visibility', 'p1', 'team', '--daemon-url', stub.baseUrl])).code).toBe(2);
    expect((await runCli(['project', 'visibility', '--daemon-url', stub.baseUrl])).code).toBe(2);
  });

  it('project: unlinked → 6 with the stays-private hint; GitLab refusals → 6 with the code', async () => {
    stub = await startStub();
    const unlinked = await runCli(['project', 'visibility', 'local', '--daemon-url', stub.baseUrl]);
    expect(unlinked.code).toBe(6);
    expect(unlinked.stderr).toContain('stays private');
    await stub.close();
    stub = await startStub({ putStatus: 403 });
    const forbidden = await runCli(['project', 'visibility', 'p1', 'public', '--json', '--daemon-url', stub.baseUrl]);
    expect(forbidden.code).toBe(6);
    expect(JSON.parse(forbidden.stdout).error.code).toBe('GITLAB_VISIBILITY_FORBIDDEN');
    await stub.close();
    stub = await startStub({ putStatus: 409 });
    const capped = await runCli(['project', 'visibility', 'p1', 'public', '--daemon-url', stub.baseUrl]);
    expect(capped.code).toBe(6);
    expect(capped.stderr).toContain('not allowed in a internal group');
  });

  it('ds: no value reads the refreshed GitLab record; a value PUTs it', async () => {
    stub = await startStub();
    const read = await runCli(['ds', 'visibility', 'acme', ...WS, '--daemon-url', stub.baseUrl]);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('Acme is internal');
    const write = await runCli(['ds', 'visibility', 'acme', 'public', ...WS, '--json', '--daemon-url', stub.baseUrl]);
    expect(write.code).toBe(0);
    expect(JSON.parse(write.stdout)).toMatchObject({ designSystemId: 'acme', gitlab: { visibility: 'public' } });
    const put = stub.requests.find((r) => r.method === 'PUT')!;
    expect(put.url).toBe('/api/design-systems/acme/gitlab/visibility');
    expect(JSON.parse(put.body)).toEqual({ visibility: 'public' });
    expect(put.headers['x-od-workspace-id']).toBe('ws-1');
    expect((await runCli(['ds', 'visibility', 'acme', 'everyone', '--daemon-url', stub.baseUrl])).code).toBe(2);
  });
});
