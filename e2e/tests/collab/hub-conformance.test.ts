// @vitest-environment node

// Hub contract conformance, run in-process against the fake collaboration hub.
//
// The suite drives the fake hub through its direct Native Hub command adapter,
// exercising the same in-process contract consumed by the daemon without a
// compatibility CLI shim.

import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  createNativeHubCommandInvoker,
  runHubConformance,
} from '@/collab-hub-core/conformance';
import { pkceChallenge } from '@/collab-hub-core/index';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { createSmokeSuite, type SmokeSuite } from '@/vitest/suite';

const WORKSPACE_ID = 'ws-conformance';
const OWNER = {
  controlKey: 'conformance-owner-key',
  memberId: 'mem-conformance-owner',
  name: 'Conformance Owner',
  role: 'owner' as const,
};
const MEMBER = {
  controlKey: 'conformance-member-key',
  memberId: 'mem-conformance-member',
  name: 'Conformance Member',
  role: 'member' as const,
};

/** Every conformance step, in the order `runHubConformance` executes them. */
const ALL_CHECKS = [
  'http.workspaces.directory',
  'http.events.ready',
  'http.sync-digest.shape',
  'command.version',
  'command.media.models',
  'command.run.terminal',
  'command.collab.member',
  'command.collab.comment.seq',
  'command.collab.presence',
  'command.resource.round-trip',
  'command.team-projects.catalog',
  'command.team-projects.pull-receipt',
  // F14a: `/me.gitlab` shape (a hub without GitLab may omit the key; still one step).
  'http.me.gitlab.shape',
  // F14b: workspace merge policy CAS + eligible groups floor (no key kind needed).
  'http.workspaces.settings.cas',
  'http.me.gitlab.groups.floor',
  'http.sync-digest.moves',
  'command.team-projects.remove',
];
// F11ab/F11c + F14b lease steps: asserted only when the target hands over an odr_ runtime key.
const ALL_CHECKS_WITH_SECRETS = [
  ...ALL_CHECKS.slice(0, ALL_CHECKS.indexOf('http.workspaces.settings.cas')),
  'http.me.settings-secrets.status-codes',
  'http.workspaces.settings.cas',
  'http.me.gitlab.groups.floor',
  'http.reveal.gitlab.reserved-name',
  'http.reveal.gitlab.shape',
  // P1: credentials, bindings, route preview / reveal, audit, revoked-running.
  'http.credentials.route',
  ...ALL_CHECKS.slice(ALL_CHECKS.indexOf('http.sync-digest.moves')),
];

let hub: FakeCollabHub | null = null;

afterEach(async () => {
  await hub?.close();
  hub = null;
});

/** Run one witness inside a smoke suite so the report and scratch lifecycle follow e2e/AGENTS.md. */
async function withSuite(name: string, run: (suite: SmokeSuite) => Promise<void>): Promise<void> {
  const suite = await createSmokeSuite(name);
  let success = false;
  let error: unknown;
  try {
    await run(suite);
    success = true;
  } catch (caught) {
    error = caught;
    throw caught;
  } finally {
    await suite.finalize({ error, success });
  }
}

describe('collab hub conformance (fake hub)', () => {
  test('[P1] fake hub satisfies the daemon contract through the Native Hub command adapter', async () => {
    await withSuite('collab-hub-conformance', async (suite) => {
      hub = await startFakeCollabHub({
        root: suite.scratchDir,
        workspaceId: WORKSPACE_ID,
        workspaceName: 'Conformance workspace',
        clients: [OWNER, MEMBER],
        strictAuthorityEvents: true,
      });
      const ownerPair = hub.issueKeyPair(OWNER.memberId);

      const report = await runHubConformance({
        hubUrl: hub.url,
        workspaceId: WORKSPACE_ID,
        owner: OWNER,
        member: MEMBER,
        scratchDir: join(suite.scratchDir, 'conformance'),
        runCommand: createNativeHubCommandInvoker(hub.url),
        ownerRuntimeKey: ownerPair.runtimeKey,
      });
      await suite.report.json('conformance.json', report);

      expect(report.passed).toEqual(ALL_CHECKS_WITH_SECRETS);
    });
  }, 60_000);

  test('[P2] presence leases expire at the configured TTL', async () => {
    await withSuite('collab-hub-conformance-ttl', async (suite) => {
      const presenceTtlMs = 400;
      hub = await startFakeCollabHub({
        root: suite.scratchDir,
        workspaceId: WORKSPACE_ID,
        workspaceName: 'Conformance TTL workspace',
        clients: [OWNER, MEMBER],
        presenceTtlMs,
      });

      const report = await runHubConformance({
        hubUrl: hub.url,
        workspaceId: WORKSPACE_ID,
        owner: OWNER,
        member: MEMBER,
        scratchDir: join(suite.scratchDir, 'conformance'),
        presenceTtlMs,
        runCommand: createNativeHubCommandInvoker(hub.url),
      });
      await suite.report.json('conformance.json', report);

      expect(report.passed).toEqual(ALL_CHECKS);
      // The sweep that evicted the expired lease must announce itself so
      // subscribers refresh their viewer lists.
      const presenceProjectId = hub.eventLog.find((event) =>
        event.type === 'presence-changed' && event.projectId?.endsWith('-presence'))?.projectId;
      expect(presenceProjectId).toBeDefined();
      const presenceEvents = hub.eventLog.filter((event) =>
        event.type === 'presence-changed' && event.projectId === presenceProjectId);
      // join, TTL eviction, re-join, leave
      expect(presenceEvents).toHaveLength(4);
    });
  }, 30_000);

  test('[P2] removing a member emits members-changed then access-revoked and 403s later commands', async () => {
    await withSuite('collab-hub-conformance-revoke', async (suite) => {
      hub = await startFakeCollabHub({
        root: suite.scratchDir,
        workspaceId: WORKSPACE_ID,
        workspaceName: 'Conformance revoke workspace',
        clients: [OWNER, MEMBER],
      });
      const before = await syncDigest(hub.url, OWNER.controlKey);

      const controller = new AbortController();
      const response = await fetch(new URL('/api/v1/collab/events', hub.url), {
        headers: {
          authorization: `Bearer ${MEMBER.controlKey}`,
          accept: 'text/event-stream',
          'x-design-loom-workspace-id': WORKSPACE_ID,
        },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const framesPromise = readAllFrames(response);
      await waitFor(() => hub!.eventSubscriberCount(MEMBER.memberId) === 1);

      hub.removeMember(MEMBER.memberId);

      const frames = await framesPromise;
      const names = frames.map((frame) => frame.event);
      expect(names[0]).toBe('ready');
      expect(names.at(-1)).toBe('access-revoked');
      const workspaceEvents = frames
        .filter((frame) => frame.event === 'workspace-event')
        .map((frame) => JSON.parse(frame.data) as Record<string, unknown>);
      expect(workspaceEvents).toEqual([
        { type: 'workspace-context-changed', workspaceId: WORKSPACE_ID },
        {
          type: 'workspace-members-changed',
          workspaceId: WORKSPACE_ID,
          memberId: MEMBER.memberId,
          memberChange: 'removed',
        },
      ]);
      expect(hub.eventSubscriberCount(MEMBER.memberId)).toBe(0);

      const run = createNativeHubCommandInvoker(hub.url);
      const result = await run({
        args: ['collab', 'member', 'list'],
        controlKey: MEMBER.controlKey,
        workspaceId: WORKSPACE_ID,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('workspace_membership_removed');

      const revoked = await fetch(new URL('/api/v1/collab/sync-digest', hub.url), {
        headers: {
          authorization: `Bearer ${MEMBER.controlKey}`,
          'x-design-loom-workspace-id': WORKSPACE_ID,
        },
      });
      expect(revoked.status).toBe(403);

      const after = await syncDigest(hub.url, OWNER.controlKey);
      expect(after.membersToken).not.toBe(before.membersToken);
      expect(after.contextToken).not.toBe(before.contextToken);
      expect(after.catalogToken).toBe(before.catalogToken);
      controller.abort();
    });
  }, 20_000);

  test('[P1] browser-login endpoints track the F10b wire contract (authorize / exchange / me / revoke)', async () => {
    await withSuite('collab-hub-conformance-browser-login', async (suite) => {
      const daemonOrigin = 'http://127.0.0.1:17456';
      hub = await startFakeCollabHub({
        root: suite.scratchDir,
        workspaceId: WORKSPACE_ID,
        workspaceName: 'Conformance login workspace',
        clients: [OWNER, MEMBER],
        auth: { allowedRedirectOrigins: [daemonOrigin] },
      });
      const redirectUri = `${daemonOrigin}/api/auth/callback`;
      const verifier = 'v'.repeat(43);
      const challenge = pkceChallenge(verifier);
      const state = 's'.repeat(43);
      const authorize = (params: Record<string, string>) => {
        const url = new URL('/console/oauth/authorize', hub!.url);
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
        return fetch(url, { redirect: 'manual' });
      };
      const jsonOf = async (r: Response) => JSON.parse(await r.text()) as { error?: string };

      // healthz is open.
      expect((await fetch(new URL('/healthz', hub.url))).status).toBe(200);

      // §3.1 authorize validation order.
      const notAllowed = await authorize({ redirect_uri: 'https://evil.example/cb', state, code_challenge: challenge, code_challenge_method: 'S256' });
      expect(notAllowed.status).toBe(403);
      expect((await jsonOf(notAllowed)).error).toBe('redirect_not_allowed');
      const badRedirect = await authorize({ redirect_uri: `${redirectUri}?x=1`, state, code_challenge: challenge });
      expect(badRedirect.status).toBe(400);
      expect((await jsonOf(badRedirect)).error).toBe('invalid_request');
      const badState = await authorize({ redirect_uri: redirectUri, state: 'has space', code_challenge: challenge });
      expect((await jsonOf(badState)).error).toBe('invalid_state');
      const badChallenge = await authorize({ redirect_uri: redirectUri, state, code_challenge: 'short' });
      expect((await jsonOf(badChallenge)).error).toBe('invalid_code_challenge');
      const badMethod = await authorize({ redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'plain' });
      expect((await jsonOf(badMethod)).error).toBe('invalid_code_challenge');
      const noIdentity = await authorize({ redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256' });
      expect(noIdentity.status).toBe(403);

      hub.loginAs(OWNER.memberId);
      const ok = await authorize({ redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256' });
      expect(ok.status).toBe(302);
      expect(ok.headers.get('cache-control')).toBe('no-store');
      const location = new URL(ok.headers.get('location')!);
      expect(location.origin + location.pathname).toBe(redirectUri);
      expect(location.searchParams.get('state')).toBe(state);
      const code = location.searchParams.get('code')!;
      expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // §3.3 exchange.
      const exchange = (body: unknown) => fetch(new URL('/api/v1/auth/browser/exchange', hub!.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const malformed = await exchange({ code: 'nope', code_verifier: verifier });
      expect(malformed.status).toBe(400);
      expect((await jsonOf(malformed)).error).toBe('invalid_request');
      const unknownCode = await exchange({ code: 'u'.repeat(43), code_verifier: verifier, redirect_uri: redirectUri });
      expect(unknownCode.status).toBe(400);
      expect((await jsonOf(unknownCode)).error).toBe('invalid_grant');
      const success = await exchange({ code, code_verifier: verifier, redirect_uri: redirectUri });
      expect(success.status).toBe(200);
      const result = JSON.parse(await success.text()) as { controlKey: string; runtimeKey: string; apiUrl: string; linkUrl: string; user: { id: string; email: string } };
      expect(result.controlKey).toMatch(/^odc_/);
      expect(result.runtimeKey).toMatch(/^odr_/);
      expect(result.apiUrl).toBe(hub.url);
      expect(result.linkUrl).toBe(hub.url);
      expect(result.user).toMatchObject({ id: `user-${OWNER.memberId}` });
      const consumed = await exchange({ code, code_verifier: verifier, redirect_uri: redirectUri });
      expect(consumed.status).toBe(410);
      expect((await jsonOf(consumed)).error).toBe('code_consumed');
      expect(hub.keysIssued()).toHaveLength(1);

      // PKCE / redirect mismatch burn the code (first touch) and answer invalid_grant.
      hub.loginAs(OWNER.memberId);
      const second = await authorize({ redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256' });
      const code2 = new URL(second.headers.get('location')!).searchParams.get('code')!;
      const pkceMismatch = await exchange({ code: code2, code_verifier: 'w'.repeat(43), redirect_uri: redirectUri });
      expect(pkceMismatch.status).toBe(400);
      expect((await jsonOf(pkceMismatch)).error).toBe('invalid_grant');
      expect((await exchange({ code: code2, code_verifier: verifier, redirect_uri: redirectUri })).status).toBe(410);

      // §me / revoke.
      const me = (key: string) => fetch(new URL('/api/v1/me', hub!.url), { headers: { authorization: `Bearer ${key}` } });
      const meOk = await me(result.controlKey);
      expect(meOk.status).toBe(200);
      expect((JSON.parse(await meOk.text()) as { user: { id: string } }).user.id).toBe(`user-${OWNER.memberId}`);
      // Either key kind answers /me (tools/od-hub parity; the daemon's run authority reads it with odr_).
      const meRuntime = await me(result.runtimeKey);
      expect(meRuntime.status).toBe(200);
      expect((JSON.parse(await meRuntime.text()) as { user: { id: string } }).user.id).toBe(`user-${OWNER.memberId}`);
      expect((await me('odc_unknown')).status).toBe(401);
      expect((await fetch(new URL('/api/v1/me', hub.url))).status).toBe(401);
      hub.setGitlabUnavailable(true);
      const down = await me(result.controlKey);
      expect(down.status).toBe(503);
      expect((await jsonOf(down)).error).toBe('gitlab_unavailable');
      hub.setGitlabUnavailable(false);
      const revoke = await fetch(new URL('/api/v1/auth/revoke', hub.url), { method: 'POST', headers: { authorization: `Bearer ${result.controlKey}` } });
      expect(revoke.status).toBe(200);
      expect((await me(result.controlKey)).status).toBe(401);
      // Request log carries key tails only.
      const tails = hub.requestLog.filter((e) => e.path === '/api/v1/me').map((e) => e.authorizationKeyTail);
      expect(tails).toContain(result.controlKey.slice(-4));
      expect(JSON.stringify(hub.requestLog)).not.toContain(result.controlKey);
    });
  }, 30_000);
});

async function syncDigest(hubUrl: string, controlKey: string): Promise<Record<string, string>> {
  const response = await fetch(new URL('/api/v1/collab/sync-digest', hubUrl), {
    headers: { authorization: `Bearer ${controlKey}`, 'x-design-loom-workspace-id': WORKSPACE_ID },
  });
  expect(response.status).toBe(200);
  return await response.json() as Record<string, string>;
}

async function readAllFrames(response: Response): Promise<Array<{ event: string; data: string }>> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  return buffer
    .split('\n\n')
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      let event = 'message';
      const data: string[] = [];
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      return { event, data: data.join('\n') };
    });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}
