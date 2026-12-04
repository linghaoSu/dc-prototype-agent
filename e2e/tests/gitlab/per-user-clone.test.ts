// @vitest-environment node

// F14c T6-e / T-clone-c (run leg updated for F14d own-line writes) — per-user clones against a fake hub + fake GitLab:
// U fetches → `users/U/clones/p` + `p.git`; V (accessLevel 0) → 403
// GITLAB_FORBIDDEN and no `users/V/clones/p*`, U's tree untouched; V made a
// member → own clone; file reads on an unfetched project make zero GitLab
// requests and zero leases; only `POST …/gitlab/fetch` triggers a clone; and
// nothing under `users/U/` changes during V's session.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ProjectGitLabFetchResponse, ProjectGitLabStatus } from '@open-design/contracts';

import { startFakeGitLab, type FakeGitLab } from '@/collab-hub-core/fake-gitlab';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { fakeHubTokenResolver, seedGitLabProject } from '@/vitest/gitlab';
import { requestJson } from '@/vitest/http';
import { saveMessage } from '@/vitest/messages';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'ws-gitlab-clones';
const PROJECT_ID = 'gl-per-user-clone';
const SCOPE = 'api read_user write_repository openid profile email';
const MEMBER_U = { controlKey: 'odc_' + 'u'.repeat(40), memberId: 'mem-u', name: 'Ursula', role: 'owner' as const, userId: 'user-u', email: 'u@example.test', gitlab: { id: 4201, username: 'ursula', scope: SCOPE } };
const MEMBER_V = { controlKey: 'odc_' + 'v'.repeat(40), memberId: 'mem-v', name: 'Victor', role: 'member' as const, userId: 'user-v', email: 'v@example.test', gitlab: { id: 4202, username: 'victor', scope: SCOPE } };

let hub: FakeCollabHub;
let gitlab: FakeGitLab;

function gitAvailable(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function snapshotTree(root: string): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) out.set(p, statSync(p).mtimeMs);
    }
  };
  walk(root);
  return out;
}

beforeAll(async () => {
  const root = join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-gitlab-clones-${process.pid}`);
  gitlab = await startFakeGitLab({ root: join(root, 'gitlab'), validTokens: fakeHubTokenResolver([{ memberId: 'mem-u', userId: 'user-u', gitlabId: 4201 }, { memberId: 'mem-v', userId: 'user-v', gitlabId: 4202 }]) });
  hub = await startFakeCollabHub({
    root: join(root, 'hub'),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'GitLab clones workspace',
    clients: [MEMBER_U, MEMBER_V],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [], gitlabUrl: gitlab.url },
  });
});

afterAll(async () => {
  await hub?.close();
  await gitlab?.close();
});

describe.skipIf(!gitAvailable())('per-user GitLab clones (T6-e, T-clone-c)', () => {
  test('[P1] U fetches into users/U; V without access gets 403 and no trace; V as member gets an own clone; reads never fetch', async () => {
    const suite = await createSmokeSuite('gitlab-per-user-clone');
    const project = await gitlab.createProject({
      pathWithNamespace: 'design/site',
      seed: { 'index.html': '<h1>team</h1>', 'assets/app.css': 'body{}' },
      members: [{ memberId: 'mem-u', accessLevel: 30 }, { memberId: 'mem-v', accessLevel: 0 }],
    });
    await seedGitLabProject({
      dataDir: suite.dataDir,
      projectId: PROJECT_ID,
      pathWithNamespace: 'design/site',
      gitlabProjectId: project.id,
      namespaceId: project.namespaceId,
      gitlabUrl: gitlab.url,
      workspaceId: WORKSPACE_ID,
    });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const v = await browserLogin(webUrl, MEMBER_V.memberId, hub);
      // The team workspace pair is a SELECTOR (F10d I-C); the daemon writes the rest from the directory.
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const headersV = { cookie: v.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_V.memberId };
      const usersU = join(suite.dataDir, 'users', 'user-u');
      const cloneU = join(usersU, 'clones', PROJECT_ID);
      const cloneV = join(suite.dataDir, 'users', 'user-v', 'clones', PROJECT_ID);

      // T-clone-c: reads on an unfetched project make zero GitLab requests and zero leases.
      const requestsBefore = gitlab.requestLog.length;
      const leasesBefore = hub.leasesFor(MEMBER_U.memberId).length;
      const status0 = await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/status`, webUrl), { headers: headersU });
      expect(status0.status, await status0.clone().text()).toBe(200);
      const s0 = (await status0.json()) as ProjectGitLabStatus;
      expect(s0.clone.state).toBe('absent');
      expect(s0.scopeSufficient).toBe(true);
      const files0 = await fetch(new URL(`/api/projects/${PROJECT_ID}/files`, webUrl), { headers: headersU });
      expect(files0.status).toBe(200);
      expect(await files0.json()).toEqual(expect.objectContaining({}));
      const raw0 = await fetch(new URL(`/api/projects/${PROJECT_ID}/raw/index.html`, webUrl), { headers: headersU });
      expect(raw0.status).toBe(404);
      const write0 = await fetch(new URL(`/api/projects/${PROJECT_ID}/files`, webUrl), { method: 'POST', headers: headersU, body: JSON.stringify({ name: 'note.txt', content: 'local note' }) });
      expect([200, 201]).toContain(write0.status);
      expect(gitlab.requestLog.length).toBe(requestsBefore);
      expect(hub.leasesFor(MEMBER_U.memberId).length).toBe(leasesBefore);
      expect(existsSync(`${cloneU}.git`)).toBe(false);

      // U fetches: clone + git dir land under users/U only; no .git in the work tree.
      const fetchU = await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/fetch`, webUrl), { method: 'POST', headers: headersU, body: '{}' });
      expect(fetchU.status, await fetchU.clone().text()).toBe(200);
      const fu = (await fetchU.json()) as ProjectGitLabFetchResponse;
      expect(fu.fetched).toBe(true);
      expect(fu.head).toBe(await gitlab.headOf('design/site', 'refs/heads/main'));
      expect(existsSync(join(cloneU, 'index.html'))).toBe(true);
      expect(existsSync(join(cloneU, '.od-clone.json'))).toBe(true);
      expect(existsSync(join(cloneU, '.git'))).toBe(false);
      expect(existsSync(join(`${cloneU}.git`, 'HEAD'))).toBe(true);
      expect(existsSync(join(cloneU, 'note.txt'))).toBe(true); // the pre-fetch local write survived
      expect(hub.leasesFor(MEMBER_U.memberId).some((l) => l.operation === 'clone' || l.operation === 'fetch')).toBe(true);
      // The token never appears in the git dir config or the state file.
      const tokenU = hub.gitlabTokenFor(MEMBER_U.memberId);
      const readText = (p: string) => execFileSync('cat', [p], { encoding: 'utf8' });
      expect(readText(join(`${cloneU}.git`, 'config'))).not.toContain(tokenU);
      expect(readText(join(cloneU, '.od-clone.json'))).not.toContain(tokenU);
      // Every authenticated request the fake GitLab saw carried only U's token prefix.
      expect(gitlab.requestLog.filter((r) => r.token4 !== null).every((r) => r.token4 === tokenU.slice(0, 4))).toBe(true);
      const statusU = (await (await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/status`, webUrl), { headers: headersU })).json()) as ProjectGitLabStatus;
      expect(statusU.clone.state).toBe('ready');
      expect(statusU.defaultBranchHead).toBe(fu.head);
      expect(statusU.ownBranch).toBe('refs/heads/od/4201-ursula/main');
      expect(JSON.stringify(statusU)).not.toContain(suite.dataDir);
      // Reads now hit the clone.
      const rawU = await fetch(new URL(`/api/projects/${PROJECT_ID}/raw/index.html`, webUrl), { headers: headersU });
      expect(rawU.status).toBe(200);
      expect(await rawU.text()).toContain('team');

      // V (accessLevel 0): 403 GITLAB_FORBIDDEN, no users/V/clones/p*, U's tree untouched.
      const uBefore = snapshotTree(usersU);
      const events: string[] = [];
      const watcher = watch(usersU, { recursive: true }, (_e, name) => { if (name) events.push(String(name)); });
      try {
        const fetchV = await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/fetch`, webUrl), { method: 'POST', headers: headersV, body: '{}' });
        expect(fetchV.status).toBe(403);
        expect(((await fetchV.json()) as { error: { code: string } }).error.code).toBe('GITLAB_FORBIDDEN');
        expect(existsSync(cloneV)).toBe(false);
        expect(existsSync(`${cloneV}.git`)).toBe(false);
        const statusV = (await (await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/status`, webUrl), { headers: headersV })).json()) as ProjectGitLabStatus;
        expect(statusV.clone.state).toBe('absent');
        // V's reads resolve to V's (absent) clone, never U's files.
        const rawV = await fetch(new URL(`/api/projects/${PROJECT_ID}/raw/index.html`, webUrl), { headers: headersV });
        expect(rawV.status).toBe(404);
        await new Promise((r) => setTimeout(r, 300));
      } finally {
        watcher.close();
      }
      expect(events.filter((n) => !n.includes('run-tmp') && !n.includes('.env'))).toEqual([]);
      expect(snapshotTree(usersU)).toEqual(uBefore);

      // V made a member → own clone under users/V; U's stays as it was.
      gitlab.accessLevel('mem-v', 'design/site', 30);
      const fetchV2 = await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/fetch`, webUrl), { method: 'POST', headers: headersV, body: '{}' });
      expect(fetchV2.status, await fetchV2.clone().text()).toBe(200);
      expect(existsSync(join(cloneV, 'index.html'))).toBe(true);
      expect(existsSync(join(`${cloneV}.git`, 'HEAD'))).toBe(true);
      expect(existsSync(join(cloneV, 'note.txt'))).toBe(false); // U's local note is U's
      expect(snapshotTree(usersU)).toEqual(uBefore);
      const tokenV = hub.gitlabTokenFor(MEMBER_V.memberId);
      expect(tokenV).not.toBe(tokenU);
      expect(readText(join(`${cloneV}.git`, 'config'))).not.toContain(tokenV);
      // Throttle: an immediate second fetch is a no-op.
      const again = (await (await fetch(new URL(`/api/projects/${PROJECT_ID}/gitlab/fetch`, webUrl), { method: 'POST', headers: headersV, body: '{}' })).json()) as ProjectGitLabFetchResponse;
      expect(again.throttled).toBe(true);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);

  test('[P1] #29 (M3): a run on a GitLab-backed project starts, clones into users/U on run start, runs in the clone, and history stays gitlab-pending', async () => {
    const suite = await createSmokeSuite('gitlab-run-start');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    const runProjectId = 'gl-run-start';
    const project = await gitlab.createProject({
      pathWithNamespace: 'design/run',
      seed: { 'plan.md': '# plan\n' },
      members: [{ memberId: 'mem-u', accessLevel: 30 }],
    });
    await seedGitLabProject({ dataDir: suite.dataDir, projectId: runProjectId, pathWithNamespace: 'design/run', gitlabProjectId: project.id, namespaceId: project.namespaceId, gitlabUrl: gitlab.url, workspaceId: WORKSPACE_ID });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const u = await browserLogin(webUrl, MEMBER_U.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersU = { cookie: u.jar.header(), origin: publicOrigin, 'content-type': 'application/json', 'x-od-workspace-id': WORKSPACE_ID, 'x-od-workspace-member-id': MEMBER_U.memberId };
      const putConfig = await u.jar.fetch(new URL('/api/app-config', webUrl), {
        method: 'PUT', headers: sameOrigin,
        body: JSON.stringify({ agentCliEnv: { codex: fakeAgents.codex.env }, onboardingCompleted: true, telemetry: { artifactManifest: true, content: false, metrics: false } }),
      });
      expect(putConfig.status, await putConfig.clone().text()).toBe(200);
      hub.setSecret(MEMBER_U.memberId, 'OPENAI_API_KEY', 'sk-U-gitlab-run-0001');
      const cloneU = join(suite.dataDir, 'users', 'user-u', 'clones', runProjectId);
      expect(existsSync(cloneU)).toBe(false);
      const { conversation } = await requestJson<{ conversation: { id: string } }>(webUrl, `/api/projects/${runProjectId}/conversations`, { headers: headersU, body: { title: 'run' } });
      const startedAt = Date.now();
      const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
      const message = 'Generate the deterministic artifact from the plan document';
      await saveMessage(webUrl, runProjectId, conversation.id, { content: message, createdAt: startedAt, id: `user-${startedAt}`, role: 'user' }, headersU);
      await saveMessage(webUrl, runProjectId, conversation.id, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt }, headersU);
      // Before M3 this answered 409 DESIGN_GENERATION_AUTHORITY_CONFLICT ("this action needs a signed-in user").
      const { runId } = await startRun(webUrl, {
        agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}`, conversationId: conversation.id,
        designSystemId: null, message, model: 'default', projectId: runProjectId, reasoning: 'default', skillId: null,
      }, headersU);
      const run = await waitForRunTerminal(webUrl, runId, { headers: headersU, timeoutMs: 120_000 });
      expect(run.status, JSON.stringify(run)).toBe('succeeded');
      // Run start cloned into U's tree (I8: a fetch happens on run start) and the agent wrote into the clone.
      expect(existsSync(join(cloneU, 'plan.md'))).toBe(true);
      expect(existsSync(join(cloneU, 'index.html'))).toBe(true);
      expect(existsSync(join(cloneU, '.git'))).toBe(false);
      expect(existsSync(join(`${cloneU}.git`, 'HEAD'))).toBe(true);
      expect(existsSync(join(suite.dataDir, 'projects', runProjectId, 'index.html'))).toBe(false);
      expect(hub.leasesFor(MEMBER_U.memberId).some((l) => l.operation === 'clone' || l.operation === 'fetch')).toBe(true);
      // F14c reads the clone through the actor: the artifact is served from users/U.
      const raw = await fetch(new URL(`/api/projects/${runProjectId}/raw/index.html`, webUrl), { headers: headersU });
      expect(raw.status).toBe(200);
      // F14d: a connected project (projectId > 0, no scaffold row) is writable — the run's
      // version lands on U's own line, never on `main`; history lists that line.
      const history = await fetch(new URL(`/api/projects/${runProjectId}/history`, webUrl), { headers: headersU });
      expect(history.status, await history.clone().text()).toBe(200);
      const body = (await history.json()) as { available: boolean; readOnly?: boolean; remote?: { branch: string | null } };
      expect(body.available).toBe(true);
      expect(body.readOnly).toBe(false);
      expect(body.remote?.branch).toBe('od/4201-ursula/main');
      // `main` on the fake never moved; the own line (pushed after the run) carries the run id.
      expect(await gitlab.headOf('design/run', 'refs/heads/main')).toBe(project.seedHead);
      const ownDeadline = Date.now() + 20_000;
      let ownHead: string | null = null;
      while (Date.now() < ownDeadline && !ownHead) {
        try { ownHead = await gitlab.headOf('design/run', 'refs/heads/od/4201-ursula/main'); } catch { await new Promise((r) => setTimeout(r, 250)); }
      }
      expect(ownHead).toBeTruthy();
      expect(execFileSync('git', ['log', '-1', '--format=%B', ownHead!], { cwd: project.bareDir, encoding: 'utf8' })).toContain(`OD-Run-Id: ${runId}`);
      // The legacy per-file version store was never written for this project (M9).
      expect(existsSync(join(suite.dataDir, 'projects', runProjectId, '.file-versions'))).toBe(false);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort, { OD_GITLAB_ALLOW_INSECURE_TEST: '1' }),
    });
  }, 300_000);
});
