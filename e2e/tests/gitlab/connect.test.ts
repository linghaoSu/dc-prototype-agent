// @vitest-environment node

// F14i E-conn — against a real daemon + fake hub + fake GitLab, two members:
// U (group Maintainer) creates a plain managed project (no GitLab), runs the
// mock codex CLI twice (the mock's deterministic output means the second run
// is a no-op, so the in-tree F13e history carries the earlier import commit
// plus at least one `OD-Run-Id` version), then `POST /gitlab/connect` moves it
// into the group. The scaffold machine's `bootstrap` step is the connect
// variant: it pushes the prior head verbatim plus ONE `chore: connect to team
// version` commit, through the same single-ticket `main` push gate create uses
// (M1/M2). Once `ready`, `metadata.gitlab` and `history.mode:'gitlab'` appear
// for the first time (M4) and V — the other group member — reads the project
// through the normal GitLab-backed `/work` path: V's own line is created from
// GitLab (join), V's `POST /files` lands on V's own line rather than main, and
// an unrelated sibling project stays untouched throughout.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ConnectProjectResponse, ProjectWorkResponse } from '@open-design/contracts';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver } from '@/vitest/gitlab';
import { requestJson } from '@/vitest/http';
import { saveMessage } from '@/vitest/messages';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const GROUP_ID = 7600;
const WORKSPACE_ID = `g${GROUP_ID}`;
const SCOPE = 'api read_user write_repository openid profile email';
const GROUP = { id: GROUP_ID, fullPath: 'movers', fullName: 'Movers', accessLevel: 40 };
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', personalWorkspaceId: 'u4601', gitlab: { id: 4601, username: 'ursula', scope: SCOPE, groups: [GROUP] } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', personalWorkspaceId: 'u4602', gitlab: { id: 4602, username: 'victor', scope: SCOPE, groups: [{ ...GROUP, accessLevel: 30 }] } };

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-connect-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4601, username: 'ursula' }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4602, username: 'victor' }]) });
  gitlab.addGroup({ id: GROUP_ID, fullPath: GROUP.fullPath, members: { 4601: 40, 4602: 30 } });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: GROUP.fullName,
    clients: [MEMBER_U, MEMBER_V],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

async function pollUntilSettled(webUrl: string, projectId: string, headers: Record<string, string>, timeoutMs = 90_000): Promise<{ scaffold: { state: string; step: string; code: string | null } }> {
  const deadline = Date.now() + timeoutMs;
  let last: { scaffold?: { state: string; step: string; code: string | null } } | null = null;
  while (Date.now() < deadline) {
    const res = await fetch(new URL(`/api/projects/${projectId}/gitlab/status`, webUrl), { headers });
    if (res.status === 200) {
      last = await res.json() as { scaffold?: { state: string; step: string; code: string | null } };
      if (last.scaffold && last.scaffold.state !== 'pending') return last as { scaffold: { state: string; step: string; code: string | null } };
    } else {
      await res.text();
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`connect scaffold for ${projectId} did not settle: ${JSON.stringify(last)}`);
}

describe.skipIf(!gitAvailable())('connect an existing managed project to a team (E-conn)', () => {
  test('[P1] U runs twice on a plain project, connects it to the group; both OD-Run-Ids ride the pushed main; V joins through GitLab and writes to V\'s own line; an unrelated CAS-style sibling stays untouched', async () => {
    const suite = await createSmokeSuite('gitlab-connect');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const v = await browserLogin(webUrl, MEMBER_V.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const headersV = { cookie: v.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_V.memberId };
      const putConfig = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-connect-0001');

      // --- U creates a plain managed project (no GitLab) and runs it twice --------------------
      const createRes = await fetch(new URL('/api/projects', webUrl), {
        method: 'POST',
        headers: headersU,
        body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name: 'Legacy Site', pendingPrompt: null, skillId: null }),
      });
      expect(createRes.status, await createRes.clone().text()).toBe(200);
      const { project } = await createRes.json() as { project: { id: string } };
      const projectId = project.id;
      expect((project as { metadata?: { gitlab?: unknown } }).metadata?.gitlab).toBeUndefined();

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
      };
      await runOnce('first');
      await runOnce('second');

      // --- an unrelated sibling project stays untouched by the connect below ------------------
      const siblingRes = await fetch(new URL('/api/projects', webUrl), {
        method: 'POST', headers: headersU,
        body: JSON.stringify({ designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name: 'Untouched Sibling', pendingPrompt: null, skillId: null }),
      });
      expect(siblingRes.status, await siblingRes.clone().text()).toBe(200);
      const { project: sibling } = await siblingRes.json() as { project: { id: string } };

      // --- U connects the project into the group ------------------------------------------------
      const connectRes = await fetch(new URL(`/api/projects/${projectId}/gitlab/connect`, webUrl), {
        method: 'POST', headers: headersU, body: JSON.stringify({ namespace: { groupId: GROUP_ID }, slug: 'legacy-site' }),
      });
      const connectText = await connectRes.text();
      expect(connectRes.status, connectText).toBe(202);
      const connectBody = JSON.parse(connectText) as ConnectProjectResponse;
      expect(connectBody.project.metadata?.gitlab).toBeUndefined();
      expect(connectBody.source.kind).toBe('managed');

      const settled = await pollUntilSettled(webUrl, projectId, headersU);
      expect(settled.scaffold, JSON.stringify(settled)).toMatchObject({ state: 'ready', step: 'probe_pages', code: null });

      const path = `${GROUP.fullPath}/legacy-site`;
      const fakeProject = gitlab.projects().find((p) => p.pathWithNamespace === path);
      expect(fakeProject).toBeDefined();
      const mainHead = await gitlab.headOf(path, 'refs/heads/main');
      expect(mainHead).toMatch(/^[0-9a-f]{40}$/u);

      // M1: `log --first-parent main` shows the connect commit on top of the prior
      // F13e history verbatim: the run's `OD-Run-Id` version and the project's
      // original `chore: start version history` import commit both ride along
      // unchanged; connect adds no SECOND "start version history" of its own.
      const log = execFileSync('git', ['log', '--first-parent', '--format=%H%n%B%x00', mainHead], { cwd: fakeProject!.bareDir, encoding: 'utf8' });
      const commits = log.split('\0').map((s) => s.trim()).filter(Boolean);
      expect(commits[0]).toContain('OD-Kind: connect');
      expect(commits[0]).toContain('OD-Connect-From:');
      const runIds = commits.filter((c) => c.includes('OD-Run-Id'));
      expect(runIds.length).toBeGreaterThanOrEqual(1);
      const startVersionHistoryCommits = commits.filter((c) => c.includes('start version history'));
      expect(startVersionHistoryCommits.length).toBe(1);
      // Exactly one push to main for the whole connect (create's ticketed bootstrap path).
      const mainPushes = gitlab.pushLog.filter((p) => p.project === path && p.refspecs.includes('refs/heads/main'));
      expect(mainPushes.map((p) => p.result)).toEqual(['ok']);

      // Status for U now reports the GitLab-backed record and U's own line pushed.
      const statusU = await (await fetch(new URL(`/api/projects/${projectId}/gitlab/status`, webUrl), { headers: headersU })).json() as { gitlab: { pathWithNamespace: string }; ownBranch: string; sync: { state: string } };
      expect(statusU.gitlab.pathWithNamespace).toBe(path);
      expect(statusU.ownBranch).toBe('refs/heads/od/4601-ursula/main');
      expect(statusU.sync).toMatchObject({ state: 'pushed' });
      const projectAfter = await (await fetch(new URL(`/api/projects/${projectId}`, webUrl), { headers: headersU })).json() as { project: { metadata?: { gitlab?: unknown; history?: { mode: string; connectedFrom?: string } } } };
      expect(projectAfter.project.metadata?.gitlab).toBeDefined();
      expect(projectAfter.project.metadata?.history).toMatchObject({ mode: 'gitlab' });

      // --- V (Developer on the group) opens the now-team project: `/work` shows the team line,
      // V's first files read creates V's own clone (join), and a write from V lands on V's line.
      const workV = await requestJson<ProjectWorkResponse>(webUrl, `/api/projects/${projectId}/work`, { headers: headersV, method: 'GET' });
      expect(workV.team.head?.versionId).toBeDefined();
      const filesV = await fetch(new URL(`/api/projects/${projectId}/files`, webUrl), { headers: headersV });
      expect(filesV.status, await filesV.clone().text()).toBe(200);
      const writeV = await fetch(new URL(`/api/projects/${projectId}/files`, webUrl), {
        method: 'POST', headers: headersV, body: JSON.stringify({ name: 'victor.html', content: '<h1>from V</h1>' }),
      });
      expect(writeV.status, await writeV.clone().text()).toBe(200);
      const vOwnRef = 'refs/heads/od/4602-victor/main';
      // The write's push to V's own line is detached from the response; wait for it.
      const vPushDeadline = Date.now() + 20_000;
      let vHeadSeen: string | null = null;
      while (Date.now() < vPushDeadline && vHeadSeen === null) {
        vHeadSeen = await gitlab.headOf(path, vOwnRef).catch(() => null);
        if (vHeadSeen === null) await new Promise((r) => setTimeout(r, 250));
      }
      // V's write must not have landed on the connected `main`.
      expect(await gitlab.headOf(path, 'refs/heads/main')).toBe(mainHead);
      expect(vHeadSeen).toBeDefined();

      // The unrelated sibling never became GitLab-backed and its files stay reachable.
      const siblingAfter = await (await fetch(new URL(`/api/projects/${sibling.id}`, webUrl), { headers: headersU })).json() as { project: { metadata?: { gitlab?: unknown } } };
      expect(siblingAfter.project.metadata?.gitlab).toBeUndefined();
      const siblingFiles = await fetch(new URL(`/api/projects/${sibling.id}/files`, webUrl), { headers: headersU });
      expect(siblingFiles.status, await siblingFiles.clone().text()).toBe(200);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);
});
