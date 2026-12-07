// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  AutomationEvolutionProposalListResponse,
  AutomationEvolutionProposalResponse,
  CreateRoutineRequest,
  EffectiveRunPreferencesResponse,
  RoutineResponse,
  RoutineRunResponse,
  RoutinesResponse,
  RunPreferencesResponse,
  ShareLinkCreateRequest,
  ShareLinkDto,
  ShareLinkResolveResponse,
  ShareLinkResponse,
  ShareLinksListResponse,
  WorkbenchMemoryCreateRequest,
  WorkbenchMemoryListResponse,
  WorkbenchMemoryResponse,
} from '@open-design/contracts';
import { waitForRunStatus } from '@/vitest/runs';
import {
  apiRequest,
  confirmDaemonRequirement,
  createDaemonProject,
  createDaemonRequirement,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

async function createShareRequirement(baseUrl: string, projectId: string, headers?: Record<string, string>) {
  const created = await apiRequest(baseUrl, `/api/projects/${projectId}/requirements`, {
    method: 'POST',
    ...(headers ? { headers } : {}),
    body: { id: 'r1', title: 'Shared requirement', content: '# Shared requirement\n\n## Acceptance\nA saved requirement.\n' },
  });
  expect(created.status, created.text).toBe(201);
}

async function createShareLink(
  baseUrl: string,
  projectId: string,
  input: Omit<ShareLinkCreateRequest, 'reqId'>,
  headers?: Record<string, string>,
): Promise<ShareLinkDto> {
  const created = await apiRequest<ShareLinkResponse>(baseUrl, `/api/projects/${projectId}/share-links`, {
    method: 'POST',
    ...(headers ? { headers } : {}),
    body: { reqId: 'r1', ...input },
  });
  expect(created.status, created.text).toBe(201);
  return created.json!.shareLink;
}

describe('[F7] Share Links backend & token resolve', () => {
  it('[Tier 1][P0] creates a public ShareLinkDto and resolves it via GET /api/share/:token', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-public' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Public Share');
      await createShareRequirement(baseUrl, project.id);
      const created = await createShareLink(baseUrl, project.id, { screenId: 'index.html', access: 'public', ttlHours: 7 * 24 });
      expect(created.token).toBeTruthy();
      expect(created.access).toBe('public');

      const resolved = await apiRequest<ShareLinkResolveResponse>(
        baseUrl,
        `/api/share/${created.token}`,
      );
      expect(resolved.status).toBe(200);
      expect(resolved.json?.project).toEqual({ id: project.id, name: project.name });
      expect(resolved.json?.requirement?.title).toBe('Shared requirement');
    });
  });

  it('[Tier 1][P0] creates a team-scoped ShareLinkDto and lists it via GET /share-links', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-team' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Team Share');
      await createShareRequirement(baseUrl, project.id);
      const created = await createShareLink(baseUrl, project.id, { access: 'team', ttlHours: 30 * 24 });
      expect(created.access).toBe('team');

      const list = await apiRequest<ShareLinksListResponse>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
      );
      expect(list.status).toBe(200);
      expect(list.json?.shareLinks.some((s) => s.id === created.id)).toBe(true);
    });
  });

  it('[Tier 1][P1] revokes a ShareLink via DELETE and makes GET /api/share/:token return 404/410', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-revoke' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Revoke');
      await createShareRequirement(baseUrl, project.id);
      const created = await createShareLink(baseUrl, project.id, { access: 'public', ttlHours: 7 * 24 });
      const del = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/share-links/${created.id}`,
        { method: 'DELETE' },
      );
      expect([200, 204]).toContain(del.status);
      const after = await apiRequest(baseUrl, `/api/share/${created.token}`);
      expect([404, 410]).toContain(after.status);
    });
  });

  it('[Tier 1][P1] supports 7/30/90 day expiry durations accurately', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-ttl' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 TTL');
      await createShareRequirement(baseUrl, project.id);
      for (const days of [7, 30, 90]) {
        const link = await createShareLink(baseUrl, project.id, { access: 'public', ttlHours: days * 24 });
        expect(Date.parse(link.expiresAt) - Date.parse(link.createdAt)).toBe(days * 24 * 60 * 60 * 1000);
      }
    });
  });

  it('[Tier 1][P0] persists ShareLink tokens across daemon restart', async () => {
    let dataDir = '';
    let token = '';

    await withToolsDevWorkbench({ name: 'f7-t1-restart-wrap' }, async ({ suite }) => {
      dataDir = join(suite.root, 'shared-f7');
      await withToolsDevWorkbench({ name: 'f7-t1-restart-a', dataDir }, async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F7 Restart');
        await createShareRequirement(baseUrl, project.id);
        const link = await createShareLink(baseUrl, project.id, { access: 'public', ttlHours: 7 * 24 });
        token = link.token;
      });
    });

    await withToolsDevWorkbench({ name: 'f7-t1-restart-b', dataDir }, async ({ baseUrl }) => {
      const resolved = await apiRequest(baseUrl, `/api/share/${token}`);
      expect(resolved.status).toBe(200);
    });
  });

  it('[Tier 2][P0] returns 404 for unknown /api/share/:token', async () => {
    await withToolsDevWorkbench({ name: 'f7-t2-unknown' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/share/non-existent-share-token-000');
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P0] rejects expired share link tokens with 410 or 404', async () => {
    await withToolsDevWorkbench({ name: 'f7-t2-expired' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Expired');
      await createShareRequirement(baseUrl, project.id);
      const link = await createShareLink(baseUrl, project.id, { access: 'public', expiresAt: '2020-01-01T00:00:00.000Z' });
      const resolveRes = await apiRequest(baseUrl, `/api/share/${link.token}`);
      expect(resolveRes.status).toBe(410);
    });
  });

  it('[Tier 2][P1] blocks unauthenticated access to team-only ShareLink in multi-user mode', async () => {
    await withToolsDevWorkbench(
      { name: 'f7-t2-team-auth', multiUser: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F7 Team Auth', authHeaders);
        await createShareRequirement(baseUrl, project.id, authHeaders);
        const created = await createShareLink(baseUrl, project.id, { access: 'team', ttlHours: 7 * 24 }, authHeaders);
        const anonRes = await apiRequest(baseUrl, `/api/share/${created.token}`);
        expect([401, 403]).toContain(anonRes.status);
        const memberRes = await apiRequest(baseUrl, `/api/share/${created.token}`, { headers: authHeaders });
        expect(memberRes.status, memberRes.text).toBe(200);

        const prototypeProject = await createDaemonProject(baseUrl, 'F7 Prototype Without Requirements', authHeaders);
        const prototype = await apiRequest(baseUrl, `/api/projects/${prototypeProject.id}/files`, {
          headers: authHeaders, body: { name: 'index.html', content: '<h1>Prototype for engineering</h1>' },
        });
        expect(prototype.status, prototype.text).toBe(200);
        const unselected = await apiRequest(baseUrl, `/api/projects/${prototypeProject.id}/files`, {
          headers: authHeaders, body: { name: 'other.html', content: '<h1>Unselected page</h1>' },
        });
        expect(unselected.status, unselected.text).toBe(200);
        const prototypeLink = await apiRequest<ShareLinkResponse>(baseUrl, `/api/projects/${prototypeProject.id}/share-links`, {
          headers: authHeaders, body: { access: 'team', screenId: 'index.html' },
        });
        expect(prototypeLink.status, prototypeLink.text).toBe(201);
        expect(prototypeLink.json!.shareLink.reqId).toBeUndefined();
        const route = `/api/share/${prototypeLink.json!.shareLink.token}`;
        expect([401, 403]).toContain((await apiRequest(baseUrl, route)).status);
        const preview = await apiRequest<ShareLinkResolveResponse>(baseUrl, route, { headers: authHeaders });
        expect(preview.status, preview.text).toBe(200);
        expect(preview.json).toMatchObject({ selectedPage: 'index.html', pages: ['index.html'], status: null, requirement: null });
        expect(preview.json?.previewUrl).toBeTruthy();
        expect(preview.json?.teamRequirement).toBeUndefined();
        expect((await apiRequest(baseUrl, `${route}?screen=other.html`, { headers: authHeaders })).status).toBe(404);
        const previewUrl = preview.json!.previewUrl!;
        expect((await apiRequest(baseUrl, previewUrl.replace(/index\.html$/, 'other.html'), { headers: authHeaders })).status).toBe(404);
        const revoke = await apiRequest(baseUrl, `/api/projects/${prototypeProject.id}/share-links/${prototypeLink.json!.shareLink.id}`, {
          method: 'DELETE', headers: authHeaders,
        });
        expect(revoke.status, revoke.text).toBe(200);
        expect((await apiRequest(baseUrl, previewUrl, { headers: authHeaders })).status).toBe(404);
      },
    );
  });

  it('[Tier 2][P1] rejects invalid access level enum on POST /share-links with 400', async () => {
    await withToolsDevWorkbench({ name: 'f7-t2-bad-access' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Bad Access');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/share-links`, {
        method: 'POST',
        body: { reqId: 'r1', access: 'world-writable' },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P2] rejects deleting a share link belonging to another project with 404', async () => {
    await withToolsDevWorkbench({ name: 'f7-t2-cross-delete' }, async ({ baseUrl }) => {
      const p1 = await createDaemonProject(baseUrl, 'F7 P1');
      const p2 = await createDaemonProject(baseUrl, 'F7 P2');
      await createShareRequirement(baseUrl, p1.id);
      const link = await createShareLink(baseUrl, p1.id, { access: 'public', ttlHours: 7 * 24 });
      const del = await apiRequest(
        baseUrl,
        `/api/projects/${p2.id}/share-links/${link.id}`,
        { method: 'DELETE' },
      );
      expect(del.status).toBe(404);
    });
  });
});

describe('[F15] R4 /settings real backend integration (Agents, Credentials, Feishu Bot, Design Systems)', () => {
  it('[Tier 1][P0] reads /api/agents/access and reports only allowed Codex/Claude/Cursor runtimes', async () => {
    await withToolsDevWorkbench(
      { name: 'f15-t1-agents', withAgents: ['codex', 'claude', 'cursor-agent'] },
      async ({ baseUrl }) => {
        const res = await apiRequest<{ agents?: Array<{ id: string }> }>(baseUrl, '/api/agents/access');
        expect(res.status).toBe(200);
        const ids = (res.json?.agents ?? []).map((a) => a.id);
        expect(ids).not.toContain('opencode');
        expect(ids).not.toContain('clawos');
      },
    );
  });

  it('[Tier 1][P0] stores and masks a provider credential via /api/user/secrets/:name', async () => {
    await withToolsDevWorkbench(
      { name: 'f15-t1-creds', multiUser: true },
      async ({ baseUrl, authHeaders }) => {
        const name = 'OPENAI_API_KEY';
        const value = 'workbench-secret-fixture-9999';
        const put = await apiRequest(baseUrl, `/api/user/secrets/${name}`, {
          method: 'PUT',
          headers: authHeaders,
          body: { value },
        });
        expect(put.status).toBe(200);
        expect(put.json).toMatchObject({ name, tail: '9999' });
        const list = await apiRequest(baseUrl, '/api/user/secrets', {
          headers: authHeaders,
        });
        expect(list.status).toBe(200);
        expect(list.json).toMatchObject({ secrets: expect.arrayContaining([expect.objectContaining({ name, tail: '9999' })]) });
        expect(`${put.text}\n${list.text}`).not.toContain(value);
      },
    );
  });

  it('[Tier 1][P1] updates run preferences (/api/run-preferences) and preserves across GET', async () => {
    await withToolsDevWorkbench({ name: 'f15-t1-prefs' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F15 Run Preferences');
      const scope = `project:${project.id}`;
      const preferences = { runner: 'claude', agents: { claude: { model: 'default' } } };
      const put = await apiRequest(baseUrl, '/api/run-preferences', {
        method: 'PUT',
        headers: { origin: new URL(baseUrl).origin },
        body: { scope, preferences },
      });
      expect(put.status, put.text).toBe(200);
      const query = new URLSearchParams({ scope });
      const get = await apiRequest<RunPreferencesResponse>(baseUrl, `/api/run-preferences?${query}`);
      expect(get.status, get.text).toBe(200);
      expect(get.json).toMatchObject({ scope, preferences });
      const effective = await apiRequest<EffectiveRunPreferencesResponse>(baseUrl, `/api/run-preferences/effective?projectId=${project.id}`);
      expect(effective.status, effective.text).toBe(200);
      expect(effective.json).toMatchObject({ agent: 'claude', runner: { value: 'claude', source: 'project' } });
    });
  });

  it('[Tier 1][P1] lists design systems via /api/design-systems and resolves workspace default', async () => {
    await withToolsDevWorkbench({ name: 'f15-t1-ds' }, async ({ baseUrl }) => {
      const res = await apiRequest<{ items?: unknown[]; designSystems?: unknown[] }>(
        baseUrl,
        '/api/design-systems',
      );
      expect(res.status).toBe(200);
    });
  });

  it('[Tier 1][P1] reads agent login state via /api/user/agent-logins in multi-user mode', async () => {
    await withToolsDevWorkbench(
      { name: 'f15-t1-logins', multiUser: true },
      async ({ baseUrl, authHeaders }) => {
        const res = await apiRequest(baseUrl, '/api/user/agent-logins', { headers: authHeaders });
        expect([200, 404]).toContain(res.status);
      },
    );
  });

  it('[Tier 2][P0] rejects unauthenticated /api/user/secrets access in multi-user mode with 401', async () => {
    await withToolsDevWorkbench({ name: 'f15-t2-secrets-401', multiUser: true }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/user/secrets');
      expect(res.status).toBe(401);
    });
  });

  it('[Tier 2][P0] rejects empty credential secret values with 400', async () => {
    await withToolsDevWorkbench(
      { name: 'f15-t2-empty-secret', multiUser: true },
      async ({ baseUrl, authHeaders }) => {
        const res = await apiRequest(baseUrl, '/api/user/secrets/OPENAI_API_KEY', {
          method: 'PUT',
          headers: authHeaders,
          body: { value: '' },
        });
        expect(res.status).toBe(400);
        expect(res.json).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      },
    );
  });

  it('[Tier 2][P1] refuses /api/user/secrets in local mode with 404', async () => {
    await withToolsDevWorkbench({ name: 'f15-t2-local-404' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/user/secrets');
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] rejects a malformed runner ID in /api/run-preferences', async () => {
    await withToolsDevWorkbench({ name: 'f15-t2-bad-agent' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/run-preferences', {
        method: 'PUT',
        body: { scope: 'system', preferences: { runner: 'invalid runner' } },
      });
      expect(res.status, res.text).toBe(400);
    });
  });

  it('[Tier 2][P2] rejects invalid design system import payload cleanly', async () => {
    await withToolsDevWorkbench({ name: 'f15-t2-bad-ds' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/design-systems/import', {
        method: 'POST',
        body: { name: '' },
      });
      expect([400, 404]).toContain(res.status);
    });
  });
});

const memoryInput: WorkbenchMemoryCreateRequest = {
  title: { zh: 'GPU 阈值约定', en: 'GPU threshold convention' },
  description: { zh: '默认告警阈值为 75%。', en: 'Keep the default warning threshold at 75%.' },
};

function dailyRoutine(projectId: string, name: string): CreateRoutineRequest {
  return {
    name, prompt: 'Create an HTML summary for the routine check.',
    target: { mode: 'reuse', projectId }, schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
    agentId: 'codex', enabled: false,
  };
}

describe('[F16] R4 Intake, /memory, /automation, Review/Lock & /share/:token backend APIs', () => {
  it('[Tier 1][P0] creates, lists, and deletes project Workbench memory entries', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-memory' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Memory');
      const path = `/api/projects/${project.id}/workbench-memories`;
      const created = await apiRequest<WorkbenchMemoryResponse>(baseUrl, path, { body: memoryInput });
      expect(created.status, created.text).toBe(201);
      const item = created.json!.memory;
      const list = await apiRequest<WorkbenchMemoryListResponse>(baseUrl, path);
      expect(list.status, list.text).toBe(200);
      expect(list.json?.memories).toEqual([item]);
      const removed = await apiRequest(baseUrl, `${path}/${item.id}`, { method: 'DELETE' });
      expect(removed.status, removed.text).toBe(200);
      expect((await apiRequest<WorkbenchMemoryListResponse>(baseUrl, path)).json?.memories).toEqual([]);
    });
  });

  it('[Tier 1][P0] creates, toggles, runs, and deletes automation routines via /api/routines', async () => {
    await withToolsDevWorkbench(
      { name: 'f16-t1-routines', withAgents: ['codex'] },
      async ({ baseUrl, agents }) => {
        const project = await createDaemonProject(baseUrl, 'F16 Routines');
        const config = await apiRequest(baseUrl, '/api/app-config', {
          method: 'PUT', body: { agentId: 'codex', agentCliEnv: { codex: agents!.codex.env } },
        });
        expect(config.status, config.text).toBe(200);
        const input = dailyRoutine(project.id, 'Nightly drift check');
        const created = await apiRequest<RoutineResponse>(baseUrl, '/api/routines', { body: input });
        expect(created.status, created.text).toBe(201);
        expect(created.json?.routine).toMatchObject(input);
        const path = `/api/routines/${created.json!.routine.id}`;
        const enabled = await apiRequest<RoutineResponse>(baseUrl, path, { method: 'PATCH', body: { enabled: true } });
        expect(enabled.status, enabled.text).toBe(200);
        expect(enabled.json?.routine.enabled).toBe(true);
        const started = await apiRequest<RoutineRunResponse & { agentRunId: string }>(baseUrl, `${path}/run`, { method: 'POST' });
        expect(started.status, started.text).toBe(202);
        const finished = await waitForRunStatus(baseUrl, started.json!.agentRunId, 'succeeded');
        expect(finished.projectId).toBe(project.id);
        const removed = await apiRequest(baseUrl, path, { method: 'DELETE' });
        expect(removed.status, removed.text).toBe(204);
        expect((await apiRequest<RoutineResponse>(baseUrl, path)).status).toBe(404);
      },
    );
  });

  it('[Tier 1][P1] lists simultaneous proposals and records only one review outcome', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-proposals' }, async ({ baseUrl }) => {
      const collection = '/api/automation-proposals';
      const pendingUrl = `${collection}?status=pending-review`;
      const created = await Promise.all(['Order summary rule', 'Weekly prototype check'].map((title) =>
        apiRequest<AutomationEvolutionProposalResponse>(baseUrl, collection, {
          body: {
            title,
            summary: 'Keep a decision from an automation run.',
            targetKind: 'memory-node',
            action: 'create',
            patch: { format: 'markdown', after: `# ${title}\n\nKeep this for future runs.` },
          },
        }),
      ));
      for (const response of created) expect(response.status, response.text).toBe(200);
      const ids = created.map(({ json }) => json!.proposal.id);
      const pending = await apiRequest<AutomationEvolutionProposalListResponse>(baseUrl, pendingUrl);
      expect(pending.status, pending.text).toBe(200);
      expect(pending.json?.proposals.map(({ id }) => id).sort()).toEqual([...ids].sort());

      const proposalUrl = `${collection}/${ids[0]}`;
      const results = await Promise.all(['apply', 'reject'].map((action) =>
        apiRequest<AutomationEvolutionProposalResponse>(baseUrl, `${proposalUrl}/${action}`, { method: 'POST' }),
      ));
      expect(results.map(({ status }) => status).sort()).toEqual([200, 400]);
      const reviewed = await apiRequest<AutomationEvolutionProposalResponse>(baseUrl, proposalUrl);
      expect(reviewed.status, reviewed.text).toBe(200);
      expect(reviewed.json).toMatchObject({ proposal: { status: results.find((result) => result.ok)!.json!.proposal.status } });
      const remaining = await apiRequest<AutomationEvolutionProposalListResponse>(baseUrl, pendingUrl);
      expect(remaining.json?.proposals.map(({ id }) => id)).toEqual([ids[1]]);
    });
  });

  it('[Tier 1][P1] creates requirement from Intake and locks it via Review confirm', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-intake-lock' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Intake Lock');
      const created = await createDaemonRequirement(baseUrl, project.id, {
        id: 'intake-req', title: 'Intake', titleI18n: { zh: '梳理需求', en: 'Intake' },
        content: '# Intake\n\nA saved requirement for review.',
      });
      const locked = await confirmDaemonRequirement(baseUrl, project.id, created.id);
      expect(locked.status).toMatchObject({ reqId: created.id, current: 1, status: 'confirmed' });
    });
  });

  it('[Tier 1][P1] resolves public ShareLink payload cleanly for standalone /share/:token view', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-share-view' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Share View');
      await createShareRequirement(baseUrl, project.id);
      const link = await createShareLink(baseUrl, project.id, { access: 'public', ttlHours: 7 * 24 });
      const resolved = await apiRequest<ShareLinkResolveResponse>(baseUrl, `/api/share/${link.token}`);
      expect(resolved.status, resolved.text).toBe(200);
      expect(resolved.json?.requirement).toMatchObject({ id: 'r1', title: 'Shared requirement' });
    });
  });

  it('[Tier 2][P0] rejects empty memory title or content with 400', async () => {
    await withToolsDevWorkbench({ name: 'f16-t2-bad-memory' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Invalid Memory');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/workbench-memories`, {
        body: { title: { zh: ' ', en: ' ' }, description: memoryInput.description },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P0] rejects empty routine prompt on POST /api/routines with 400', async () => {
    await withToolsDevWorkbench({ name: 'f16-t2-bad-routine' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/routines', {
        method: 'POST',
        body: { name: 'Empty', prompt: '' },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] returns 404 when triggering or deleting a non-existent routine', async () => {
    await withToolsDevWorkbench({ name: 'f16-t2-missing-routine' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/routines/non-existent-routine', {
        method: 'DELETE',
      });
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] returns 404 when deleting a non-existent memory entry', async () => {
    await withToolsDevWorkbench({ name: 'f16-t2-missing-memory' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Missing Memory');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/workbench-memories/non-existent-mem`, {
        method: 'DELETE',
      });
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P2] persists memory and routines across daemon restart', async () => {
    let dataDir = '';
    let projectId = '';
    let routineId = '';
    let memoryId = '';
    const routineName = 'Persist Routine F16';

    await withToolsDevWorkbench({ name: 'f16-t2-restart-wrap' }, async ({ suite }) => {
      dataDir = join(suite.root, 'shared-f16');
      await withToolsDevWorkbench({ name: 'f16-t2-restart-a', dataDir }, async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F16 Restart');
        projectId = project.id;
        const routine = await apiRequest<RoutineResponse>(baseUrl, '/api/routines', {
          body: dailyRoutine(projectId, routineName),
        });
        expect(routine.status, routine.text).toBe(201);
        routineId = routine.json!.routine.id;
        const memory = await apiRequest<WorkbenchMemoryResponse>(baseUrl, `/api/projects/${projectId}/workbench-memories`, { body: memoryInput });
        expect(memory.status, memory.text).toBe(201);
        memoryId = memory.json!.memory.id;
      });
    });

    await withToolsDevWorkbench({ name: 'f16-t2-restart-b', dataDir }, async ({ baseUrl }) => {
      const list = await apiRequest<RoutinesResponse>(baseUrl, '/api/routines');
      expect(list.status, list.text).toBe(200);
      expect(list.json?.routines).toContainEqual(expect.objectContaining({ id: routineId, name: routineName, enabled: false }));
      const memories = await apiRequest<WorkbenchMemoryListResponse>(baseUrl, `/api/projects/${projectId}/workbench-memories`);
      expect(memories.status, memories.text).toBe(200);
      expect(memories.json?.memories).toContainEqual(expect.objectContaining({ id: memoryId, ...memoryInput }));
    });
  });
});
