import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { runOdCli } from './helpers/subprocess.js';

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}

interface StubServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

let stub: StubServer | null = null;

afterEach(async () => {
  if (stub) await stub.close();
  stub = null;
});

// Mirrors the daemon's collab presence + sync routes so the CLI exercises the
// real SUBCOMMAND_MAP dispatch and request shaping against a live socket.
async function startCollabStubServer(): Promise<StubServer> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: raw,
        headers: req.headers,
      });
      res.setHeader('content-type', 'application/json');
      const { method, url } = { method: req.method ?? '', url: req.url ?? '' };
      if (method === 'GET' && url === '/api/projects/p1/presence') {
        res.end(JSON.stringify({ present: [{ memberId: 'm-42', name: 'Ma Shu', role: 'member' }] }));
        return;
      }
      if (method === 'POST' && url === '/api/projects/p1/presence/heartbeat') {
        res.end(JSON.stringify({ present: [{ memberId: 'm-42', name: 'Ma Shu', role: 'member' }] }));
        return;
      }
      if (method === 'POST' && url === '/api/projects/p1/presence/leave') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (method === 'GET' && url === '/api/projects/p1/collab/status') {
        res.end(JSON.stringify({
          publishedVersion: 7,
          materializedVersion: null,
          syncState: 'synced',
          readOnlyReason: 'gitlab_role_below_developer',
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: 'unexpected-request', message: url } }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('stub server has no address');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 15_000 });
  return { stdout, stderr, code };
}

describe('od collab CLI', () => {
  it('lists the present member set as JSON', async () => {
    stub = await startCollabStubServer();
    const result = await runCli([
      'collab', 'presence', 'p1',
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--json', '--daemon-url', stub.baseUrl,
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      present: [{ memberId: 'm-42', name: 'Ma Shu', role: 'member' }],
    });
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({ method: 'GET', url: '/api/projects/p1/presence' });
    expect(stub.requests[0]?.headers).toMatchObject({
      'x-od-workspace-id': 'team-1',
      'x-od-workspace-member-id': 'm-42',
    });
  });

  it('sends a heartbeat with the member identity in the body', async () => {
    stub = await startCollabStubServer();
    const result = await runCli([
      'collab', 'heartbeat', 'p1',
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--member', 'm-42', '--name', 'Ma Shu', '--role', 'member',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(result.code).toBe(0);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({ method: 'POST', url: '/api/projects/p1/presence/heartbeat' });
    expect(JSON.parse(stub.requests[0]!.body)).toEqual({ memberId: 'm-42', name: 'Ma Shu', role: 'member' });
  });

  it('sends monotonic session fields for a fenced heartbeat and leave', async () => {
    stub = await startCollabStubServer();
    const sharedArgs = [
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--member', 'm-42', '--client-id', 'cli-session',
      '--daemon-url', stub.baseUrl,
    ];

    const heartbeat = await runCli([
      'collab', 'heartbeat', 'p1', ...sharedArgs, '--sequence', '1',
    ]);
    const leave = await runCli([
      'collab', 'leave', 'p1', ...sharedArgs, '--sequence', '2',
    ]);

    expect(heartbeat.code).toBe(0);
    expect(leave.code).toBe(0);
    expect(stub.requests.map((request) => ({
      method: request.method,
      url: request.url,
      body: JSON.parse(request.body),
    }))).toEqual([
      {
        method: 'POST',
        url: '/api/projects/p1/presence/heartbeat',
        body: { memberId: 'm-42', clientId: 'cli-session', sequence: 1 },
      },
      {
        method: 'POST',
        url: '/api/projects/p1/presence/leave',
        body: { memberId: 'm-42', clientId: 'cli-session', sequence: 2 },
      },
    ]);
  });

  it('prints the published version and sync state from status, without a materialized version', async () => {
    stub = await startCollabStubServer();
    const status = await runCli([
      'collab', 'status', 'p1',
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain('publishedVersion\t7');
    expect(status.stdout).toContain('syncState\tsynced');
    // Q-A retired the hub pull lane: the status DTO keeps
    // `materializedVersion` only for wire compatibility (always null), and
    // `od collab status` no longer prints it.
    expect(status.stdout).not.toContain('materializedVersion');
    expect(stub.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /api/projects/p1/collab/status',
    ]);
    for (const request of stub.requests) {
      expect(request?.headers).toMatchObject({
        'x-od-workspace-id': 'team-1',
        'x-od-workspace-member-id': 'm-42',
      });
    }
  });

  it('surfaces the sync state in status output', async () => {
    stub = await startCollabStubServer();
    const status = await runCli([
      'collab', 'status', 'p1',
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain('synced');
    expect(status.stdout).toContain('readOnlyReason\tgitlab_role_below_developer');
  });

  it('has no hub pull verb any more', async () => {
    stub = await startCollabStubServer();
    const result = await runCli([
      'collab', 'pull', 'p1',
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(result.code).not.toBe(0);
    expect(stub.requests).toHaveLength(0);
  });

  it('rejects a heartbeat with no --member', async () => {
    stub = await startCollabStubServer();
    const result = await runCli([
      'collab', 'heartbeat', 'p1',
      '--workspace', 'team-1', '--workspace-member', 'm-42',
      '--daemon-url', stub.baseUrl,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--member');
    expect(stub.requests).toHaveLength(0);
  });

  it('rejects project collaboration without explicit workspace identity', async () => {
    stub = await startCollabStubServer();
    const result = await runCli([
      'collab', 'status', 'p1', '--daemon-url', stub.baseUrl,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--workspace <id> and --workspace-member <id>');
    expect(stub.requests).toHaveLength(0);
  });
});
