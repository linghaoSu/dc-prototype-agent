// @vitest-environment node

// F13e E5 — on a multi-user daemon (fake collaboration hub, per-user
// credentials), each user's run is authored by that user: the wire DTO
// carries `actor.kind:'user'`, `hubUserId`, the hub-provided display name and
// email, and the raw commit shows the same author with the product as
// committer. The isolation-lane half (no `git` process inside the subject)
// lives in daemon execution-isolation Kubernetes tests.

import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ProjectHistoryResponse } from '@open-design/contracts';

import { startFakeCollabHub, type FakeCollabHub } from '@/playwright/fake-collab-hub';
import { browserLogin } from '@/vitest/auth-client';
import { createFakeAgentRuntimes } from '@/fake-agents';
import { multiUserDaemonEnv } from '@/vitest/multi-user-env';
import { requestJson } from '@/vitest/http';
import { saveMessage } from '@/vitest/messages';
import { startRun, waitForRunTerminal } from '@/vitest/runs';
import { createSmokeSuite, e2eWorkspaceRoot } from '@/vitest/suite';

const WORKSPACE_ID = 'ws-history-author';
const MEMBER_A = { controlKey: 'odc_' + 'a'.repeat(40), memberId: 'mem-a', name: 'Ada Lovelace', role: 'owner' as const, userId: 'user-a', email: 'ada@example.test' };
const MEMBER_B = { controlKey: 'odc_' + 'b'.repeat(40), memberId: 'mem-b', name: 'Bob Byte', role: 'member' as const, userId: 'user-b', email: 'bob@example.test' };

let hub: FakeCollabHub;

beforeAll(async () => {
  hub = await startFakeCollabHub({
    root: join(e2eWorkspaceRoot(), '.tmp', 'e2e', `fake-hub-history-author-${process.pid}`),
    workspaceId: WORKSPACE_ID,
    workspaceName: 'History author workspace',
    clients: [MEMBER_A, MEMBER_B],
    includePersonalWorkspace: true,
    auth: { allowedRedirectOrigins: [] },
  });
});

afterAll(async () => {
  await hub?.close();
});

describe('project history: multi-user author (E5)', () => {
  test('[P1] each user\'s run version is authored by that user on the wire and in git', async () => {
    const suite = await createSmokeSuite('history-multi-user-author');
    const fakeAgents = await createFakeAgentRuntimes({ root: join(suite.scratchDir, 'fake-agents'), runtimeIds: ['codex'] });
    await suite.with.toolsDev(async ({ webUrl }) => {
      const publicOrigin = new URL(webUrl).origin;
      const a = await browserLogin(webUrl, MEMBER_A.memberId, hub);
      const b = await browserLogin(webUrl, MEMBER_B.memberId, hub);
      const sameOrigin = { origin: publicOrigin, 'content-type': 'application/json' };
      const headersA = { cookie: a.jar.header(), origin: publicOrigin };
      const headersB = { cookie: b.jar.header(), origin: publicOrigin };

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
      // Strict policy: every run needs a hub secret for its user.
      hub.setSecret(MEMBER_A.memberId, 'OPENAI_API_KEY', 'sk-A-history-author-0001');
      hub.setSecret(MEMBER_B.memberId, 'OPENAI_API_KEY', 'sk-B-history-author-0002');

      const createProject = async (headers: Record<string, string>, name: string) => {
        const created = await requestJson<{ conversationId: string; project: { id: string } }>(webUrl, '/api/projects', {
          headers,
          body: { designSystemId: null, id: randomUUID(), metadata: { kind: 'prototype' }, name, pendingPrompt: null, skillId: null },
        });
        return { projectId: created.project.id, conversationId: created.conversationId };
      };
      const runAs = async (headers: Record<string, string>, project: { projectId: string; conversationId: string }, message: string) => {
        const startedAt = Date.now();
        const assistantMessageId = `assistant-${startedAt}-${randomUUID().slice(0, 6)}`;
        await saveMessage(webUrl, project.projectId, project.conversationId, { content: message, createdAt: startedAt, id: `user-${startedAt}`, role: 'user' }, headers);
        await saveMessage(webUrl, project.projectId, project.conversationId, {
          agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt,
        }, headers);
        const { runId } = await startRun(webUrl, {
          agentId: 'codex', assistantMessageId, clientRequestId: `req-${startedAt}`, conversationId: project.conversationId,
          designSystemId: null, message, model: 'default', projectId: project.projectId, reasoning: 'default', skillId: null,
        }, headers);
        const run = await waitForRunTerminal(webUrl, runId, { headers, timeoutMs: 90_000 });
        expect(run.status, JSON.stringify(run)).toBe('succeeded');
        return { runId, versionId: (run as { versionId?: string }).versionId };
      };

      const projectA = await createProject(headersA, 'A history');
      const projectB = await createProject(headersB, 'B history');
      const runA = await runAs(headersA, projectA, 'Generate the deterministic artifact from the plan document');
      const runB = await runAs(headersB, projectB, 'Generate the deterministic artifact from the plan document');
      expect(runA.versionId).toMatch(/^[0-9a-f]{40}$/u);
      expect(runB.versionId).toMatch(/^[0-9a-f]{40}$/u);

      const historyA = await requestJson<ProjectHistoryResponse>(webUrl, `/api/projects/${projectA.projectId}/history`, { headers: headersA });
      const historyB = await requestJson<ProjectHistoryResponse>(webUrl, `/api/projects/${projectB.projectId}/history`, { headers: headersB });
      const vA = historyA.versions.find((v) => v.versionId === runA.versionId)!;
      const vB = historyB.versions.find((v) => v.versionId === runB.versionId)!;
      expect(vA.actor).toEqual({ kind: 'user', displayName: MEMBER_A.name, email: MEMBER_A.email, hubUserId: MEMBER_A.userId });
      expect(vB.actor).toEqual({ kind: 'user', displayName: MEMBER_B.name, email: MEMBER_B.email, hubUserId: MEMBER_B.userId });
      expect(vA.run?.runId).toBe(runA.runId);

      // H7 in the repository itself: author = the hub user, committer = the product.
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
      const rawA = execFileSync('git', ['log', '-1', '--format=%an%n%ae%n%cn%n%B', 'main'], { cwd: join(suite.dataDir, 'projects', projectA.projectId), encoding: 'utf8', env: gitEnv }).split('\n');
      expect(rawA[0]).toBe(MEMBER_A.name);
      expect(rawA[1]).toBe(MEMBER_A.email);
      expect(rawA[2]).not.toBe(MEMBER_A.name);
      expect(rawA.join('\n')).toContain(`OD-Actor: ${MEMBER_A.userId}`);
      expect(rawA.join('\n')).not.toMatch(/odr_|sk-A-history/u);
      // B never reaches A's history (403 before any spawn) and vice versa.
      const cross = await fetch(new URL(`/api/projects/${projectA.projectId}/history`, webUrl), { headers: headersB });
      expect([403, 404]).toContain(cross.status);
    }, {
      env: (ports) => multiUserDaemonEnv(hub, ports.webPort),
    });
  }, 300_000);
});
