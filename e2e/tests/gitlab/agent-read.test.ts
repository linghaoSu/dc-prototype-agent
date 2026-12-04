// @vitest-environment node

// #27 G2 A1 / A2 (specs/current/agent-gitlab-access.md §8.1) — against a real
// tools-dev daemon + web runtime, the fake collab hub (per-user GitLab tokens,
// read lease audit) and the fake GitLab (REST + smart HTTP), with the mock
// `codex` CLI shelling the real `od gitlab read|clone-ro` back at the daemon:
//
// A1: the user names a repository they can read → the daemon resolves it as
//     the user before the run (fact "readable"), the agent reads a file and
//     takes a clone-ro snapshot (no .git), builds from it, each read is a
//     `gitlab_read` run diagnostic and a hub `operation:'read'` lease for the
//     run, nothing ever pushes, and the snapshot is gone once the run ends.
// A2: the user names a repository their GitLab account cannot read → the
//     prompt states it as unreadable, and every read answers "unavailable".
// A4: the agent child's env carries neither the GitLab token nor
//     OD_GIT_CREDENTIAL.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver } from '@/vitest/gitlab';
import { listMessages } from '@/vitest/messages';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { readRunEvents, startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'u4401';
const SCOPE = 'api read_user write_repository openid profile email';
const MEMBER_U = { controlKey: 'odc_' + 'g'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: WORKSPACE_ID, gitlab: { id: 4401, username: 'ursula', scope: SCOPE, groups: [] } };
const APP_SOURCE = 'export const App = () => <main className="infery-shell">Example</main>;';
const THEME = ':root { --infery-brand: #0a7cff; }';

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function sseEvents(text: string): Array<{ event: string; data: any }> {
  return text.split('\n\n').map((frame) => {
    const event = frame.split('\n').find((line) => line.startsWith('event:'))?.slice('event:'.length).trim() ?? '';
    const dataLine = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice('data:'.length).trim()).join('\n');
    let data: any = null;
    try { data = dataLine ? JSON.parse(dataLine) : null; } catch { data = dataLine; }
    return { event, data };
  }).filter((entry) => entry.event);
}

function canary(messages: Array<{ role: string; content: string }>): any {
  const line = messages.filter((m) => m.role === 'assistant').map((m) => m.content).reverse().join('\n').split('\n').find((l) => l.includes('G2_GITLAB_CANARY '));
  if (!line) throw new Error(`no canary in ${JSON.stringify(messages.map((m) => m.content))}`);
  return JSON.parse(line.slice(line.indexOf('{')));
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-agent-read-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4401, username: 'ursula' }]) });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Ursula (personal)',
    clients: [MEMBER_U],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
  await gitlab.createProject({ pathWithNamespace: 'fe-engineering/infery-ui', seed: { 'src/App.tsx': `${APP_SOURCE}\n`, 'src/theme.css': `${THEME}\n`, 'README.md': '# infery-ui\n' } });
  await gitlab.createProject({ pathWithNamespace: 'secret/hidden', seed: { 'src/App.tsx': 'secret\n' }, members: [{ memberId: 'mem-u', accessLevel: 0 }] });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

describe.skipIf(!gitAvailable())('agent reads other GitLab repositories as the user (#27 G2)', () => {
  test('[A1] readable reference → fact, od gitlab read + clone-ro, diagnostics, read leases, no push, snapshot gone; [A2] unreadable → fact and refusals; [A4] no token in the child', async () => {
    const suite = await createSmokeSuite('gitlab-agent-read');
    const dumpDir = join(suite.scratchDir, 'env-dumps');
    await mkdir(dumpDir, { recursive: true });
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl, logs: readLogs }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headers = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json' };
      const putConfig = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-read-0001');
      const token = hub.gitlabTokenFor(MEMBER_U.memberId);

      const created = await u.jar.fetch(new URL('/api/projects', webUrl), {
        method: 'POST', headers: sameOrigin,
        body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name: '这是前端已经实现的功能', pendingPrompt: null, skillId: null }),
      });
      expect(created.status, await created.clone().text()).toBe(200);
      const project = (await created.json()) as { conversationId: string; project: { id: string } };

      const run = async (message: string) => {
        const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const { runId } = await startRun(webUrl, {
          agentId: 'codex', assistantMessageId: `assistant-${tag}`, clientRequestId: `req-${tag}`, conversationId: project.conversationId,
          designSystemId: null, message, model: 'default', projectId: project.project.id, reasoning: 'default', skillId: null,
        }, headers);
        const terminal = await waitForRunTerminal(webUrl, runId, { headers, timeoutMs: 120_000 });
        expect(terminal.status, JSON.stringify(terminal)).toBe('succeeded');
        const messages = await listMessages(webUrl, project.project.id, project.conversationId, headers);
        return { runId, canary: canary(messages as never), events: sseEvents(await readRunEvents(webUrl, runId, { headers })) };
      };

      // ── A1 ──────────────────────────────────────────────────────────────────
      const pushesBefore = gitlab.pushLog.length;
      const a1 = await run(`Run the G2 GitLab read canary. gitlab-repo=fe-engineering/infery-ui 参考 ${gitlab.url}/fe-engineering/infery-ui 的现有前端做一版原型`);
      expect(a1.canary).toMatchObject({ directive: 1, fact: 'readable', readExit: 0, cloneExit: 0, appSource: APP_SOURCE, cloned: THEME, noGit: true });
      expect(a1.canary.subjectPath).toContain(`run-tmp/${a1.runId}/gitlab/`);
      // The prototype was built from the source the agent read.
      const file = await u.jar.fetch(new URL(`/api/projects/${project.project.id}/raw/index.html`, webUrl), { headers: { origin: publicOrigin } });
      expect(await file.text()).toContain('infery-shell');
      // Result-side diagnostics: the read and the snapshot — names only. (This
      // run takes the OD Next path — the default rollout — whose references are
      // resolved while its initial bundle is frozen, before the run exists; A2
      // below takes the classic path, where the pre-resolution is a run diagnostic.)
      const reads = a1.events.filter((e) => e.event === 'diagnostic' && e.data?.type === 'gitlab_read').map((e) => e.data);
      expect(reads).toEqual(expect.arrayContaining([
        expect.objectContaining({ verb: 'read', outcome: 'ok', files: 1, repository: expect.objectContaining({ pathWithNamespace: 'fe-engineering/infery-ui' }) }),
        expect.objectContaining({ verb: 'clone', outcome: 'ok', files: 3 }),
      ]));
      expect(JSON.stringify(a1.events)).not.toContain(token);
      // Intent side: every GitLab lease of this user was a read; the run's carry the run and verb claims.
      const purposes = hub.revealsFor(MEMBER_U.memberId).map((e) => e.purpose as Record<string, unknown> | undefined).filter((p) => p?.kind === 'gitlab');
      expect(new Set(purposes.map((p) => p!.operation))).toEqual(new Set(['read']));
      expect(purposes.some((p) => p!.verb === 'resolve' && p!.targetRepositoryPath === 'fe-engineering/infery-ui')).toBe(true);
      const runLeases = purposes.filter((p) => p!.runId === a1.runId);
      expect(new Set(runLeases.map((p) => p!.verb))).toEqual(new Set(['read', 'clone']));
      // GitLab saw reads only.
      expect(gitlab.pushLog.length).toBe(pushesBefore);
      const projectRequests = gitlab.requestLog.filter((r) => r.path.includes('infery-ui'));
      expect(projectRequests.length).toBeGreaterThan(0);
      for (const r of projectRequests) {
        expect(r.method === 'GET' || r.path.endsWith('/git-upload-pack'), `${r.method} ${r.path}`).toBe(true);
        expect(r.path).not.toContain('receive-pack');
      }
      // A5: the run's scratch dir (and the snapshot in it) left with the run.
      expect(existsSync(join(suite.dataDir, 'users', MEMBER_U.userId, 'run-tmp', a1.runId))).toBe(false);

      // ── A2 (classic path) ───────────────────────────────────────────────────
      const classic = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false }, odNextStrategyMode: 'off' }),
      });
      expect(classic.status, await classic.clone().text()).toBe(200);
      const a2 = await run(`Run the G2 GitLab read canary. gitlab-repo=secret/hidden 参考 ${gitlab.url}/secret/hidden`);
      expect(a2.canary).toMatchObject({ directive: 1, fact: 'unreadable', readExit: 3, cloneExit: 3, appSource: '', noGit: false });
      const refused = a2.events.filter((e) => e.event === 'diagnostic' && e.data?.type === 'gitlab_read').map((e) => e.data);
      expect(refused).toEqual(expect.arrayContaining([
        expect.objectContaining({ verb: 'resolve', preResolution: true, outcome: 'error', code: 'GITLAB_REPO_UNAVAILABLE' }),
        expect.objectContaining({ verb: 'read', outcome: 'error', code: 'GITLAB_REPO_UNAVAILABLE' }),
        expect.objectContaining({ verb: 'clone', outcome: 'error', code: 'GITLAB_REPO_UNAVAILABLE' }),
      ]));
      expect(refused.every((d) => d.outcome === 'error' && d.code === 'GITLAB_REPO_UNAVAILABLE')).toBe(true);
      const a2Leases = hub.revealsFor(MEMBER_U.memberId).map((e) => e.purpose as Record<string, unknown> | undefined).filter((p) => p?.kind === 'gitlab' && p.runId === a2.runId);
      expect(new Set(a2Leases.map((p) => p!.verb))).toEqual(new Set(['resolve', 'read', 'clone']));

      // ── A4 ──────────────────────────────────────────────────────────────────
      const dumps = await Promise.all((await readdir(dumpDir)).filter((n) => n.includes('gitlab')).map(async (n) => JSON.parse(await readFile(join(dumpDir, n), 'utf8')) as { env: Record<string, string> }));
      expect(dumps.length).toBe(2);
      for (const dump of dumps) {
        expect(dump.env.OD_GIT_CREDENTIAL).toBeUndefined();
        expect(JSON.stringify(dump.env)).not.toContain(token);
        expect(dump.env.OD_TOOL_TOKEN).toBeTruthy();
      }
      const logs = await readLogs();
      expect(Object.values(logs).flatMap((l) => l.lines).join('\n')).not.toContain(token);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1', OD_MOCKS_ENV_DUMP_DIR: dumpDir }),
    });
  }, 420_000);
});
