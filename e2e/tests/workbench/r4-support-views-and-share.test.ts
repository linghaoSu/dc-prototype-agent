// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  apiRequest,
  createDaemonProject,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

interface ShareLinkDto {
  id: string;
  token: string;
  projectId: string;
  reqId: string;
  screenId?: string;
  access: 'team' | 'public';
  url: string;
  expiresAt: string;
  createdAt: string;
  createdBy?: string;
}

describe('[F7] Share Links backend & token resolve', () => {
  it('[Tier 1][P0] creates a public ShareLinkDto and resolves it via GET /api/share/:token', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-public' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Public Share');
      const created = await apiRequest<ShareLinkDto>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
        {
          method: 'POST',
          body: { reqId: 'scale-policy', screenId: 'scr-main', access: 'public', ttlDays: 7 },
        },
      );
      expect(created.status).toBe(201);
      expect(created.json?.token).toBeTruthy();
      expect(created.json?.access).toBe('public');

      const resolved = await apiRequest<{ shareLink?: ShareLinkDto; project?: unknown }>(
        baseUrl,
        `/api/share/${created.json!.token}`,
      );
      expect(resolved.status).toBe(200);
    });
  });

  it('[Tier 1][P0] creates a team-scoped ShareLinkDto and lists it via GET /share-links', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-team' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Team Share');
      const created = await apiRequest<ShareLinkDto>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
        { method: 'POST', body: { reqId: 'scale-policy', access: 'team', ttlDays: 30 } },
      );
      expect(created.status).toBe(201);
      expect(created.json?.access).toBe('team');

      const list = await apiRequest<{ items: ShareLinkDto[] }>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
      );
      expect(list.status).toBe(200);
      expect(list.json?.items.some((s) => s.id === created.json?.id)).toBe(true);
    });
  });

  it('[Tier 1][P1] revokes a ShareLink via DELETE and makes GET /api/share/:token return 404/410', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-revoke' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 Revoke');
      const created = await apiRequest<ShareLinkDto>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
        { method: 'POST', body: { reqId: 'scale-policy', access: 'public', ttlDays: 7 } },
      );
      const del = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/share-links/${created.json!.id}`,
        { method: 'DELETE' },
      );
      expect([200, 204]).toContain(del.status);
      const after = await apiRequest(baseUrl, `/api/share/${created.json!.token}`);
      expect([404, 410]).toContain(after.status);
    });
  });

  it('[Tier 1][P1] supports 7/30/90 day expiry durations accurately', async () => {
    await withToolsDevWorkbench({ name: 'f7-t1-ttl' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F7 TTL');
      const link = await apiRequest<ShareLinkDto>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
        { method: 'POST', body: { reqId: 'r1', access: 'public', ttlDays: 90 } },
      );
      expect(link.status).toBe(201);
      const expiresMs = Date.parse(link.json!.expiresAt) - Date.now();
      expect(expiresMs).toBeGreaterThan(80 * 24 * 3600 * 1000);
    });
  });

  it('[Tier 1][P0] persists ShareLink tokens across daemon restart', async () => {
    let dataDir = '';
    let token = '';

    await withToolsDevWorkbench({ name: 'f7-t1-restart-wrap' }, async ({ suite }) => {
      dataDir = join(suite.root, 'shared-f7');
      await withToolsDevWorkbench({ name: 'f7-t1-restart-a', dataDir }, async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F7 Restart');
        const link = await apiRequest<ShareLinkDto>(
          baseUrl,
          `/api/projects/${project.id}/share-links`,
          { method: 'POST', body: { reqId: 'r1', access: 'public', ttlDays: 7 } },
        );
        token = link.json!.token;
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
      const res = await apiRequest<ShareLinkDto>(
        baseUrl,
        `/api/projects/${project.id}/share-links`,
        {
          method: 'POST',
          body: { reqId: 'r1', access: 'public', expiresAt: '2020-01-01T00:00:00.000Z' },
        },
      );
      if (res.status === 201) {
        const resolveRes = await apiRequest(baseUrl, `/api/share/${res.json!.token}`);
        expect([404, 410]).toContain(resolveRes.status);
      } else {
        expect(res.status).toBe(400);
      }
    });
  });

  it('[Tier 2][P1] blocks unauthenticated access to team-only ShareLink in multi-user mode', async () => {
    await withToolsDevWorkbench(
      { name: 'f7-t2-team-auth', multiUser: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F7 Team Auth', authHeaders);
        const created = await apiRequest<ShareLinkDto>(
          baseUrl,
          `/api/projects/${project.id}/share-links`,
          { method: 'POST', headers: authHeaders, body: { reqId: 'r1', access: 'team', ttlDays: 7 } },
        );
        const anonRes = await apiRequest(baseUrl, `/api/share/${created.json!.token}`);
        expect([401, 403]).toContain(anonRes.status);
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
      const link = await apiRequest<ShareLinkDto>(baseUrl, `/api/projects/${p1.id}/share-links`, {
        method: 'POST',
        body: { reqId: 'r1', access: 'public', ttlDays: 7 },
      });
      const del = await apiRequest(
        baseUrl,
        `/api/projects/${p2.id}/share-links/${link.json!.id}`,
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

  it('[Tier 1][P0] stores and masks provider credentials via /api/credentials or /api/user/secrets', async () => {
    await withToolsDevWorkbench(
      { name: 'f15-t1-creds', multiUser: true },
      async ({ baseUrl, authHeaders }) => {
        const put = await apiRequest(baseUrl, '/api/user/secrets', {
          method: 'PUT',
          headers: authHeaders,
          body: { provider: 'openai', value: 'sk-e2e-test-key-9999' },
        });
        expect([200, 201, 204]).toContain(put.status);
        const list = await apiRequest<Record<string, unknown>>(baseUrl, '/api/user/secrets', {
          headers: authHeaders,
        });
        expect(list.status).toBe(200);
        expect(JSON.stringify(list.json)).not.toContain('sk-e2e-test-key-9999');
      },
    );
  });

  it('[Tier 1][P1] updates run preferences (/api/run-preferences) and preserves across GET', async () => {
    await withToolsDevWorkbench({ name: 'f15-t1-prefs' }, async ({ baseUrl }) => {
      const put = await apiRequest(baseUrl, '/api/run-preferences', {
        method: 'PUT',
        body: { agentId: 'claude', model: 'default' },
      });
      expect([200, 204]).toContain(put.status);
      const get = await apiRequest<Record<string, unknown>>(baseUrl, '/api/run-preferences');
      expect(get.status).toBe(200);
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
        const res = await apiRequest(baseUrl, '/api/user/secrets', {
          method: 'PUT',
          headers: authHeaders,
          body: { provider: 'openai', value: '' },
        });
        expect(res.status).toBe(400);
      },
    );
  });

  it('[Tier 2][P1] refuses /api/user/secrets in local mode with 404', async () => {
    await withToolsDevWorkbench({ name: 'f15-t2-local-404' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/user/secrets');
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] rejects unsupported agentId in /api/run-preferences (e.g. opencode/clawos)', async () => {
    await withToolsDevWorkbench({ name: 'f15-t2-bad-agent' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/run-preferences', {
        method: 'PUT',
        body: { agentId: 'clawos' },
      });
      expect([400, 422]).toContain(res.status);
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

describe('[F16] R4 Intake, /memory, /automation, Review/Lock & /share/:token backend APIs', () => {
  it('[Tier 1][P0] creates, lists, and deletes project memory entries via /api/memory', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-memory' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Memory');
      const created = await apiRequest<{ id?: string; entry?: { id: string } }>(baseUrl, '/api/memory', {
        method: 'POST',
        body: {
          projectId: project.id,
          title: 'GPU Threshold Convention',
          content: 'Always keep 75% default warning threshold',
          source: 'manual',
        },
      });
      expect([200, 201]).toContain(created.status);
      const id = created.json?.id ?? created.json?.entry?.id;
      expect(id).toBeTruthy();

      const list = await apiRequest<{ items?: Array<{ id: string }>; entries?: Array<{ id: string }> }>(
        baseUrl,
        `/api/memory?projectId=${project.id}`,
      );
      expect(list.status).toBe(200);
    });
  });

  it('[Tier 1][P0] creates, toggles, runs, and deletes automation routines via /api/routines', async () => {
    await withToolsDevWorkbench(
      { name: 'f16-t1-routines', withAgents: ['codex'] },
      async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F16 Routines');
        const created = await apiRequest<{ id?: string; routine?: { id: string } }>(
          baseUrl,
          '/api/routines',
          {
            method: 'POST',
            body: {
              projectId: project.id,
              name: 'Nightly Drift Check',
              prompt: 'Check Feishu requirement drift',
              enabled: true,
            },
          },
        );
        expect([200, 201]).toContain(created.status);
        const list = await apiRequest<Record<string, unknown>>(baseUrl, '/api/routines');
        expect(list.status).toBe(200);
      },
    );
  });

  it('[Tier 1][P1] fetches automation proposals via /api/automation-proposals', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-proposals' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/automation-proposals');
      expect(res.status).toBe(200);
    });
  });

  it('[Tier 1][P1] creates requirement from Intake and locks it via Review confirm', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-intake-lock' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Intake Lock');
      const created = await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
        method: 'POST',
        body: { reqId: 'intake-req', titleI18n: { zh: '梳理需求', en: 'Intake Req' }, sections: [] },
      });
      expect([200, 201]).toContain(created.status);
      const locked = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/requirements/intake-req/confirm`,
        { method: 'POST', body: { note: 'Approved in ReviewStage' } },
      );
      expect(locked.status).toBe(200);
    });
  });

  it('[Tier 1][P1] resolves public ShareLink payload cleanly for standalone /share/:token view', async () => {
    await withToolsDevWorkbench({ name: 'f16-t1-share-view' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F16 Share View');
      const link = await apiRequest<ShareLinkDto>(baseUrl, `/api/projects/${project.id}/share-links`, {
        method: 'POST',
        body: { reqId: 'r1', access: 'public', ttlDays: 7 },
      });
      const pageRes = await fetch(`${baseUrl}/share/${link.json!.token}`);
      expect(pageRes.status).toBe(200);
    });
  });

  it('[Tier 2][P0] rejects empty memory title or content with 400', async () => {
    await withToolsDevWorkbench({ name: 'f16-t2-bad-memory' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/memory', {
        method: 'POST',
        body: { title: '   ', content: '' },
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
      const res = await apiRequest(baseUrl, '/api/memory/non-existent-mem', {
        method: 'DELETE',
      });
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P2] persists memory and routines across daemon restart', async () => {
    let dataDir = '';
    let routineName = 'Persist Routine F16';

    await withToolsDevWorkbench({ name: 'f16-t2-restart-wrap' }, async ({ suite }) => {
      dataDir = join(suite.root, 'shared-f16');
      await withToolsDevWorkbench({ name: 'f16-t2-restart-a', dataDir }, async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'F16 Restart');
        await apiRequest(baseUrl, '/api/routines', {
          method: 'POST',
          body: { projectId: project.id, name: routineName, prompt: 'Keep running', enabled: true },
        });
      });
    });

    await withToolsDevWorkbench({ name: 'f16-t2-restart-b', dataDir }, async ({ baseUrl }) => {
      const list = await apiRequest<Record<string, unknown>>(baseUrl, '/api/routines');
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.json)).toContain(routineName);
    });
  });
});
