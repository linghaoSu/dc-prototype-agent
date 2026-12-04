// @vitest-environment node

// F15 §8 E1–E5 + F15c T5/T6/T9 — user-owned agent login files on a multi-user daemon (strict
// policy, OD_LOGIN_FILES=on) against a real tools-dev daemon, the fake hub's
// credential-file endpoints, and the `codex` fake CLI with the F15 canary:
//   E1 `od auth push codex` → hub row; GET /api/user/settings lists it.
//   E2 run as that user with no CODEX_API_KEY → succeeded; one reveal with
//      purpose.kind run + runId; credential_source has loginFiles.
//   E3 OD_MOCKS_ROTATE_AUTH=1 → one write-back, fake row revision 2 updatedBy
//      run; the next run materializes revision 2.
//   E4 loginFileConflictNext → 409, run still succeeded, diagnostic conflict.
//   E5 user B runs codex → LOGIN_MISSING:codex, zero reveals of A's files, no
//      SSE frame carries the token.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { readRunEvents, startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const execFileAsync = promisify(execFile);
const WORKSPACE_ID = 'ws-login-files';
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada', role: 'owner' as const, userId: 'user-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob', role: 'member' as const, userId: 'user-b', email: 'bob@example.test' };
const ENC_KEY = '33'.repeat(32);
const TOKEN = 'eyJ-secret-token-ALPHA-' + 'q'.repeat(24);
const CODEX_AUTH = JSON.stringify({ tokens: { access_token: TOKEN, refresh_token: 'rt-1' }, last_refresh: '2026-09-01T00:00:00Z' });
const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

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

type Dump = { file: string; agent: string; argv: string[]; env: Record<string, string> };
async function readDumps(dir: string): Promise<Dump[]> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return Promise.all(names.filter((n) => n.startsWith('codex-login')).sort().map(async (n) => ({
    ...JSON.parse(await readFile(join(dir, n), 'utf8')) as Omit<Dump, 'file'>,
    file: n,
  })));
}

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-login-files-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Login files workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

function multiUserDaemonEnv(webPort: number, dumpDir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const webOrigin = `http://127.0.0.1:${webPort}`;
  hub.allowRedirectOrigin(webOrigin);
  return {
    OD_MULTI_USER: '1',
    OD_HUB_URL: hub.url,
    OD_PUBLIC_ORIGIN: webOrigin,
    OD_ALLOWED_ORIGINS: webOrigin,
    OD_SESSION_ENC_KEY: ENC_KEY,
    OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
    OD_PRINCIPAL_CACHE_MS: '1000',
    OD_LOGIN_FILES: 'on',
    OD_MOCKS_ENV_DUMP_DIR: dumpDir,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_API_TOKEN: undefined,
    OD_DISABLE_API_AUTH: undefined,
    ...extra,
  };
}

describe('multi-user login files (F15)', () => {
  test('[P1] E1–E5 + F15c: push, run/test from login, write-back, conflict, owner-only', async () => {
    const suite = await createSmokeSuite('auth-multi-user-login-files');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    await mkdir(dumpDir, { recursive: true });
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    const laptopCodexHome = join(suite.scratchDir, 'laptop-codex-home');
    await mkdir(laptopCodexHome, { recursive: true });
    await writeFile(join(laptopCodexHome, 'auth.json'), CODEX_AUTH);
    const cli = join(e2eWorkspaceRoot(), 'apps', 'daemon', 'dist', 'cli.js');

    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const issued = hub.keysIssued();
      const keysA = issued.find((k) => k.memberId === MEMBER_A.memberId)!;
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersA = { cookie: a.jar.header(), origin: publicOrigin };
      const headersB = { cookie: b.jar.header(), origin: publicOrigin };

      const putConfig = await a.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT',
        headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);

      // E1. `od auth push codex` from A's "laptop" through the daemon passthrough.
      const push = await execFileAsync(process.execPath, [cli, 'auth', 'push', 'codex', '--json'], {
        env: { ...process.env, OD_DAEMON_URL: webUrl, OD_CONTROL_KEY: keysA.controlKey, CODEX_HOME: laptopCodexHome, OD_CONTROL_KEY_FILE: undefined, OD_AUTH_PROFILE: undefined },
      });
      const pushed = JSON.parse(push.stdout) as { ok: boolean; files: Array<{ agent: string; fileKey: string; revision: number; fingerprintTail: string }> };
      expect(pushed.ok).toBe(true);
      expect(pushed.files[0]).toMatchObject({ agent: 'codex', fileKey: 'auth.json', revision: 1, fingerprintTail: sha(CODEX_AUTH).slice(-4) });
      expect(push.stdout).not.toContain(TOKEN);
      expect(push.stdout).not.toContain(laptopCodexHome);
      const rowsA = hub.core.credentialFilesFor(MEMBER_A.memberId);
      expect(rowsA.get('codex/auth.json')).toMatchObject({ value: CODEX_AUTH, revision: 1, updatedBy: 'control' });
      const settingsA = await json(await a.jar.fetch(new URL('/api/user/settings', webUrl), { headers: headersA }));
      expect(settingsA.credentialFiles).toHaveLength(1);
      expect(settingsA.credentialFiles[0]).toMatchObject({ agent: 'codex', fileKey: 'auth.json', method: 'oauth_file', revision: 1, updatedBy: 'control' });
      expect(JSON.stringify(settingsA)).not.toContain(TOKEN);

      const createProject = async (jar: typeof a.jar, name: string) => {
        const resp = await jar.fetch(new URL('/api/projects', webUrl), {
          method: 'POST',
          headers: sameOrigin,
          body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null }),
        });
        expect(resp.status, await resp.clone().text()).toBe(200);
        return (await json(resp)) as { conversationId: string; project: { id: string } };
      };
      const runFor = async (headers: Record<string, string>, project: { conversationId: string; project: { id: string } }, tag: string, rotate = '') => startRun(webUrl, {
        agentId: 'codex',
        assistantMessageId: `assistant-${tag}`,
        clientRequestId: `req-${tag}`,
        conversationId: project.conversationId,
        designSystemId: null,
        message: `Run the F15 login file canary ${tag}${rotate ? ` rotate=${rotate}` : ''}`,
        model: 'default',
        projectId: project.project.id,
        skillId: null,
      }, headers);

      // E2. No CODEX_API_KEY anywhere; the login file satisfies strict.
      const projectA = await createProject(a.jar, 'A project');
      const run1 = await runFor(headersA, projectA, `e2-${Date.now()}`);
      const terminal1 = await waitForRunTerminal(webUrl, run1.runId, { headers: headersA, timeoutMs: 90_000 });
      expect(terminal1.status, JSON.stringify(terminal1)).toBe('succeeded');
      const subjectFile = join(suite.dataDir, 'users', MEMBER_A.userId, 'codex', 'auth.json');
      expect(await readFile(subjectFile, 'utf8')).toBe(CODEX_AUTH);
      const dumps1 = await readDumps(dumpDir);
      expect(dumps1).toHaveLength(1);
      expect(dumps1[0]!.env.CODEX_API_KEY).toBeUndefined();
      expect(dumps1[0]!.env.OPENAI_API_KEY).toBeUndefined();
      expect(dumps1[0]!.env.CODEX_HOME).toBe(join(suite.dataDir, 'users', MEMBER_A.userId, 'codex'));
      expect(dumps1[0]!.env.XDG_DATA_HOME).toBe(join(suite.dataDir, 'users', MEMBER_A.userId, 'home', '.local', 'share'));
      const reveals1 = hub.core.credentialFileRevealsFor(MEMBER_A.memberId);
      expect(reveals1).toHaveLength(1);
      expect(reveals1[0]!.authorizationKeyTail).toBe(keysA.runtimeKey.slice(-4));
      expect(reveals1[0]!.credentialFileAgent).toBe('codex');
      expect(reveals1[0]!.purpose).toMatchObject({ kind: 'run', runId: run1.runId, agentId: 'codex' });
      const events1 = sseEvents(await readRunEvents(webUrl, run1.runId, { headers: headersA }));
      const source1 = events1.find((e) => e.event === 'diagnostic' && e.data?.type === 'credential_source');
      expect(source1?.data).toMatchObject({ policy: 'strict', source: 'hub', hubNames: [], loginFiles: ['codex/auth.json'] });
      const text1 = JSON.stringify(events1);
      expect(text1).not.toContain(TOKEN);
      expect(text1).not.toContain(sha(CODEX_AUTH));
      expect(text1).toContain(`tail=${sha(CODEX_AUTH).slice(-4)}`);
      // Unchanged file → no write-back diagnostic.
      expect(events1.some((e) => e.event === 'diagnostic' && e.data?.type === 'login_writeback')).toBe(false);
      expect(hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId)).toHaveLength(0);

      // E3. The CLI rotates the file → exactly one CAS write-back; the row is revision 2 by run.
      const rotatedProject = await createProject(a.jar, 'A rotate');
      // Rotation is signalled through the run's own prompt (`rotate=1`), which only the fake CLI reads.
      const run2 = await runFor(headersA, rotatedProject, `e3-${Date.now()}`, '1');
      const terminal2 = await waitForRunTerminal(webUrl, run2.runId, { headers: headersA, timeoutMs: 90_000 });
      expect(terminal2.status, JSON.stringify(terminal2)).toBe('succeeded');
      const writeBackDeadline = Date.now() + 15_000;
      while (hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId).length === 0 && Date.now() < writeBackDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      const writeBacks = hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId);
      expect(writeBacks).toHaveLength(1);
      expect(writeBacks[0]).toMatchObject({ credentialFileAgent: 'codex', credentialFileKey: 'auth.json', credentialFileExpectedRevision: 1, credentialFileOutcome: 'ok' });
      expect(writeBacks[0]!.purpose).toMatchObject({ kind: 'run', runId: run2.runId });
      const rotatedRow = hub.core.credentialFilesFor(MEMBER_A.memberId).get('codex/auth.json')!;
      expect(rotatedRow).toMatchObject({ revision: 2, updatedBy: 'run' });
      expect(rotatedRow.value).not.toBe(CODEX_AUTH);
      expect(rotatedRow.value).toContain('-rotated-');
      expect(await readFile(subjectFile, 'utf8')).toBe(rotatedRow.value);
      const events2 = sseEvents(await readRunEvents(webUrl, run2.runId, { headers: headersA }));
      expect(events2.find((e) => e.event === 'diagnostic' && e.data?.type === 'login_writeback')?.data).toMatchObject({ agent: 'codex', fileKey: 'auth.json', outcome: 'ok' });
      expect(JSON.stringify(events2)).not.toContain('-rotated-');

      // A second run materializes revision 2 (the rotated bytes), so the canary sees the new tail.
      const run2b = await runFor(headersA, rotatedProject, `e3b-${Date.now()}`);
      expect((await waitForRunTerminal(webUrl, run2b.runId, { headers: headersA, timeoutMs: 90_000 })).status).toBe('succeeded');
      const events2b = sseEvents(await readRunEvents(webUrl, run2b.runId, { headers: headersA }));
      expect(JSON.stringify(events2b)).toContain(`tail=${sha(rotatedRow.value).slice(-4)}`);
      expect(hub.core.credentialFileRevealsFor(MEMBER_A.memberId)).toHaveLength(3);

      // E4. Hub says 409 on the next write-back: run still succeeded, diagnostic `conflict`, hub row untouched.
      const before = hub.core.credentialFilesFor(MEMBER_A.memberId).get('codex/auth.json')!;
      hub.core.store.loginFileConflictNext.add(MEMBER_A.memberId);
      const run3 = await runFor(headersA, rotatedProject, `e4-${Date.now()}`, '1');
      expect((await waitForRunTerminal(webUrl, run3.runId, { headers: headersA, timeoutMs: 90_000 })).status).toBe('succeeded');
      const conflictDeadline = Date.now() + 15_000;
      while (hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId).length < 3 && Date.now() < conflictDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      const allWriteBacks = hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId);
      const conflict = allWriteBacks.find((w) => w.credentialFileOutcome === 'conflict');
      expect(conflict, JSON.stringify(allWriteBacks)).toBeDefined();
      expect(hub.core.credentialFilesFor(MEMBER_A.memberId).get('codex/auth.json')).toEqual(before);
      const events3 = sseEvents(await readRunEvents(webUrl, run3.runId, { headers: headersA }));
      expect(events3.find((e) => e.event === 'diagnostic' && e.data?.type === 'login_writeback')?.data).toMatchObject({ outcome: 'conflict' });
      const status3 = await json(await a.jar.fetch(new URL(`/api/runs/${run3.runId}`, webUrl)));
      expect(status3.status).toBe('succeeded');

      // E5. User B has no login and no key → LOGIN_MISSING:codex; A's files never revealed for B.
      const revealsABefore = hub.core.credentialFileRevealsFor(MEMBER_A.memberId).length;
      const projectB = await createProject(b.jar, 'B project');
      const runB = await runFor(headersB, projectB, `e5-${Date.now()}`);
      const terminalB = await waitForRunTerminal(webUrl, runB.runId, { headers: headersB, timeoutMs: 90_000 });
      expect(terminalB.status).toBe('failed');
      const statusB = await json(await b.jar.fetch(new URL(`/api/runs/${runB.runId}`, webUrl)));
      expect(statusB.errorCode).toBe('LOGIN_MISSING:codex');
      expect(statusB.credentialSource).toBe('none');
      expect(hub.core.credentialFileRevealsFor(MEMBER_A.memberId)).toHaveLength(revealsABefore);
      const revealsB = hub.core.credentialFileRevealsFor(MEMBER_B.memberId);
      expect(revealsB).toHaveLength(1);
      expect(revealsB[0]!.memberId).toBe(MEMBER_B.memberId);
      const eventsB = sseEvents(await readRunEvents(webUrl, runB.runId, { headers: headersB }));
      expect(JSON.stringify(eventsB)).not.toContain(TOKEN);
      expect(JSON.stringify(eventsB)).toContain('LOGIN_MISSING:codex');
      expect((await readDumps(dumpDir)).length).toBe(4);
      // The daemon never wrote A's file into B's tree and nothing landed in the projection.
      await expect(readFile(join(suite.dataDir, 'users', MEMBER_B.userId, 'codex', 'auth.json'), 'utf8')).rejects.toBeDefined();
      await expect(readFile(join(suite.dataDir, 'users', MEMBER_A.userId, 'od-data', 'codex', 'auth.json'), 'utf8')).rejects.toBeDefined();

      // F15c: Settings Test connection resolves and materializes the same
      // login file, then proves it with the smoke child in A's subject. It
      // neither extracts an API key nor writes a refreshed file back.
      const testRevealsBefore = hub.core.credentialFileRevealsFor(MEMBER_A.memberId).length;
      const testWriteBacksBefore = hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId).length;
      const testDumpsBefore = await readDumps(dumpDir);
      const connectionResponse = await a.jar.fetch(new URL('/api/test/connection', webUrl), {
        method: 'POST',
        headers: sameOrigin,
        body: JSON.stringify({ mode: 'agent', agentId: 'codex', model: 'default', agentCliEnv: {} }),
      });
      expect(connectionResponse.status, await connectionResponse.clone().text()).toBe(200);
      const connectionBody = await json(connectionResponse);
      expect(connectionBody).toMatchObject({ ok: true, kind: 'success', agentName: 'Codex CLI' });
      expect(JSON.stringify(connectionBody)).not.toContain(TOKEN);
      expect(JSON.stringify(connectionBody)).not.toContain(sha(CODEX_AUTH));
      const connectionReveals = hub.core.credentialFileRevealsFor(MEMBER_A.memberId);
      expect(connectionReveals).toHaveLength(testRevealsBefore + 1);
      expect(connectionReveals.at(-1)?.purpose).toMatchObject({ kind: 'run', agentId: 'codex' });
      expect(connectionReveals.at(-1)?.purpose?.runId).toMatch(/^conn-test-/);
      expect(hub.core.credentialFileWriteBacksFor(MEMBER_A.memberId)).toHaveLength(testWriteBacksBefore);
      const testDumpsAfter = await readDumps(dumpDir);
      expect(testDumpsAfter).toHaveLength(testDumpsBefore.length + 1);
      const connectionDump = testDumpsAfter.find((dump) => dump.file.includes('login-connection'));
      expect(connectionDump?.env.CODEX_API_KEY).toBeUndefined();
      expect(connectionDump?.env.OPENAI_API_KEY).toBeUndefined();
      expect(connectionDump?.env.CODEX_HOME).toBe(join(suite.dataDir, 'users', MEMBER_A.userId, 'codex'));

      const missingConnectionResponse = await b.jar.fetch(new URL('/api/test/connection', webUrl), {
        method: 'POST',
        headers: sameOrigin,
        body: JSON.stringify({ mode: 'agent', agentId: 'codex', model: 'default', agentCliEnv: {} }),
      });
      expect(missingConnectionResponse.status).toBe(424);
      await expect(json(missingConnectionResponse)).resolves.toMatchObject({
        error: {
          code: 'LOGIN_MISSING',
          names: ['codex'],
        },
      });

      // `od auth files list|rm` round-trip through the same passthrough.
      const list = await execFileAsync(process.execPath, [cli, 'auth', 'files', 'list', '--json'], { env: { ...process.env, OD_DAEMON_URL: webUrl, OD_CONTROL_KEY: keysA.controlKey, OD_CONTROL_KEY_FILE: undefined, OD_AUTH_PROFILE: undefined } });
      expect(JSON.parse(list.stdout).credentialFiles).toHaveLength(1);
      await execFileAsync(process.execPath, [cli, 'auth', 'files', 'rm', 'codex'], { env: { ...process.env, OD_DAEMON_URL: webUrl, OD_CONTROL_KEY: keysA.controlKey, OD_CONTROL_KEY_FILE: undefined, OD_AUTH_PROFILE: undefined } });
      expect(hub.core.credentialFilesFor(MEMBER_A.memberId).size).toBe(0);

      await suite.report.json('multi-user-login-files/hub-request-log.json', hub.requestLog.map((r) => ({ ...r, purpose: r.purpose ?? null })));
    }, {
      env: (ports) => multiUserDaemonEnv(ports.webPort, dumpDir),
    });
  }, 360_000);
});
