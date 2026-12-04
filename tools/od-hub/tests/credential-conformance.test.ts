import { afterEach, describe, expect, it } from 'vitest';

import { ALICE, BOB, loginViaHttp, startGitLabHub, type GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * The e2e fake collaboration hub mirrors this hub's credential scopes. Both
 * run ONE set of assertions — `checkCredentialRouteConformance` in
 * e2e/lib/collab-hub-core/credential-conformance.ts (the fake runs it as the
 * `http.credentials.route` conformance step) — so a wire change here that the
 * fake does not follow fails one side. The module is loaded by URL because it
 * sits outside this project's TypeScript root; it has no imports of its own.
 */
type CredentialConformance = {
  checkCredentialRouteConformance: (
    target: {
      hubUrl: string;
      workspaceId: string;
      owner: { controlKey: string };
      member: { controlKey: string; role: 'owner' | 'admin' | 'member' };
      ownerRuntimeKey: string;
      runId: string;
      timeoutMs: number;
    },
    ok: (condition: unknown, detail: string) => void,
  ) => Promise<void>;
};

const SHARED = new URL('../../../e2e/lib/collab-hub-core/credential-conformance.ts', import.meta.url).href;

describe.each([['sqlite'], ['memory']] as const)('credential scopes match the e2e fake hub contract (%s)', (storeKind) => {
  const fixtures: GitLabHubFixture[] = [];
  afterEach(async () => {
    for (const f of fixtures.splice(0)) await f.close();
  });

  it('passes the shared http.credentials.route conformance', async () => {
    const f = await startGitLabHub({ store: storeKind });
    fixtures.push(f);
    const alice = await loginViaHttp(f, ALICE.id);
    const bob = await loginViaHttp(f, BOB.id);
    // Populate the membership mirror (Alice owner, Bob developer of g1000).
    for (const key of [alice.controlKey, bob.controlKey]) {
      expect((await fetch(`${f.hubUrl}/api/v1/workspaces?fresh=required`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(200);
    }
    const { checkCredentialRouteConformance } = (await import(SHARED)) as CredentialConformance;
    await checkCredentialRouteConformance({
      hubUrl: f.hubUrl,
      workspaceId: 'g1000',
      owner: { controlKey: alice.controlKey },
      member: { controlKey: bob.controlKey, role: 'member' },
      ownerRuntimeKey: alice.runtimeKey,
      runId: `real-${storeKind}`,
      timeoutMs: 10_000,
    }, (condition, detail) => {
      if (!condition) throw new Error(`[http.credentials.route] ${detail}`);
    });
  });
});
