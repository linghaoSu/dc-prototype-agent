// @vitest-environment node

// F13a — per-user media provider credentials on a multi-user daemon (strict
// policy), against a real tools-dev daemon + web runtime, the fake collab hub's
// per-user secrets + `settings.mediaProviders`, a fake media provider that
// records only key TAILS, and the `codex` fake agent whose prompt branches shell
// the real `od media generate|wait` / `od research search` back at the daemon
// with OD_TOOL_TOKEN.
//
// Invariants (spec §1): M2 strict = hub only, M4 fail closed, M5/M6 keys never
// rest / never reach the child, M8 parity across generate / voices / research /
// X search / `od research search`, plus the names-only `GET /api/media/config`
// and the `PUT /api/media/config` refusal.

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { browserLogin } from '@/vitest/auth-client';
import { listMessages } from '@/vitest/messages';
import { createMockMediaProviderServer, type MockMediaProviderServer } from '@/vitest/mock-media-provider';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { readRunEvents, startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'ws-media-credentials';
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'bob@example.test' };
const SK_A = 'sk-A-hub-media-value-0001';
const SK_B = 'sk-B-hub-media-value-0002';
const SK_SHARED = 'sk-SHARED-media-config-01';
const SK_DAEMON = 'sk-DAEMON-process-env-001';
const SK_A_EL = 'el-A-hub-value-0001-eleven';
const SK_A_TAVILY = 'tv-A-hub-value-0001-tavily';
const SECRET_IMAGE = 'MEDIA_API_KEY:custom-image';

type EnvDump = { agent: string; pid: number; env: Record<string, string> };

async function json(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

function sseEvents(text: string): Array<{ event: string; data: any }> {
  return text.split('\n\n').map((frame) => {
    const event = frame.split('\n').find((line) => line.startsWith('event:'))?.slice('event:'.length).trim() ?? '';
    const dataLine = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).trim()).join('\n');
    let data: any = null;
    try {
      data = dataLine ? JSON.parse(dataLine) : null;
    } catch {
      data = dataLine;
    }
    return { event, data };
  }).filter((entry) => entry.event);
}

async function readDumps(dir: string): Promise<EnvDump[]> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return Promise.all(names.filter((n) => n.endsWith('.json')).sort().map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8')) as EnvDump));
}

/**
 * The fake agent echoes the CLI's final JSON line as `F13A_MEDIA_CANARY {...}`.
 * Only the LATEST assistant message counts — a conversation accumulates one
 * canary per run, and an earlier success must not mask a later refusal.
 */
function canaryPayload(messages: Array<{ role: string; content: string }>, marker: string): any {
  const line = messages
    .filter((m) => m.role === 'assistant' && m.content.includes(marker))
    .map((m) => m.content)
    .reverse()
    .join('\n')
    .split('\n')
    .find((l) => l.includes(marker));
  if (!line) throw new Error(`no ${marker} in assistant messages: ${JSON.stringify(messages.map((m) => m.content))}`);
  const raw = line.slice(line.indexOf(marker) + marker.length).trim();
  const jsonStart = raw.indexOf('{');
  return { prefix: raw.slice(0, jsonStart).trim(), body: JSON.parse(raw.slice(jsonStart)) };
}

let hub: FakeCollabHub;
let provider: MockMediaProviderServer;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-media-credentials-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Media credentials workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
  provider = await createMockMediaProviderServer();
});

afterAll(async () => {
  await provider?.close();
  await hub?.close();
});

describe('multi-user per-user media credentials (F13a strict)', () => {
  test('[E1] hub media key per user, fail closed, names-only config, tool lanes, no key rests or reaches the child', async () => {
    const suite = await createSmokeSuite('auth-multi-user-media-credentials');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    // The tools-dev harness pins `OD_MEDIA_CONFIG_DIR` to the suite data dir.
    const mediaConfigDir = suite.dataDir;
    await mkdir(dumpDir, { recursive: true });
    await mkdir(mediaConfigDir, { recursive: true });
    // Operator-seeded shared file: strict must never read it.
    const sharedFile = join(mediaConfigDir, 'media-config.json');
    const sharedBefore = JSON.stringify({ providers: { 'custom-image': { apiKey: SK_SHARED, baseUrl: provider.baseUrl, model: 'canary-model' } } }, null, 2);
    await writeFile(sharedFile, sharedBefore, 'utf8');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });

    await suite.with.toolsDev(async ({ webUrl, logs: readLogs }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersA = { cookie: a.jar.header(), origin: publicOrigin };
      const headersB = { cookie: b.jar.header(), origin: publicOrigin };

      // Per-user hub state: the agent key (strict needs one to start a run at
      // all), the media keys, and the base URL that points at the fake provider.
      hub.setSecret(MEMBER_A.memberId, 'CODEX_API_KEY', 'sk-A-codex-agent-key-0001');
      hub.setSecret(MEMBER_B.memberId, 'CODEX_API_KEY', 'sk-B-codex-agent-key-0002');
      hub.setSecret(MEMBER_A.memberId, SECRET_IMAGE, SK_A);
      hub.setSecret(MEMBER_B.memberId, SECRET_IMAGE, SK_B);
      hub.setSecret(MEMBER_A.memberId, 'MEDIA_API_KEY:elevenlabs', SK_A_EL);
      hub.setSecret(MEMBER_A.memberId, 'MEDIA_API_KEY:tavily', SK_A_TAVILY);
      // custom-image normalizes `<base>/images/generations`, so the base carries `/v1`.
      const mediaProviders = { 'custom-image': { baseUrl: `${provider.baseUrl}/v1`, model: 'canary-model' }, elevenlabs: { baseUrl: provider.baseUrl }, tavily: { baseUrl: provider.baseUrl } };
      hub.putSettings(MEMBER_A.memberId, { mediaProviders });
      hub.putSettings(MEMBER_B.memberId, { mediaProviders });

      // Agent wiring (fake codex; app-config holds only the bin path).
      const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT',
        headers: sameOrigin,
        body: JSON.stringify({
          agentCliEnv: { codex: fakeAgents.codex.env },
          onboardingCompleted: true,
          telemetry: { artifactManifest: true, content: false, metrics: false },
        }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);

      const createProject = async (jar: typeof a.jar, name: string) => {
        const resp = await jar.fetch(new URL('/api/projects', webUrl), {
          method: 'POST',
          headers: sameOrigin,
          body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null }),
        });
        expect(resp.status, await resp.clone().text()).toBe(200);
        return (await json(resp)) as { conversationId: string; project: { id: string } };
      };
      const runCanary = async (jar: typeof a.jar, headers: Record<string, string>, project: { conversationId: string; project: { id: string } }, message: string, marker: string) => {
        const tag = `${marker}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const run = await startRun(webUrl, {
          agentId: 'codex', assistantMessageId: `assistant-${tag}`, clientRequestId: `req-${tag}`,
          conversationId: project.conversationId, designSystemId: null, message, model: 'default', projectId: project.project.id, reasoning: 'default', skillId: null,
        }, headers);
        const terminal = await waitForRunTerminal(webUrl, run.runId, { headers, timeoutMs: 90_000 });
        expect(terminal.status, JSON.stringify(terminal)).toBe('succeeded');
        const messages = await listMessages(webUrl, project.project.id, project.conversationId, headers);
        void jar;
        return { runId: run.runId, canary: canaryPayload(messages as never, marker) };
      };
      const MEDIA_PROMPT = 'Run the F13a media credential canary. media-model=custom-image';
      const RESEARCH_PROMPT = 'Run the F13a research credential canary.';

      // 1. A and B each generate through `od media generate` inside a run: the
      //    provider saw exactly two image requests with A's and B's tails.
      const projectA = await createProject(a.jar, 'A media project');
      const projectB = await createProject(b.jar, 'B media project');
      provider.reset();
      const runA = await runCanary(a.jar, headersA, projectA, MEDIA_PROMPT, 'F13A_MEDIA_CANARY');
      expect(runA.canary.body.file?.name ?? runA.canary.body.name, JSON.stringify(runA.canary)).toBeTruthy();
      const runB = await runCanary(b.jar, headersB, projectB, MEDIA_PROMPT, 'F13A_MEDIA_CANARY');
      expect(runB.canary.body.file?.name ?? runB.canary.body.name, JSON.stringify(runB.canary)).toBeTruthy();
      const images = provider.imageRequests();
      expect(images).toHaveLength(2);
      expect(images.map((r) => r.authorizationTail).sort()).toEqual([SK_A.slice(-4), SK_B.slice(-4)].sort());
      for (const r of images) {
        expect(r.authorizationTail).not.toBe(SK_SHARED.slice(-4));
        expect(r.authorizationTail).not.toBe(SK_DAEMON.slice(-4));
      }

      // 2. Hub audit: A's reveal names the media secret with purpose media / runId / agentId = caller.
      const revealsA = hub.revealsFor(MEMBER_A.memberId).filter((e) => (e as any).revealNames?.includes(SECRET_IMAGE));
      expect(revealsA.length).toBeGreaterThanOrEqual(1);
      const revealA = revealsA[0]! as any;
      expect(revealA.revealNames).toEqual([SECRET_IMAGE]);
      expect(revealA.purpose?.kind).toBe('media');
      expect(revealA.purpose?.runId).toBe(runA.runId);
      expect(revealA.purpose?.agentId).toBe('media:generate');

      // 3. A's run events carry the names-only media_credential_source diagnostic;
      //    the child's env carries no media key; no value anywhere in the events.
      const eventsA = sseEvents(await readRunEvents(webUrl, runA.runId, { headers: headersA }));
      const mediaSource = eventsA.find((e) => e.event === 'diagnostic' && e.data?.type === 'media_credential_source');
      expect(mediaSource?.data, JSON.stringify(eventsA.filter((e) => e.event === 'diagnostic').map((e) => e.data?.type))).toMatchObject({ origin: 'hub', providerId: 'custom-image', actorUserId: MEMBER_A.userId, policy: 'strict' });
      const eventsText = JSON.stringify(eventsA);
      for (const leak of [SK_A, SK_B, SK_SHARED, SK_DAEMON]) expect(eventsText).not.toContain(leak);
      const dumps = await readDumps(dumpDir);
      expect(dumps.length).toBeGreaterThanOrEqual(2);
      for (const dump of dumps) {
        const serialized = JSON.stringify(dump.env);
        // The run's own agent key is the child's to have; no MEDIA key is.
        expect(dump.env.OD_OPENAI_API_KEY).toBeUndefined();
        expect(dump.env.OD_CUSTOM_IMAGE_API_KEY).toBeUndefined();
        for (const leak of [SK_A, SK_B, SK_SHARED, SK_DAEMON, SK_A_EL, SK_A_TAVILY]) expect(serialized).not.toContain(leak);
        expect(dump.env.OD_TOOL_TOKEN).toBeTruthy();
      }

      // 4. B deletes the secret through the product path (`DELETE /api/user/secrets/:name`,
      //    F12a — this is what drops the daemon's 60 s names cache) → task SECRET_MISSING
      //    with details.name and nextStep add-account-key; the provider was not called again.
      const del = await b.jar.fetch(new URL(`/api/user/secrets/${encodeURIComponent(SECRET_IMAGE)}`, webUrl), { method: 'DELETE', headers: { origin: publicOrigin } });
      expect(del.status, await del.clone().text()).toBe(204);
      const b2 = b;
      const headersB2 = headersB;
      provider.reset();
      const runMissing = await runCanary(b2.jar, headersB2, projectB, MEDIA_PROMPT, 'F13A_MEDIA_CANARY');
      const missingError = runMissing.canary.body.error ?? runMissing.canary.body;
      expect(missingError.code, JSON.stringify(runMissing.canary)).toBe('SECRET_MISSING');
      expect(missingError.details?.name).toBe(SECRET_IMAGE);
      expect(missingError.nextStep).toBe('add-account-key');
      expect(provider.imageRequests()).toHaveLength(0);

      // 5. Hub secrets unavailable → the media task fails HUB_UNAVAILABLE (retryable),
      //    provider not called. Driven through the UI lane: a strict RUN cannot even
      //    start without its own agent-key reveal, so the run-level refusal would
      //    mask the media path this step is about.
      const waitTask = async (jar: typeof a.jar, taskId: string) => {
        let snapshot: any = null;
        for (let i = 0; i < 100; i += 1) {
          const wait = await jar.fetch(new URL(`/api/media/tasks/${taskId}/wait`, webUrl), { method: 'POST', headers: sameOrigin, body: JSON.stringify({ since: 0 }) });
          snapshot = await json(wait);
          if (snapshot?.status === 'done' || snapshot?.status === 'failed') break;
          await new Promise((r) => setTimeout(r, 200));
        }
        return snapshot;
      };
      hub.setSecretsUnavailable(true);
      try {
        const downGen = await a.jar.fetch(new URL(`/api/projects/${projectA.project.id}/media/generate`, webUrl), {
          method: 'POST', headers: sameOrigin,
          body: JSON.stringify({ surface: 'image', model: 'custom-image', prompt: 'hub down canary' }),
        });
        expect(downGen.status, await downGen.clone().text()).toBe(202);
        const downSnapshot = await waitTask(a.jar, (await json(downGen)).taskId);
        expect(downSnapshot?.status, JSON.stringify(downSnapshot)).toBe('failed');
        expect(downSnapshot.error?.code).toBe('HUB_UNAVAILABLE');
        expect(downSnapshot.error?.retryable).toBe(true);
        expect(downSnapshot.error?.nextStep).toBe('retry-later');
      } finally {
        hub.setSecretsUnavailable(false);
      }
      expect(provider.imageRequests()).toHaveLength(0);

      // 6. UI lane as A (cookie) → tail sk-A; OD_API_TOKEN-less service → n/a here; bare
      //    control key → 403 RUNTIME_KEY_REQUIRED.
      provider.reset();
      const uiGen = await a.jar.fetch(new URL(`/api/projects/${projectA.project.id}/media/generate`, webUrl), {
        method: 'POST', headers: sameOrigin,
        body: JSON.stringify({ surface: 'image', model: 'custom-image', prompt: 'ui canary' }),
      });
      expect(uiGen.status, await uiGen.clone().text()).toBe(202);
      const uiTask = await json(uiGen);
      const uiSnapshot = await waitTask(a.jar, uiTask.taskId);
      expect(uiSnapshot?.status, JSON.stringify(uiSnapshot)).toBe('done');
      expect(uiSnapshot.credentialOrigin).toBe('hub');
      expect(provider.imageRequests().map((r) => r.authorizationTail)).toEqual([SK_A.slice(-4)]);
      const bearerGen = await fetch(new URL(`/api/projects/${projectA.project.id}/media/generate`, webUrl), {
        method: 'POST', headers: { authorization: `Bearer ${MEMBER_A.controlKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ surface: 'image', model: 'custom-image', prompt: 'x' }),
      });
      expect(bearerGen.status).toBe(403);
      expect((await json(bearerGen)).error.code).toBe('RUNTIME_KEY_REQUIRED');

      // 7. Request-driven parity as A: voices, research, X search, xAI OAuth.
      provider.reset();
      const voices = await a.jar.fetch(new URL('/api/media/providers/elevenlabs/voices', webUrl), { headers: headersA });
      expect(voices.status, await voices.clone().text()).toBe(200);
      expect((await json(voices)).voices[0]?.voiceId).toBe('voice-canary');
      expect(provider.requests().find((r) => r.path === '/v2/voices')?.xiApiKeyTail).toBe(SK_A_EL.slice(-4));
      const research = await a.jar.fetch(new URL('/api/research/search', webUrl), { method: 'POST', headers: sameOrigin, body: JSON.stringify({ query: 'canary' }) });
      expect(research.status, await research.clone().text()).toBe(200);
      expect(provider.requests().find((r) => r.path === '/search')?.authorizationTail).toBe(SK_A_TAVILY.slice(-4));
      const xSearch = await a.jar.fetch(new URL('/api/xai/search', webUrl), { method: 'POST', headers: sameOrigin, body: JSON.stringify({ query: 'canary' }) });
      expect(xSearch.status).toBe(424);
      const xBody = await json(xSearch);
      expect(xBody.error.code).toBe('SECRET_MISSING');
      expect(xBody.error.details.name).toBe('MEDIA_API_KEY:grok');
      const oauth = await a.jar.fetch(new URL('/api/xai/oauth/start', webUrl), { method: 'POST', headers: sameOrigin, body: '{}' });
      expect(oauth.status).toBe(403);
      expect((await json(oauth)).error.code).toBe('NOT_AVAILABLE_IN_MULTI_USER');

      // 8. `od research search` inside A's run → 200 through the tool bearer;
      //    from an operator shell with a bare control key → RUNTIME_KEY_REQUIRED.
      provider.reset();
      const researchRun = await runCanary(a.jar, headersA, projectA, RESEARCH_PROMPT, 'F13A_RESEARCH_CANARY');
      expect(researchRun.canary.prefix, JSON.stringify(researchRun.canary)).toBe('exit=0');
      expect(researchRun.canary.body.provider).toBe('tavily');
      expect(provider.requests().find((r) => r.path === '/search')?.authorizationTail).toBe(SK_A_TAVILY.slice(-4));
      const operatorResearch = await fetch(new URL('/api/research/search', webUrl), {
        method: 'POST', headers: { authorization: `Bearer ${MEMBER_A.controlKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'canary' }),
      });
      expect(operatorResearch.status).toBe(403);
      expect((await json(operatorResearch)).error.code).toBe('RUNTIME_KEY_REQUIRED');

      // 9. GET /api/media/config: A sees the hub view; B (secret deleted) sees unset; no value.
      const cfgA = await json(await a.jar.fetch(new URL('/api/media/config', webUrl), { headers: headersA }));
      expect(cfgA.policy).toBe('strict');
      expect(cfgA.providers['custom-image']).toMatchObject({ configured: true, source: 'hub', apiKeyTail: '', baseUrl: `${provider.baseUrl}/v1` });
      const cfgB = await json(await b2.jar.fetch(new URL('/api/media/config', webUrl), { headers: headersB2 }));
      expect(cfgB.providers['custom-image'].configured).toBe(false);
      for (const body of [cfgA, cfgB]) expect(JSON.stringify(body)).not.toContain('sk-');
      const putKey = await a.jar.fetch(new URL('/api/media/config', webUrl), { method: 'PUT', headers: sameOrigin, body: JSON.stringify({ providers: { openai: { apiKey: 'sk-x-should-be-refused' } } }) });
      expect(putKey.status).toBe(400);
      expect((await json(putKey)).error.code).toBe('USE_USER_SETTINGS');
      expect(await readFile(sharedFile, 'utf8')).toBe(sharedBefore);
      // baseUrl proxied to the hub `mediaProviders` and visible on the next read.
      const putUrl = await a.jar.fetch(new URL('/api/media/config', webUrl), { method: 'PUT', headers: sameOrigin, body: JSON.stringify({ providers: { openai: { baseUrl: 'https://gw.example/v1' } } }) });
      expect(putUrl.status, await putUrl.clone().text()).toBe(200);
      const cfgA2 = await json(await a.jar.fetch(new URL('/api/media/config', webUrl), { headers: headersA }));
      expect(cfgA2.providers.openai.baseUrl).toBe('https://gw.example/v1');
      expect(await readFile(sharedFile, 'utf8')).toBe(sharedBefore);

      // 11. Daemon log hygiene.
      const logs = await readLogs();
      const combined = Object.values(logs).flatMap((l) => l.lines).join('\n');
      for (const leak of [SK_A, SK_B, SK_A_EL, SK_A_TAVILY]) expect(combined).not.toContain(leak);

      await suite.report.json('multi-user-media-credentials/provider-requests.json', provider.requests());
      await suite.report.json('multi-user-media-credentials/hub-request-log.json', hub.requestLog);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, {
        OD_MOCKS_ENV_DUMP_DIR: dumpDir,
        // A shared key in the daemon env must never reach a child or a provider.
        OD_OPENAI_API_KEY: SK_DAEMON,
        OD_MULTI_USER_ALLOW_PROCESS_KEYS: '1',
        OD_MEDIA_ALLOW_STUBS: undefined,
      }),
    });
  }, 420_000);
});
