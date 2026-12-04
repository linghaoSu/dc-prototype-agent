// F14h CLI mirrors of the one-approval publish and the dependency mode:
// `od project publish <ds-project> --ds-version <v>` sends the version option in
// the same publish request (one review), and `od ds connect --follow|--pin`
// sends the dependency mode. Against a stub daemon; human output keeps the
// team-work vocabulary.

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { runOdCli } from '../helpers/subprocess.js';

const TEAM_WORK_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;
const HEAD = 'a'.repeat(40);

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      if (url === '/api/projects/ds-acme') return send(200, { project: { id: 'ds-acme', name: 'Acme DS', metadata: { kind: 'design-system', name: 'Acme DS', gitlab: { provider: 'gitlab', projectId: 7, pathWithNamespace: 'g/acme', namespaceKind: 'group' } } } });
      if (url === '/api/projects/ds-acme/gitlab/status') return send(200, { gitlab: { pathWithNamespace: 'g/acme', namespaceKind: 'group' }, scaffold: { state: 'ready', step: 'own_line', code: null, attempt: 1, updatedAt: 1 } });
      if (url === '/api/projects/ds-acme/publish/preflight') return send(200, { ownHead: HEAD, teamHead: 'b'.repeat(40), mergeBase: 'b'.repeat(40), aheadOfTeam: 1, behindTeam: 0, changes: [{ status: 'M', path: 'tokens.css', kind: 'asset' }], clashes: [], policy: { mergePolicy: 'requires_approval', requiredApprovals: 1 }, review: null, pagesUrl: null });
      if (url === '/api/projects/ds-acme/publish') return send(200, { kind: 'in_review', iid: 3, webUrl: 'https://gitlab.example.test/g/acme/-/merge_requests/3', approvals: { required: 1, current: 0 }, pagesUrl: null, version: '1.1.0' });
      if (url === '/api/design-systems/acme/connect') return send(200, { revision: 2, lock: { designSystemId: 'acme', version: '1.0.0' } });
      if (url.startsWith('/api/design-systems/acme')) return send(200, { id: 'acme', title: 'Acme DS' });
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
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000 });
  return { stdout, stderr, code };
}

describe('od project publish --ds-version / od ds connect --follow|--pin', { timeout: 180_000 }, () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('publish --ds-version sends the version in the ONE publish request', async () => {
    stub = await startStub();
    const out = await runCli(['project', 'publish', 'ds-acme', '--ds-version', '1.1.0', '--daemon-url', stub.baseUrl]);
    expect(out.code, out.stderr).toBe(0);
    const publishes = stub.requests.filter((r) => r.url === '/api/projects/ds-acme/publish');
    expect(publishes).toHaveLength(1);
    expect(JSON.parse(publishes[0]!.body)).toEqual({ expectedOwnHead: HEAD, designSystemVersion: { version: '1.1.0' } });
    expect(out.stdout).toContain('Version 1.1.0 is published once this review is approved.');
    expect(out.stdout).not.toMatch(TEAM_WORK_VOCABULARY_RE);
  });

  it('connect --pin / --follow send the mode; both at once is a usage error', async () => {
    stub = await startStub();
    const pin = await runCli(['ds', 'connect', 'acme', '--project', 'p1', '--pin', '--daemon-url', stub.baseUrl]);
    expect(pin.code, pin.stderr).toBe(0);
    expect(pin.stdout).toContain('Pinned to version 1.0.0');
    const follow = await runCli(['ds', 'connect', 'acme', '--project', 'p1', '--follow', '--daemon-url', stub.baseUrl]);
    expect(follow.code, follow.stderr).toBe(0);
    expect(follow.stdout).toContain('Following the team version');
    const bodies = stub.requests.filter((r) => r.url === '/api/design-systems/acme/connect').map((r) => JSON.parse(r.body));
    expect(bodies).toEqual([{ projectId: 'p1', mode: 'pinned' }, { projectId: 'p1', mode: 'follow' }]);
    const both = await runCli(['ds', 'connect', 'acme', '--project', 'p1', '--pin', '--follow', '--daemon-url', stub.baseUrl]);
    expect(both.code).toBe(2);
  });
});
