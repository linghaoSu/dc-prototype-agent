import { afterEach, describe, expect, it } from 'vitest';

import type { AuditRow, HubStore } from '../src/server/store.js';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * #27 G1 — agent read-only GitLab access, hub half (specs/current/agent-gitlab-access.md §6).
 *
 * A read lease is an ordinary `GITLAB_ACCESS_TOKEN` reveal with
 * `operation:'read'`; its `secret_read` row carries the target repository and
 * verb claims, and `GET /api/v1/me/gitlab-reads` lists exactly the caller's own
 * read rows, newest first.
 */
const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

async function fx(store: 'memory' | 'sqlite'): Promise<GitLabHubFixture> {
  const created = await startGitLabHub({ store });
  fixtures.push(created);
  return created;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const lease = (url: string, key: string, purpose: Record<string, unknown>) =>
  fetch(`${url}/api/v1/me/secrets/reveal`, {
    method: 'POST',
    headers: { ...bearer(key), 'content-type': 'application/json' },
    body: JSON.stringify({ names: ['GITLAB_ACCESS_TOKEN'], purpose: { kind: 'gitlab', daemonInstanceId: 'd1', ...purpose } }),
  });
const auditOf = async (store: HubStore, action: string): Promise<AuditRow[]> => (await store.listAudit()).filter((row) => row.action === action);

interface ReadsBody {
  items: Array<{ at: string; verb: string; repository: { id: number | null; pathWithNamespace: string | null }; ref: string | null; odProjectId: string | null; runId: string | null }>;
  nextCursor: string | null;
}

describe.each([['memory'], ['sqlite']] as const)('GitLab read leases (%s)', (storeKind) => {
  it('a read lease writes one secret_read carrying operation, target and verb claims; malformed read purposes 400 without a lease', async () => {
    const f = await fx(storeKind);
    const alice = await loginViaHttp(f, ALICE.id);
    const ok = await lease(f.hubUrl, alice.runtimeKey, { operation: 'read', runId: 'run-1', projectId: 'proj-1', ref: 'main', targetRepositoryId: 4217, targetRepositoryPath: 'eng/infery-ui', verb: 'read' });
    expect(ok.status).toBe(200);
    const rows = await auditOf(f.store, 'secret_read');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({ purpose: 'gitlab', operation: 'read', runId: 'run-1', projectId: 'proj-1', ref: 'main', targetRepositoryId: 4217, targetRepositoryPath: 'eng/infery-ui', verb: 'read' });

    expect((await lease(f.hubUrl, alice.runtimeKey, { operation: 'read', targetRepositoryId: 4217 })).status).toBe(400);
    expect((await lease(f.hubUrl, alice.runtimeKey, { operation: 'push', targetRepositoryId: 4217, verb: 'read' })).status).toBe(400);
    expect(await auditOf(f.store, 'secret_read')).toHaveLength(1);
  });

  it('GET /api/v1/me/gitlab-reads lists only the caller\'s read leases, newest first, with a cursor', async () => {
    const f = await fx(storeKind);
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    await lease(f.hubUrl, alice.runtimeKey, { operation: 'read', targetRepositoryId: 1, verb: 'resolve' });
    await lease(f.hubUrl, alice.runtimeKey, { operation: 'push', projectId: 'proj-1', ref: 'work/alice/x' });
    await lease(f.hubUrl, bob.runtimeKey, { operation: 'read', targetRepositoryId: 9, verb: 'tree' });
    await lease(f.hubUrl, alice.runtimeKey, { operation: 'read', targetRepositoryPath: 'eng/infery-ui', verb: 'tree', ref: 'main', projectId: 'proj-2', runId: 'run-7' });
    await lease(f.hubUrl, alice.runtimeKey, { operation: 'read', targetRepositoryId: 3, verb: 'mr' });

    const first = await fetch(`${f.hubUrl}/api/v1/me/gitlab-reads?limit=2`, { headers: bearer(alice.controlKey) });
    expect(first.status).toBe(200);
    const page1 = (await first.json()) as ReadsBody;
    expect(page1.items.map((row) => [row.verb, row.repository])).toEqual([
      ['mr', { id: 3, pathWithNamespace: null }],
      ['tree', { id: null, pathWithNamespace: 'eng/infery-ui' }],
    ]);
    expect(page1.items[1]).toMatchObject({ ref: 'main', odProjectId: 'proj-2', runId: 'run-7' });
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = (await (await fetch(`${f.hubUrl}/api/v1/me/gitlab-reads?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`, { headers: bearer(alice.controlKey) })).json()) as ReadsBody;
    expect(page2.items.map((row) => [row.verb, row.repository.id])).toEqual([['resolve', 1]]);
    expect(page2.nextCursor).toBeNull();

    // Never another user's rows, never a token, never a non-read lease.
    const raw = JSON.stringify([page1, page2]);
    expect(raw).not.toContain('"push"');
    expect(raw).not.toContain('tails');

    const bobs = (await (await fetch(`${f.hubUrl}/api/v1/me/gitlab-reads`, { headers: bearer(bob.controlKey) })).json()) as ReadsBody;
    expect(bobs.items.map((row) => row.repository.id)).toEqual([9]);

    expect((await fetch(`${f.hubUrl}/api/v1/me/gitlab-reads?limit=0`, { headers: bearer(alice.controlKey) })).status).toBe(400);
    expect((await fetch(`${f.hubUrl}/api/v1/me/gitlab-reads?cursor=abc`, { headers: bearer(alice.controlKey) })).status).toBe(400);
    expect((await fetch(`${f.hubUrl}/api/v1/me/gitlab-reads`)).status).toBe(401);
  });
});
