// @vitest-environment node

// F14d E-1 (run-push) — against a real daemon + fake hub + fake GitLab:
// U scaffolds a personal project, runs the mock codex CLI on it → the run
// `succeeded`, its version is committed on U's own line (never `main`) and
// pushed right after (chip `pushed`, `pushFailures: 0`); then with the fake
// GitLab refusing receive-pack a manual edit still records its version
// immediately (D7), the chip reads `failed{pushFailures:1}`, and
// `POST …/gitlab/push` recovers to `pushed`; rogue refs are refused pre-spawn.
// `main` on the fake never moves; V's `users/V/` tree is never touched.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver, scaffoldProject } from '@/vitest/gitlab';
import { requestJson } from '@/vitest/http';
import { saveMessage } from '@/vitest/messages';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { readRunEvents, startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'u4301';
const SCOPE = 'api read_user write_repository openid profile email';
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: WORKSPACE_ID, gitlab: { id: 4301, username: 'ursula', scope: SCOPE, groups: [] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4302', gitlab: { id: 4302, username: 'victor', scope: SCOPE, groups: [] } };

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

type Status = { ownBranch: string | null; sync: { state: string; lastPushVersionId: string | null; pushFailures: number; lastErrorCode: string | null } };

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-run-push-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4301, username: 'ursula' }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4302, username: 'victor' }]) });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Ursula (personal)',
    clients: [MEMBER_U, MEMBER_V],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

describe.skipIf(!gitAvailable())('run on a scaffolded GitLab project pushes the own line (E-1)', () => {
  test('[P1] run → version on od/<id>-<user>/main, chip pushed; receive-pack down → edit recorded, chip failed; manual push → pushed; main untouched', async () => {
    const suite = await createSmokeSuite('gitlab-run-push');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': `personal-member-${MEMBER_U.memberId}` };
      const putConfig = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-run-0001');

      const scaffolded = await scaffoldProject({ webUrl, headers: headersU, name: 'Run Push', namespace: 'personal' });
      expect(scaffolded.status.scaffold).toMatchObject({ state: 'ready' });
      const projectId = scaffolded.projectId;
      const path = scaffolded.gitlab.pathWithNamespace;
      expect(path).toBe('ursula/run-push');
      const ownRef = 'refs/heads/od/4301-ursula/main';
      const mainBefore = await gitlab.headOf(path, 'refs/heads/main');
      const status0 = await requestJson<Status>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      expect(status0.ownBranch).toBe(ownRef);
      expect(status0.sync).toMatchObject({ state: 'pushed', pushFailures: 0, lastPushVersionId: mainBefore });

      const runOnce = async (label: string) => {
        const { conversation } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${projectId}/conversations`, { headers: headersU, body: { title: label } });
        const startedAt = Date.now();
        const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
        const message = `Generate the deterministic artifact from the plan document (${label})`;
        await saveMessage(webUrl, projectId, conversation.id, { content: message, createdAt: startedAt, id: `user-${startedAt}`, role: 'user' }, headersU);
        await saveMessage(webUrl, projectId, conversation.id, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt }, headersU);
        const { runId } = await startRun(webUrl, {
          agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}`, conversationId: conversation.id,
          designSystemId: null, message, model: 'default', projectId, reasoning: 'default', skillId: null,
        }, headersU);
        const run = await waitForRunTerminal(webUrl, runId, { headers: headersU, timeoutMs: 120_000 });
        expect(run.status, JSON.stringify(run)).toBe('succeeded');
        // The push after the run is detached from the run's terminal state: give it a moment.
        const deadline = Date.now() + 20_000;
        let status: Status = await requestJson<Status>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
        while (Date.now() < deadline && status.sync.state === 'pending') {
          await new Promise((r) => setTimeout(r, 250));
          status = await requestJson<Status>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
        }
        return { runId, status, events: await readRunEvents(webUrl, runId, { headers: headersU }) };
      };

      // --- run 1: version on the own line, pushed ---------------------------------------
      const first = await runOnce('first');
      const ownHead1 = await gitlab.headOf(path, ownRef);
      expect(ownHead1).not.toBe(mainBefore);
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainBefore);
      expect(first.status.sync).toEqual({ state: 'pushed', lastPushVersionId: ownHead1, ownHead: ownHead1, pushFailures: 0, lastErrorCode: null });
      expect(first.events).not.toContain('team_sync_failed');
      const fakeProject = gitlab.projects().find((p) => p.pathWithNamespace === path)!;
      const message1 = execFileSync('git', ['log', '-1', '--format=%B', ownHead1], { cwd: fakeProject.bareDir, encoding: 'utf8' });
      expect(message1).toContain(`OD-Run-Id: ${first.runId}`);
      expect(message1).toContain('OD-Work: main');
      expect(execFileSync('git', ['ls-tree', '--name-only', ownHead1], { cwd: fakeProject.bareDir, encoding: 'utf8' })).toContain('index.html');
      // Pushes to this project so far: bootstrap (main), own line at scaffold, own line after the run — all U's token, none rejected.
      const pushes = gitlab.pushLog.filter((p) => p.project === path);
      expect(pushes.every((p) => p.result === 'ok' && p.token4 === hub.gitlabTokenFor(MEMBER_U.memberId).slice(0, 4))).toBe(true);
      expect(pushes.filter((p) => p.refspecs.includes('refs/heads/main'))).toHaveLength(1);
      // The artifact is served from U's clone; the managed dir has none.
      const cloneU = join(suite.dataDir, 'users', 'user-u', 'clones', projectId);
      expect(existsSync(join(cloneU, 'index.html'))).toBe(true);
      expect(existsSync(join(suite.dataDir, 'projects', projectId, 'index.html'))).toBe(false);

      // --- manual edit with receive-pack refused → version recorded, chip failed ----------
      // The mock CLI is deterministic (a second run is `no-changes`), so the second
      // version comes from the manual-edit path, which on a GitLab project commits
      // immediately and pushes right after (D7). Only the push is refused.
      gitlab.failNext('receive-pack-unavailable');
      const edit = await fetch(new URL(`/api/projects/${projectId}/files`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ name: 'index.html', content: '<!doctype html><html><body><h1>edited while GitLab was down</h1></body></html>' }) });
      expect([200, 201], await edit.clone().text()).toContain(edit.status);
      const failedDeadline = Date.now() + 20_000;
      let afterEdit: Status = await requestJson<Status>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      while (Date.now() < failedDeadline && afterEdit.sync.state !== 'failed') {
        await new Promise((r) => setTimeout(r, 250));
        afterEdit = await requestJson<Status>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      }
      expect(afterEdit.sync, JSON.stringify(afterEdit.sync)).toMatchObject({ state: 'failed', pushFailures: 1 });
      expect(afterEdit.sync.lastErrorCode).toBeTruthy();
      expect(gitlab.pushLog.filter((p) => p.project === path).at(-1)?.result).toBe('ok'); // the refused attempt never reached receive-pack
      expect(await gitlab.headOf(path, ownRef)).toBe(ownHead1); // nothing landed
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainBefore);

      // --- manual push recovers -------------------------------------------------------------
      const pushed = await fetch(new URL(`/api/projects/${projectId}/gitlab/push`, webUrl), { method: 'POST', headers: headersU, body: '{}' });
      expect(pushed.status, await pushed.clone().text()).toBe(200);
      const pushBody = (await pushed.json()) as { pushed: boolean; versionId: string | null };
      expect(pushBody.pushed).toBe(true);
      const ownHead2 = await gitlab.headOf(path, ownRef);
      expect(ownHead2).toBe(pushBody.versionId);
      expect(ownHead2).not.toBe(ownHead1);
      expect(execFileSync('git', ['log', '-1', '--format=%B', ownHead2], { cwd: fakeProject.bareDir, encoding: 'utf8' })).toMatch(/OD-Kind: (chore|edit)/u);
      expect(execFileSync('git', ['show', `${ownHead2}:index.html`], { cwd: fakeProject.bareDir, encoding: 'utf8' })).toContain('edited while GitLab was down');
      const status3 = await requestJson<Status>(webUrl, `/api/projects/${projectId}/gitlab/status`, { headers: headersU });
      expect(status3.sync).toEqual({ state: 'pushed', lastPushVersionId: ownHead2, ownHead: ownHead2, pushFailures: 0, lastErrorCode: null });
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainBefore);
      // A push aimed at the team version or someone else's line is refused before any spawn.
      const pushesBefore = gitlab.pushLog.length;
      for (const ref of ['refs/heads/main', 'refs/heads/od/4302-victor/main', 'refs/tags/v1', '+refs/heads/od/4301-ursula/main']) {
        const r = await fetch(new URL(`/api/projects/${projectId}/gitlab/push`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ ref }) });
        expect([400, 403], `${ref} → ${r.status}`).toContain(r.status);
        await r.text();
      }
      expect(gitlab.pushLog.length).toBe(pushesBefore);
      // V never got a tree.
      expect(existsSync(join(suite.dataDir, 'users', 'user-v'))).toBe(false);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);
});
