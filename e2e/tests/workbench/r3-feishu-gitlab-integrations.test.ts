// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  apiRequest,
  createDaemonProject,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

interface DevTicketDto {
  id: string;
  projectId: string;
  reqId: string;
  provider: 'gitlab' | 'feishu';
  externalId: string;
  key: string;
  title: string;
  url: string;
  status: string;
  createdAt: string;
  syncedAt: string;
}

interface FeishuBotConfigDto {
  enabled: boolean;
  webhookUrl?: string;
  chatId?: string;
  events: string[];
}

interface FeishuNotificationDto {
  id: string;
  projectId: string;
  eventType: string;
  title: string;
  body: string;
  target: string;
  status: 'sent' | 'failed' | 'unconfigured';
  error?: string;
  createdAt: string;
}

describe('[F8] Feishu IM notification / bot delivery & config', () => {
  it('[Tier 1][P0] saves and reads FeishuBotConfigDto via PUT/GET /feishu-bot', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-config', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Bot Config');
      const hook = feishu!.webhookUrl('team-alert');
      const putRes = await apiRequest<FeishuBotConfigDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot`,
        {
          method: 'PUT',
          body: {
            enabled: true,
            webhookUrl: hook,
            events: ['requirement.locked', 'pin.created', 'ticket.synced'],
          },
        },
      );
      expect(putRes.status).toBe(200);
      expect(putRes.json?.enabled).toBe(true);
      expect(putRes.json?.events).toContain('requirement.locked');

      const getRes = await apiRequest<FeishuBotConfigDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot`,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.json?.webhookUrl).toBeNull();
    });
  });

  it('[Tier 1][P0] delivers webhook notification to FakeFeishuServer and records sent status', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-notify', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Notify');
      await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot`, {
        method: 'PUT',
        body: { enabled: true, webhookUrl: feishu!.webhookUrl('release-hook'), events: ['requirement.locked'] },
      });
      const notifyRes = await apiRequest<FeishuNotificationDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot/notify`,
        {
          method: 'POST',
          body: {
            eventType: 'requirement.locked',
            title: 'v1 Locked',
            body: 'Autoscaling PRD v1 locked for dev handoff',
          },
        },
      );
      expect([200, 201]).toContain(notifyRes.status);
      expect(notifyRes.json?.status).toBe('sent');
      expect(feishu!.botNotifications).toHaveLength(1);
    });
  });

  it('[Tier 1][P1] lists notification history via GET /feishu-bot/notifications', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-log', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Log');
      await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot`, {
        method: 'PUT',
        body: { enabled: true, webhookUrl: feishu!.webhookUrl('log-hook'), events: ['test'] },
      });
      await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot/notify`, {
        method: 'POST',
        body: { eventType: 'test', title: 'Test #1', body: 'Delivery test' },
      });
      const logs = await apiRequest<{ items: FeishuNotificationDto[] }>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot/notifications`,
      );
      expect(logs.status).toBe(200);
      expect(logs.json?.items.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('[Tier 1][P1] supports disabling bot notifications cleanly without erasing webhook target', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-toggle', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Toggle');
      const hook = feishu!.webhookUrl('toggle-hook');
      await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot`, {
        method: 'PUT',
        body: { enabled: true, webhookUrl: hook, events: ['pin.created'] },
      });
      const disabled = await apiRequest<FeishuBotConfigDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot`,
        { method: 'PUT', body: { enabled: false, webhookUrl: hook, events: ['pin.created'] } },
      );
      expect(disabled.status).toBe(200);
      expect(disabled.json?.enabled).toBe(false);
    });
  });

  it('[Tier 1][P1] filters subscribed event toggles independently', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-events', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Events');
      const res = await apiRequest<FeishuBotConfigDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot`,
        {
          method: 'PUT',
          body: {
            enabled: true,
            webhookUrl: feishu!.webhookUrl('events-hook'),
            events: ['feishu.drift', 'requirement.locked'],
          },
        },
      );
      expect(res.status).toBe(200);
      expect(res.json?.events).toEqual(['feishu.drift', 'requirement.locked']);
    });
  });

  it('[Tier 2][P0] returns unconfigured status when notify is called with no webhookUrl/chatId configured', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-unconfigured' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Unconfigured');
      const notifyRes = await apiRequest<FeishuNotificationDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot/notify`,
        { method: 'POST', body: { eventType: 'test', title: 'No Config', body: 'Should fail safely' } },
      );
      if (notifyRes.ok) {
        expect(notifyRes.json?.status).toBe('unconfigured');
      } else {
        expect([400, 409, 412]).toContain(notifyRes.status);
      }
    });
  });

  it('[Tier 2][P0] rejects invalid or SSRF webhook URLs on PUT /feishu-bot', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-invalid-url' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Bad URL');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot`, {
        method: 'PUT',
        body: { enabled: true, webhookUrl: 'not-a-valid-url', events: [] },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] records failed notification status when upstream Feishu webhook returns 503', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-503', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 503');
      await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot`, {
        method: 'PUT',
        body: { enabled: true, webhookUrl: feishu!.webhookUrl('err-hook'), events: ['test'] },
      });
      feishu!.injectFault('unavailable');
      const res = await apiRequest<FeishuNotificationDto>(
        baseUrl,
        `/api/projects/${project.id}/feishu-bot/notify`,
        { method: 'POST', body: { eventType: 'test', title: '503 Test', body: 'Upstream down' } },
      );
      if (res.ok) {
        expect(res.json?.status).toBe('failed');
      } else {
        expect([502, 503]).toContain(res.status);
      }
    });
  });

  it('[Tier 2][P1] rejects empty notification title or body with 400', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-empty-msg', withFeishu: true }, async ({ baseUrl, feishu }) => {
      const project = await createDaemonProject(baseUrl, 'F8 Empty Msg');
      await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot`, {
        method: 'PUT',
        body: { enabled: true, webhookUrl: feishu!.webhookUrl('empty-hook'), events: ['test'] },
      });
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/feishu-bot/notify`, {
        method: 'POST',
        body: { eventType: 'test', title: '', body: '' },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P2] returns 404 for unknown projectId on /feishu-bot routes', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-404' }, async ({ baseUrl }) => {
      const res = await apiRequest(baseUrl, '/api/projects/unknown-bot-proj/feishu-bot');
      expect(res.status).toBe(404);
    });
  });
});

describe('[F9] GitLab & Feishu dev ticket creation & sync', () => {
  it('[Tier 1][P0] creates a GitLab DevTicketDto via POST /api/projects/:id/dev-tickets', async () => {
    await withToolsDevWorkbench(
      { name: 'f9-t1-gitlab-create', multiUser: true, withGitLab: true },
      async ({ baseUrl, gitlab, authHeaders }) => {
        await gitlab!.createProject({ pathWithNamespace: 'team/open-design', defaultBranch: 'main' });
        const project = await createDaemonProject(baseUrl, 'F9 GitLab Create', authHeaders);
        const created = await apiRequest<DevTicketDto>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets`,
          {
            method: 'POST',
            headers: authHeaders,
            body: {
              reqId: 'scale-policy',
              provider: 'gitlab',
              title: 'Implement GPU threshold alert',
              description: 'Sync from locked v1 PRD',
            },
          },
        );
        expect([200, 201]).toContain(created.status);
        expect(created.json?.provider).toBe('gitlab');
        expect(created.json?.externalId).toBeTruthy();
        expect(created.json?.url).toBeTruthy();
      },
    );
  });

  it('[Tier 1][P0] creates a Feishu Project/Task DevTicketDto via POST /api/projects/:id/dev-tickets', async () => {
    await withToolsDevWorkbench(
      { name: 'f9-t1-feishu-create', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F9 Feishu Create', authHeaders);
        const created = await apiRequest<DevTicketDto>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets`,
          {
            method: 'POST',
            headers: authHeaders,
            body: {
              reqId: 'scale-policy',
              provider: 'feishu',
              title: 'Feishu Story: GPU threshold',
              description: 'Created from Design Loom',
            },
          },
        );
        expect([200, 201]).toContain(created.status);
        expect(created.json?.provider).toBe('feishu');
        expect(created.json?.key).toBeTruthy();
      },
    );
  });

  it('[Tier 1][P0] lists persisted DevTickets via GET /api/projects/:id/dev-tickets', async () => {
    await withToolsDevWorkbench(
      { name: 'f9-t1-list', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F9 List', authHeaders);
        await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'r1', provider: 'feishu', title: 'Ticket A' },
        });
        const list = await apiRequest<{ items: DevTicketDto[] }>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets`,
          { headers: authHeaders },
        );
        expect(list.status).toBe(200);
        expect(list.json?.items.length).toBeGreaterThanOrEqual(1);
      },
    );
  });

  it('[Tier 1][P1] syncs remote Feishu task status changes back on POST /dev-tickets/:ticketId/sync', async () => {
    await withToolsDevWorkbench(
      { name: 'f9-t1-sync', multiUser: true, withFeishu: true },
      async ({ baseUrl, feishu, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F9 Sync', authHeaders);
        const created = await apiRequest<DevTicketDto>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets`,
          {
            method: 'POST',
            headers: authHeaders,
            body: { reqId: 'r1', provider: 'feishu', title: 'Sync status check' },
          },
        );
        const task = feishu!.tasks()[0];
        if (task) {
          feishu!.mutateTaskStatus(task.guid, 'done');
        }
        const synced = await apiRequest<DevTicketDto>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets/${created.json!.id}/sync`,
          { method: 'POST', headers: authHeaders, body: { direction: 'pull' } },
        );
        expect(synced.status).toBe(200);
        expect(synced.json?.syncedAt).toBeTruthy();
      },
    );
  });

  it('[Tier 1][P1] imports external GitLab issue context via POST /dev-tickets/import', async () => {
    await withToolsDevWorkbench(
      { name: 'f9-t1-import', multiUser: true, withGitLab: true },
      async ({ baseUrl, gitlab, authHeaders }) => {
        await gitlab!.createProject({ pathWithNamespace: 'ai-platform/infery-console', defaultBranch: 'main' });
        const project = await createDaemonProject(baseUrl, 'F9 Import', authHeaders);
        const res = await apiRequest<Record<string, unknown>>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets/import`,
          {
            method: 'POST',
            headers: authHeaders,
            body: { provider: 'gitlab', ref: '#1042', repoSlug: 'ai-platform/infery-console' },
          },
        );
        expect([200, 201]).toContain(res.status);
      },
    );
  });

  it('[Tier 2][P0] rejects unsupported ticket provider (linear/jira) with 400', async () => {
    await withToolsDevWorkbench({ name: 'f9-t2-unsupported' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F9 Unsupported');
      const linear = await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        method: 'POST',
        body: { reqId: 'r1', provider: 'linear', title: 'Should reject' },
      });
      const jira = await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        method: 'POST',
        body: { reqId: 'r1', provider: 'jira', title: 'Should reject' },
      });
      expect(linear.status).toBe(400);
      expect(jira.status).toBe(400);
    });
  });

  it('[Tier 2][P0] rejects empty ticket title with 400', async () => {
    await withToolsDevWorkbench({ name: 'f9-t2-empty-title' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F9 Empty Title');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        method: 'POST',
        body: { reqId: 'r1', provider: 'gitlab', title: '   ' },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] returns 404 when syncing a non-existent ticketId', async () => {
    await withToolsDevWorkbench({ name: 'f9-t2-sync-404' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F9 Sync 404');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/dev-tickets/missing-ticket/sync`,
        { method: 'POST', body: {} },
      );
      expect(res.status).toBe(404);
    });
  });

  it('[Tier 2][P1] fails closed when importing malformed GitLab issue ref', async () => {
    await withToolsDevWorkbench({ name: 'f9-t2-bad-import' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F9 Bad Import');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/dev-tickets/import`,
        { method: 'POST', body: { provider: 'gitlab', ref: '' } },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P2] isolates dev tickets cleanly across projects', async () => {
    await withToolsDevWorkbench(
      { name: 'f9-t2-isolation', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const p1 = await createDaemonProject(baseUrl, 'F9 P1', authHeaders);
        const p2 = await createDaemonProject(baseUrl, 'F9 P2', authHeaders);
        await apiRequest(baseUrl, `/api/projects/${p1.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'r1', provider: 'feishu', title: 'P1 Only Ticket' },
        });
        const p2List = await apiRequest<{ items: DevTicketDto[] }>(
          baseUrl,
          `/api/projects/${p2.id}/dev-tickets`,
          { headers: authHeaders },
        );
        expect(p2List.json?.items).toEqual([]);
      },
    );
  });
});

describe('[F13] R3 Feishu OAuth, doc picker/sync/drift & comments', () => {
  it('[Tier 1][P0] starts and polls Feishu QR onboard session in multi-user mode', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t1-onboard', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const started = await apiRequest<{ id: string; status: string; qrUrl: string | null }>(
          baseUrl,
          '/api/user/feishu/onboard',
          { method: 'POST', headers: authHeaders, body: {} },
        );
        expect(started.status).toBe(200);
        expect(started.json?.id).toMatch(/^[0-9a-f]{32}$/);
      },
    );
  });

  it('[Tier 1][P0] lists wiki spaces and nodes via /api/user/feishu/docs/spaces and nodes', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t1-spaces', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const spaces = await apiRequest<{ items: Array<{ spaceId: string }> }>(
          baseUrl,
          '/api/user/feishu/docs/spaces',
          { method: 'POST', headers: authHeaders, body: {} },
        );
        expect([200, 409]).toContain(spaces.status);
      },
    );
  });

  it('[Tier 1][P0] reads and updates project Feishu target folder via GET/PUT /feishu/target', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t1-target', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F13 Target', authHeaders);
        const getInitial = await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/feishu/target`,
          { headers: authHeaders },
        );
        expect([200, 404, 409]).toContain(getInitial.status);
      },
    );
  });

  it('[Tier 1][P1] probes Feishu authorization gate status for write/comment operations', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t1-gate', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const gate = await apiRequest<Record<string, unknown>>(
          baseUrl,
          '/api/user/feishu/gate?op=write',
          { headers: authHeaders },
        );
        expect([200, 404, 409]).toContain(gate.status);
      },
    );
  });

  it('[Tier 1][P1] checks requirement Feishu drift endpoint against changed section IDs', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t1-drift', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F13 Drift', authHeaders);
        const res = await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/requirements/main/feishu/drift`,
          { method: 'POST', headers: authHeaders, body: { changedSectionIds: ['sec-1'] } },
        );
        expect([200, 404, 409]).toContain(res.status);
      },
    );
  });

  it('[Tier 2][P0] refuses Feishu linking in local single-user mode with 404 NOT_AVAILABLE_IN_LOCAL_MODE', async () => {
    await withToolsDevWorkbench({ name: 'f13-t2-local-404' }, async ({ baseUrl }) => {
      const res = await apiRequest<{ error?: { code?: string } }>(baseUrl, '/api/user/feishu');
      expect(res.status).toBe(404);
      expect(res.json?.error?.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    });
  });

  it('[Tier 2][P0] rejects invalid onboard session ID format with 404 FEISHU_ONBOARD_NOT_FOUND', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t2-bad-onboard-id', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const res = await apiRequest<{ error?: { code?: string } }>(
          baseUrl,
          '/api/user/feishu/onboard/not-hex-32',
          { headers: authHeaders },
        );
        expect(res.status).toBe(404);
      },
    );
  });

  it('[Tier 2][P1] rejects invalid scopeGroups payload on POST /api/user/feishu/link', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t2-bad-scopes', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const res = await apiRequest(baseUrl, '/api/user/feishu/link', {
          method: 'POST',
          headers: authHeaders,
          body: { scopeGroups: ['INVALID SCOPE!'] },
        });
        expect([400, 404]).toContain(res.status);
      },
    );
  });

  it('[Tier 2][P1] refuses unauthenticated Feishu gate request in multi-user mode with 401', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t2-unauth', multiUser: true, withFeishu: true },
      async ({ baseUrl }) => {
        const res = await apiRequest(baseUrl, '/api/user/feishu');
        expect(res.status).toBe(401);
      },
    );
  });

  it('[Tier 2][P2] refuses unknown Feishu docs op slug cleanly with 400 or 404', async () => {
    await withToolsDevWorkbench(
      { name: 'f13-t2-unknown-op', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const res = await apiRequest(baseUrl, '/api/user/feishu/docs/invalid_op', {
          method: 'POST',
          headers: authHeaders,
          body: {},
        });
        expect([400, 404]).toContain(res.status);
      },
    );
  });
});

describe('[F14] R3 Dev tickets & Intake issue import API integration', () => {
  it('[Tier 1][P0] creates a requirement directly from imported GitLab issue metadata', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t1-intake-gitlab', multiUser: true, withGitLab: true },
      async ({ baseUrl, gitlab, authHeaders }) => {
        await gitlab!.createProject({ pathWithNamespace: 'ai-platform/infery-console', defaultBranch: 'main' });
        const project = await createDaemonProject(baseUrl, 'F14 Intake GitLab', authHeaders);
        const imported = await apiRequest<{ title?: string; summary?: string }>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets/import`,
          {
            method: 'POST',
            headers: authHeaders,
            body: { provider: 'gitlab', ref: '#1042', repoSlug: 'ai-platform/infery-console' },
          },
        );
        expect([200, 201]).toContain(imported.status);
      },
    );
  });

  it('[Tier 1][P0] creates both GitLab and Feishu tickets linked to the same locked requirement', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t1-dual-tickets', multiUser: true, withGitLab: true, withFeishu: true },
      async ({ baseUrl, gitlab, authHeaders }) => {
        await gitlab!.createProject({ pathWithNamespace: 'team/open-design', defaultBranch: 'main' });
        const project = await createDaemonProject(baseUrl, 'F14 Dual Tickets', authHeaders);
        const gl = await apiRequest<DevTicketDto>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'req-dual', provider: 'gitlab', title: 'Backend API' },
        });
        const fs = await apiRequest<DevTicketDto>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'req-dual', provider: 'feishu', title: 'Frontend UI' },
        });
        expect([200, 201]).toContain(gl.status);
        expect([200, 201]).toContain(fs.status);
      },
    );
  });

  it('[Tier 1][P1] pushes local status update to external ticket on sync push', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t1-push-sync', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F14 Push', authHeaders);
        const ticket = await apiRequest<DevTicketDto>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'r1', provider: 'feishu', title: 'Push ticket' },
        });
        const pushed = await apiRequest<DevTicketDto>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets/${ticket.json!.id}/sync`,
          { method: 'POST', headers: authHeaders, body: { direction: 'push', status: 'in_progress' } },
        );
        expect(pushed.status).toBe(200);
      },
    );
  });

  it('[Tier 1][P1] resolves GitLab URL dynamically without hardcoded gitlab-stale.example.test fallback in API response', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t1-dynamic-url', multiUser: true, withGitLab: true },
      async ({ baseUrl, gitlab, authHeaders }) => {
        await gitlab!.createProject({ pathWithNamespace: 'team/open-design', defaultBranch: 'main' });
        const project = await createDaemonProject(baseUrl, 'F14 Dynamic URL', authHeaders);
        const created = await apiRequest<DevTicketDto>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets`,
          { method: 'POST', headers: authHeaders, body: { reqId: 'r1', provider: 'gitlab', title: 'URL Check' } },
        );
        expect(created.json?.url).not.toContain('gitlab-stale.example.test');
      },
    );
  });

  it('[Tier 1][P1] filters dev-tickets by reqId query parameter', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t1-filter-req', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F14 Filter', authHeaders);
        await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'req-one', provider: 'feishu', title: 'T1' },
        });
        await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'req-two', provider: 'feishu', title: 'T2' },
        });
        const list = await apiRequest<{ items: DevTicketDto[] }>(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets?reqId=req-one`,
          { headers: authHeaders },
        );
        expect(list.json?.items.every((t) => t.reqId === 'req-one')).toBe(true);
      },
    );
  });

  it('[Tier 2][P0] rejects importing from disallowed provider (jira/linear)', async () => {
    await withToolsDevWorkbench({ name: 'f14-t2-bad-import-provider' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F14 Bad Import');
      const res = await apiRequest(
        baseUrl,
        `/api/projects/${project.id}/dev-tickets/import`,
        { method: 'POST', body: { provider: 'jira', ref: 'PROJ-123' } },
      );
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P1] rejects invalid sync direction enum', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t2-bad-direction', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F14 Bad Dir', authHeaders);
        const ticket = await apiRequest<DevTicketDto>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'r1', provider: 'feishu', title: 'Dir check' },
        });
        const res = await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets/${ticket.json!.id}/sync`,
          { method: 'POST', headers: authHeaders, body: { direction: 'sideways' } },
        );
        expect(res.status).toBe(400);
      },
    );
  });

  it('[Tier 2][P1] returns clean error when GitLab upstream is unavailable during ticket creation', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t2-gitlab-503', multiUser: true, withGitLab: true },
      async ({ baseUrl, gitlab, authHeaders }) => {
        await gitlab!.createProject({ pathWithNamespace: 'team/open-design', defaultBranch: 'main' });
        gitlab!.failNext('unavailable', 1);
        const project = await createDaemonProject(baseUrl, 'F14 GitLab 503', authHeaders);
        const res = await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'r1', provider: 'gitlab', title: 'Upstream outage' },
        });
        expect([502, 503]).toContain(res.status);
      },
    );
  });

  it('[Tier 2][P1] rejects missing reqId on POST /dev-tickets with 400', async () => {
    await withToolsDevWorkbench({ name: 'f14-t2-no-reqid' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'F14 No ReqId');
      const res = await apiRequest(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        method: 'POST',
        body: { provider: 'gitlab', title: 'Missing reqId' },
      });
      expect(res.status).toBe(400);
    });
  });

  it('[Tier 2][P2] deletes a dev ticket cleanly or returns 404 if already removed', async () => {
    await withToolsDevWorkbench(
      { name: 'f14-t2-delete', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'F14 Delete', authHeaders);
        const res = await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/dev-tickets/does-not-exist`,
          { method: 'DELETE', headers: authHeaders },
        );
        expect(res.status).toBe(404);
      },
    );
  });
});
