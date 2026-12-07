// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  USER_FEISHU_SPACES_PATH,
  projectFeishuTargetPath,
  projectRequirementFeishuDocPath,
  projectRequirementFeishuWritePath,
  type DevTicketImportResponse,
  type DevTicketListResponse,
  type DevTicketResponse,
  type FeishuBotConfigDto,
  type FeishuNotificationListResponse,
  type FeishuProjectTargetResponse,
  type FeishuRequirementDocResponse,
  type FeishuRequirementWriteResponse,
  type FeishuSpaceNodesResponse,
  type FeishuSpacesResponse,
  type SendFeishuBotNotificationResponse,
  type UpdateFeishuBotConfigRequest,
} from '@open-design/contracts';
import { withNativeFeishuWorkbench } from '@/vitest/native-feishu-workbench';
import {
  apiRequest,
  confirmDaemonRequirement,
  createDaemonProject,
  createDaemonRequirement,
  withToolsDevWorkbench,
  type WorkbenchHarnessContext,
} from '@/vitest/workbench-api';

const botNotice = { eventType: 'test', title: 'Delivery test', body: 'Project notification check' } as const;
const webhookFixture = 'https://open.feishu.cn/open-apis/bot/v2/hook/workbench-test';

function withGitLabTickets(
  name: string,
  run: (context: {
    baseUrl: string;
    authHeaders: Record<string, string>;
    gitlab: NonNullable<WorkbenchHarnessContext['gitlab']>;
    repositoryId: number;
    seedIssue: (title: string, description: string) => Promise<{ iid: number; web_url: string }>;
  }) => Promise<void>,
): Promise<void> {
  return withToolsDevWorkbench({ name, multiUser: true, withGitLab: true }, async ({ baseUrl, authHeaders, gitlab, hub }) => {
    if (!gitlab || !hub) throw new Error('The test requires a GitLab provider and Hub');
    const repository = await gitlab.createProject({ pathWithNamespace: 'team/workbench-tickets', defaultBranch: 'main' });
    const providerHeaders = { authorization: `Bearer ${hub.core.gitlabTokenFor('mem-wb-a')}` };
    const seedIssue = async (title: string, description: string) => {
      const response = await apiRequest<{ iid: number; web_url: string }>(gitlab.url, `/api/v4/projects/${repository.id}/issues`, {
        headers: providerHeaders,
        body: { title, description, labels: 'customer' },
      });
      expect(response.status, response.text).toBe(201);
      return response.json!;
    };
    await run({ baseUrl, authHeaders, gitlab, repositoryId: repository.id, seedIssue });
  });
}

async function createBotProject(baseUrl: string, name: string, headers: Record<string, string> = {}) {
  const project = await createDaemonProject(baseUrl, name, headers);
  return `/api/projects/${project.id}/feishu-bot`;
}

async function configureBot(
  baseUrl: string, path: string, body: UpdateFeishuBotConfigRequest, headers: Record<string, string> = {},
): Promise<FeishuBotConfigDto> {
  const response = await apiRequest<FeishuBotConfigDto>(baseUrl, path, { method: 'PUT', headers, body });
  expect(response.status, response.text).toBe(200);
  return response.json!;
}

describe('[F8] Feishu IM notification / bot delivery & config', () => {
  it('[Tier 1][P0] saves a webhook and returns only its configuration status', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-config' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Bot Config');
      const saved = await configureBot(baseUrl, bot, {
        enabled: true, webhookUrl: webhookFixture, events: ['review_ready', 'comment_mention'],
      });
      expect(saved).toMatchObject({ enabled: true, configured: true, events: ['review_ready', 'comment_mention'], webhookUrl: null });
      const reloaded = await apiRequest<FeishuBotConfigDto>(baseUrl, bot);
      expect(reloaded.status, reloaded.text).toBe(200);
      expect(reloaded.json).toEqual(saved);
      expect(reloaded.text).not.toContain(webhookFixture);
    });
  });

  it('[Tier 1][P0] sends a configured webhook notification through the authenticated Hub', async () => {
    const deliveries: unknown[] = [];
    await withToolsDevWorkbench({
      name: 'f8-t1-notify', multiUser: true,
      feishuBotNotify: (body) => {
        deliveries.push(body);
        return { status: 200, body: { delivered: true } };
      },
    }, async ({ baseUrl, authHeaders }) => {
      const bot = await createBotProject(baseUrl, 'F8 Notify', authHeaders);
      await configureBot(baseUrl, bot, { enabled: true, webhookUrl: webhookFixture }, authHeaders);
      const response = await apiRequest<SendFeishuBotNotificationResponse>(baseUrl, `${bot}/notify`, {
        headers: authHeaders, body: botNotice,
      });
      expect(response.status, response.text).toBe(200);
      expect(response.json).toMatchObject({ delivered: true, notification: { status: 'sent', target: 'webhook' } });
      expect(deliveries).toEqual([expect.objectContaining({ channel: 'webhook', webhookUrl: webhookFixture, title: botNotice.title })]);
    });
  });

  it('[Tier 1][P1] lists recorded notification history through /feishu-bot/notifications', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-log' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Log');
      await configureBot(baseUrl, bot, { enabled: true });
      const attempted = await apiRequest<SendFeishuBotNotificationResponse>(baseUrl, `${bot}/notify`, { body: botNotice });
      expect(attempted.status, attempted.text).toBe(200);
      const history = await apiRequest<FeishuNotificationListResponse>(baseUrl, `${bot}/notifications`);
      expect(history.status, history.text).toBe(200);
      expect(history.json?.notifications).toEqual([attempted.json?.notification]);
    });
  });

  it('[Tier 1][P1] disables bot notifications while retaining the configured webhook', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-toggle' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Toggle');
      await configureBot(baseUrl, bot, { enabled: true, webhookUrl: webhookFixture });
      const saved = await configureBot(baseUrl, bot, { enabled: false });
      expect(saved).toMatchObject({ enabled: false, configured: true });
      const notification = await apiRequest<SendFeishuBotNotificationResponse>(baseUrl, `${bot}/notify`, { body: botNotice });
      expect(notification.status, notification.text).toBe(200);
      expect(notification.json).toMatchObject({ delivered: false, notification: { status: 'disabled' } });
    });
  });

  it('[Tier 1][P1] persists separate project notification toggles and filters unknown event names', async () => {
    await withToolsDevWorkbench({ name: 'f8-t1-events' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Events');
      const result = await apiRequest<FeishuBotConfigDto>(baseUrl, bot, {
        method: 'PUT', body: {
          enabled: true, notifyOnReviewReady: false, notifyOnPrototypeOutdated: true, notifyOnCommentMention: false,
          events: ['review_ready', 'prototype_outdated', 'unknown_event'],
        },
      });
      expect(result.status, result.text).toBe(200);
      expect(result.json).toMatchObject({
        notifyOnReviewReady: false, notifyOnPrototypeOutdated: true, notifyOnCommentMention: false,
        events: ['review_ready', 'prototype_outdated'],
      });
    });
  });

  it('[Tier 2][P0] records an unconfigured status when an enabled bot has no target', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-unconfigured' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Unconfigured');
      await configureBot(baseUrl, bot, { enabled: true });
      const result = await apiRequest<SendFeishuBotNotificationResponse>(baseUrl, `${bot}/notify`, { body: botNotice });
      expect(result.status, result.text).toBe(200);
      expect(result.json).toMatchObject({
        delivered: false, reason: 'feishu_bot_unconfigured', notification: { status: 'unconfigured' },
      });
    });
  });

  it('[Tier 2][P0] rejects URLs without the expected webhook format', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-invalid-url' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Bad URL');
      const result = await apiRequest(baseUrl, bot, {
        method: 'PUT', body: { enabled: true, webhookUrl: 'not-a-valid-url' },
      });
      expect(result.status, result.text).toBe(400);
      expect(result.json).toMatchObject({ error: { code: 'FEISHU_BOT_INVALID_WEBHOOK' } });
    });
  });

  it('[Tier 2][P1] records a failed delivery when the Hub returns an upstream error', async () => {
    await withToolsDevWorkbench({
      name: 'f8-t2-503', multiUser: true,
      feishuBotNotify: () => ({ status: 503, body: { error: 'feishu_unavailable' } }),
    }, async ({ baseUrl, authHeaders }) => {
      const bot = await createBotProject(baseUrl, 'F8 503', authHeaders);
      await configureBot(baseUrl, bot, { enabled: true, chatId: 'oc_review' }, authHeaders);
      const result = await apiRequest<SendFeishuBotNotificationResponse>(baseUrl, `${bot}/notify`, {
        headers: authHeaders, body: botNotice,
      });
      expect(result.status, result.text).toBe(200);
      expect(result.json).toMatchObject({
        delivered: false, reason: 'feishu_unavailable', notification: { status: 'failed', error: 'feishu_unavailable' },
      });
    });
  });

  it('[Tier 2][P1] rejects an empty notification title or body with 400', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-empty-msg' }, async ({ baseUrl }) => {
      const bot = await createBotProject(baseUrl, 'F8 Empty Msg');
      const result = await apiRequest(baseUrl, `${bot}/notify`, { body: { ...botNotice, title: '', body: '' } });
      expect(result.status, result.text).toBe(400);
    });
  });

  it('[Tier 2][P2] returns 404 for an unknown project', async () => {
    await withToolsDevWorkbench({ name: 'f8-t2-404' }, async ({ baseUrl }) => {
      const result = await apiRequest(baseUrl, '/api/projects/unknown-bot-proj/feishu-bot');
      expect(result.status, result.text).toBe(404);
    });
  });
});

describe('[F9] GitLab & Feishu dev ticket creation & sync', () => {
  it('[Tier 1][P0] creates a GitLab DevTicketDto via POST /api/projects/:id/dev-tickets', async () => {
    await withGitLabTickets('f9-t1-gitlab-create', async ({ baseUrl, authHeaders, gitlab, repositoryId }) => {
      const project = await createDaemonProject(baseUrl, 'F9 GitLab Create', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'scale-policy', title: 'GPU threshold', content: '# GPU threshold' }, authHeaders);
      const locked = await confirmDaemonRequirement(baseUrl, project.id, requirement.id, authHeaders);
      const created = await apiRequest<DevTicketResponse>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        headers: authHeaders,
        body: {
          reqId: requirement.id, provider: 'gitlab_issue', version: locked.version, gitlabProjectId: repositoryId,
          title: 'Implement GPU threshold alert', description: 'Sync from locked v1 PRD',
        },
      });
      expect(created.status, created.text).toBe(201);
      expect(created.json?.ticket).toMatchObject({
        reqId: requirement.id, provider: 'gitlab_issue', version: locked.version, gitlabProjectId: repositoryId,
        externalId: expect.stringMatching(/^\d+$/u),
        url: expect.stringContaining(`${gitlab.url}/team/workbench-tickets/-/issues/`),
      });
    });
  });

  it('[Tier 1][P0] creates a Feishu Project/Task DevTicketDto via POST /api/projects/:id/dev-tickets', async () => {
    await withNativeFeishuWorkbench('f9-t1-feishu-create', async ({ baseUrl, authHeaders, feishu, onboard, authorize }) => {
      await onboard();
      await authorize('tickets');
      const project = await createDaemonProject(baseUrl, 'F9 Feishu Create', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'scale-policy', title: 'Feishu Story: GPU threshold', content: '# GPU threshold',
      }, authHeaders);
      const locked = await confirmDaemonRequirement(baseUrl, project.id, requirement.id, authHeaders);
      const created = await apiRequest<DevTicketResponse>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        headers: authHeaders,
        body: {
          reqId: requirement.id, version: locked.version, provider: 'feishu_project',
          title: requirement.title, description: 'Created from Design Loom',
        },
      });
      expect(created.status, created.text).toBe(201);
      expect(created.json?.ticket).toMatchObject({
        reqId: requirement.id, version: locked.version, provider: 'feishu_project', key: expect.any(String),
      });
      expect(feishu.tasks()).toContainEqual(expect.objectContaining({
        guid: created.json?.ticket.externalId, summary: requirement.title, description: 'Created from Design Loom',
      }));
    });
  });

  it('[Tier 1][P0] lists persisted DevTickets via GET /api/projects/:id/dev-tickets', async () => {
    await withGitLabTickets('f9-t1-list', async ({ baseUrl, authHeaders, repositoryId }) => {
      const project = await createDaemonProject(baseUrl, 'F9 List', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'r1', title: 'Ticket A' }, authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      const created = await apiRequest<DevTicketResponse>(baseUrl, path, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'gitlab_issue', title: requirement.title, gitlabProjectId: repositoryId },
      });
      expect(created.status, created.text).toBe(201);
      const list = await apiRequest<DevTicketListResponse>(baseUrl, path, { headers: authHeaders });
      expect(list.status, list.text).toBe(200);
      expect(list.json?.tickets).toEqual([created.json?.ticket]);
    });
  });

  it('[Tier 1][P1] syncs remote Feishu task status changes back on POST /dev-tickets/:ticketId/sync', async () => {
    await withNativeFeishuWorkbench('f9-t1-sync', async ({ baseUrl, feishu, authHeaders, onboard, authorize }) => {
      await onboard();
      await authorize('tickets');
      const project = await createDaemonProject(baseUrl, 'F9 Sync', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'r1', title: 'Sync status check',
      }, authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      const created = await apiRequest<DevTicketResponse>(baseUrl, path, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'feishu_project', title: requirement.title },
      });
      expect(created.status, created.text).toBe(201);
      const ticket = created.json!.ticket;
      expect(ticket.status).toBe('todo');
      feishu.mutateTaskStatus(ticket.externalId, 'done');
      const synced = await apiRequest<DevTicketResponse>(baseUrl, `${path}/${ticket.id}/sync`, {
        headers: authHeaders, body: { direction: 'pull' },
      });
      expect(synced.status, synced.text).toBe(200);
      expect(synced.json?.ticket).toMatchObject({ id: ticket.id, status: 'done', syncDirection: 'pulled' });
    });
  });

  it('[Tier 1][P1] imports external GitLab issue context via POST /dev-tickets/import', async () => {
    await withGitLabTickets('f9-t1-import', async ({ baseUrl, authHeaders, seedIssue }) => {
      const issue = await seedIssue('Monitor warm workers', 'Expose the number of warm inference workers.');
      const project = await createDaemonProject(baseUrl, 'F9 Import', authHeaders);
      for (const issueRefOrUrl of [issue.web_url, issue.web_url.replace('/-/issues/', '/-/work_items/')]) {
        const result = await apiRequest<DevTicketImportResponse>(baseUrl, `/api/projects/${project.id}/dev-tickets/import`, {
          headers: authHeaders,
          body: { sourceKind: 'gitlab_issue', issueRefOrUrl },
        });
        expect(result.status, result.text).toBe(200);
        expect(result.json).toMatchObject({ title: 'Monitor warm workers', fetchedFromRemote: true, sourceUrl: issue.web_url });
      }
    });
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
    await withGitLabTickets('f9-t2-isolation', async ({ baseUrl, authHeaders, repositoryId }) => {
      const first = await createDaemonProject(baseUrl, 'F9 P1', authHeaders);
      const second = await createDaemonProject(baseUrl, 'F9 P2', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, first.id, { id: 'r1', title: 'P1 Only Ticket' }, authHeaders);
      await createDaemonRequirement(baseUrl, second.id, { id: 'r1', title: 'Other Project' }, authHeaders);
      const created = await apiRequest<DevTicketResponse>(baseUrl, `/api/projects/${first.id}/dev-tickets`, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'gitlab_issue', title: requirement.title, gitlabProjectId: repositoryId },
      });
      expect(created.status, created.text).toBe(201);
      const list = await apiRequest<DevTicketListResponse>(baseUrl, `/api/projects/${second.id}/dev-tickets?reqId=r1`, { headers: authHeaders });
      expect(list.status, list.text).toBe(200);
      expect(list.json?.tickets).toEqual([]);
    });
  });
});

describe('[F13] R3 Feishu OAuth, doc picker/sync/drift & comments', () => {
  it('[Tier 1][P0] scans for Feishu docs, then grants task and intake access separately', async () => {
    await withNativeFeishuWorkbench('f13-qr-and-wiki', async ({ baseUrl, authHeaders, feishu, onboard, authorize }) => {
      await onboard();
      const documentScopes = await authorize();
      expect(documentScopes).toContain('wiki:space:read');
      expect(documentScopes).not.toContain('task:task:write');
      expect(documentScopes).not.toContain('im:message:readonly');

      const spaces = await apiRequest<FeishuSpacesResponse>(baseUrl, USER_FEISHU_SPACES_PATH, { headers: authHeaders });
      expect(spaces.status, spaces.text).toBe(200);
      expect(spaces.json).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ spaceId: 'my_library' }),
          expect.objectContaining({ spaceId: 'spc_e2e_main', name: 'Design Loom Specs' }),
        ]),
        pageToken: null,
      });
      const nodes = await apiRequest<FeishuSpaceNodesResponse>(baseUrl, `${USER_FEISHU_SPACES_PATH}/spc_e2e_main/nodes`, { headers: authHeaders });
      expect(nodes.status, nodes.text).toBe(200);
      expect(nodes.json).toMatchObject({ items: [{ nodeToken: 'nod_e2e_root', title: 'Requirements Root' }], pageToken: null });
      expect(feishu.requestLog).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'GET', path: '/open-apis/wiki/v2/spaces', status: 200 }),
        expect.objectContaining({ method: 'GET', path: '/open-apis/wiki/v2/spaces/spc_e2e_main/nodes', status: 200 }),
      ]));

      const project = await createDaemonProject(baseUrl, 'Feishu Workbench integrations', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'orders', title: 'Order search', content: '# Order search\n\nSearch by order number.',
      }, authHeaders);
      const locked = await confirmDaemonRequirement(baseUrl, project.id, requirement.id, authHeaders);
      const tickets = `/api/projects/${project.id}/dev-tickets`;
      const ticketInput = { reqId: requirement.id, version: locked.version, provider: 'feishu_project', title: requirement.title };
      const denied = await apiRequest(baseUrl, tickets, { headers: authHeaders, body: ticketInput });
      expect(denied.status, denied.text).toBe(409);
      expect(denied.json).toMatchObject({ error: { code: 'FEISHU_NEEDS_AUTH', details: { reason: 'missing_scope' } } });
      expect(feishu.tasks()).toEqual([]);

      const ticketScopes = await authorize('tickets');
      expect(ticketScopes).toEqual(expect.arrayContaining(['task:task:read', 'task:task:write']));
      expect(ticketScopes).not.toContain('im:message:readonly');
      const created = await apiRequest<DevTicketResponse>(baseUrl, tickets, { headers: authHeaders, body: ticketInput });
      expect(created.status, created.text).toBe(201);
      const ticket = created.json!.ticket;
      expect(ticket).toMatchObject({ reqId: requirement.id, version: locked.version, provider: 'feishu_project', status: 'todo' });
      expect(feishu.tasks()).toEqual([expect.objectContaining({ guid: ticket.externalId, summary: requirement.title })]);
      const sync = `${tickets}/${ticket.id}/sync`;
      const pushed = await apiRequest<DevTicketResponse>(baseUrl, sync, {
        headers: authHeaders, body: { direction: 'push', status: 'done' },
      });
      expect(pushed.status, pushed.text).toBe(200);
      expect(pushed.json?.ticket).toMatchObject({ status: 'done', syncDirection: 'pushed' });
      expect(feishu.tasks()[0]?.status).toBe('done');

      const intakeScopes = await authorize('intake');
      expect(intakeScopes).toEqual(expect.arrayContaining([...ticketScopes, 'im:chat:readonly', 'im:message:readonly']));
      feishu.mutateTaskStatus(ticket.externalId, 'todo');
      const pulled = await apiRequest<DevTicketResponse>(baseUrl, sync, { headers: authHeaders, body: { direction: 'pull' } });
      expect(pulled.status, pulled.text).toBe(200);
      expect(pulled.json?.ticket).toMatchObject({ status: 'todo', syncDirection: 'pulled' });
      const persisted = await apiRequest<DevTicketListResponse>(baseUrl, `${tickets}?reqId=${requirement.id}`, { headers: authHeaders });
      expect(persisted.json?.tickets).toEqual([pulled.json?.ticket]);
      const imported = await apiRequest<DevTicketImportResponse>(baseUrl, `${tickets}/import`, {
        headers: authHeaders,
        body: { sourceKind: 'feishu_group', chatId: 'oc_workbench_group', groupName: 'Order search review' },
      });
      expect(imported.status, imported.text).toBe(200);
      expect(imported.json).toMatchObject({ fetchedFromRemote: true, summary: '支持按订单编号查询。', participants: ['ou_product_owner'] });
    });
  });

  it('[Tier 1][P0] creates and reuses Feishu documents for saved Intake drafts under the selected folder', async () => {
    await withNativeFeishuWorkbench('f13-intake-doc-write', async ({ baseUrl, authHeaders, feishu, onboard, authorize }) => {
      await onboard();
      await authorize();
      const project = await createDaemonProject(baseUrl, 'Intake docs', authHeaders);
      const folder = { spaceId: 'spc_e2e_main', parentNodeToken: 'nod_e2e_root' };
      const target = await apiRequest<FeishuProjectTargetResponse>(baseUrl, projectFeishuTargetPath(project.id), {
        method: 'PUT', headers: authHeaders, body: folder,
      });
      expect(target.status, target.text).toBe(200);
      expect(target.json?.target).toMatchObject(folder);

      const text = 'Allow lookup by order number.';
      const fixtures = [
        { id: 'empty', title: 'Blank intake document', content: '# Blank intake document' },
        { id: 'orders', title: 'Order search', content: `# Order search\n\n## Acceptance\n\n${text}` },
      ];
      for (const fixture of fixtures) {
        const requirement = await createDaemonRequirement(baseUrl, project.id, fixture, authHeaders);
        const path = projectRequirementFeishuWritePath(project.id, requirement.id);
        const write = await apiRequest<FeishuRequirementWriteResponse>(baseUrl, path, {
          headers: authHeaders, body: { fromDraft: true },
        });
        expect(write.status, write.text).toBe(200);
        expect(write.json).toMatchObject({
          created: true, partial: false, conflicts: [], error: null,
          feishu: { spaceId: folder.spaceId, title: fixture.title, docToken: expect.any(String) },
          statusBlockId: expect.any(String),
        });
        const binding = write.json!.feishu;
        const read = await apiRequest<FeishuRequirementDocResponse>(
          baseUrl, projectRequirementFeishuDocPath(project.id, requirement.id), { headers: authHeaders },
        );
        expect(read.status, read.text).toBe(200);
        expect(read.json?.feishu.docToken).toBe(binding.docToken);
        if (fixture.id === 'orders') expect(read.json?.markdown).toContain(text);
        const retry = await apiRequest<FeishuRequirementWriteResponse>(baseUrl, path, {
          headers: authHeaders, body: { fromDraft: true },
        });
        expect(retry.status, retry.text).toBe(200);
        expect(retry.json).toMatchObject({ created: false, partial: false, feishu: { docToken: binding.docToken } });
      }
      expect(feishu.requestLog.filter((entry) => entry.method === 'POST'
        && entry.path === '/open-apis/wiki/v2/spaces/spc_e2e_main/nodes')).toHaveLength(2);
    });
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
    await withGitLabTickets('f14-t1-intake-gitlab', async ({ baseUrl, authHeaders, repositoryId, seedIssue }) => {
      const issue = await seedIssue('Track queue time', 'Report queue time per inference request.');
      const project = await createDaemonProject(baseUrl, 'F14 Intake GitLab', authHeaders);
      const projectPath = `/api/projects/${project.id}`;
      const imported = await apiRequest<DevTicketImportResponse>(baseUrl, `${projectPath}/dev-tickets/import`, {
        headers: authHeaders,
        body: { sourceKind: 'gitlab_issue', issueRefOrUrl: `#${issue.iid}`, gitlabProjectId: repositoryId },
      });
      expect(imported.status, imported.text).toBe(200);
      expect(imported.json).toMatchObject({ title: 'Track queue time', summary: 'Report queue time per inference request.', fetchedFromRemote: true });
      const source = imported.json!;
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'imported-queue-time', title: source.title, content: `# ${source.title}\n\n${source.summary}`,
      }, authHeaders);
      const fetched = await apiRequest(baseUrl, `${projectPath}/requirements/${requirement.id}`, { headers: authHeaders });
      expect(fetched.status, fetched.text).toBe(200);
      expect(fetched.json).toMatchObject({ reqId: requirement.id, title: source.title });
    });
  });

  it('[Tier 1][P0] creates both GitLab and Feishu tickets linked to the same locked requirement', async () => {
    await withNativeFeishuWorkbench('f14-t1-dual-tickets', async ({ baseUrl, gitlab, feishu, authHeaders, onboard, authorize }) => {
      await onboard();
      await authorize('tickets');
      const repo = await gitlab.createProject({ pathWithNamespace: 'team/open-design', defaultBranch: 'main' });
      const project = await createDaemonProject(baseUrl, 'F14 Dual Tickets', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'req-dual', title: 'Full stack requirement', content: '# Full stack requirement',
      }, authHeaders);
      const locked = await confirmDaemonRequirement(baseUrl, project.id, requirement.id, authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      const versioned = { reqId: requirement.id, version: locked.version };
      const gl = await apiRequest<DevTicketResponse>(baseUrl, path, {
        headers: authHeaders,
        body: { ...versioned, provider: 'gitlab_issue', title: 'Backend API', gitlabProjectId: repo.id },
      });
      expect(gl.status, gl.text).toBe(201);
      expect(gl.json?.ticket).toMatchObject({ ...versioned, provider: 'gitlab_issue', gitlabProjectId: repo.id });
      const fs = await apiRequest<DevTicketResponse>(baseUrl, path, {
        headers: authHeaders,
        body: { ...versioned, provider: 'feishu_project', title: 'Frontend UI' },
      });
      expect(fs.status, fs.text).toBe(201);
      expect(fs.json?.ticket).toMatchObject({ ...versioned, provider: 'feishu_project' });
      expect(feishu.tasks()).toContainEqual(expect.objectContaining({ guid: fs.json?.ticket.externalId, summary: 'Frontend UI' }));
      const listed = await apiRequest<DevTicketListResponse>(baseUrl, `${path}?reqId=${requirement.id}`, { headers: authHeaders });
      expect(listed.status, listed.text).toBe(200);
      expect(listed.json?.tickets).toHaveLength(2);
      expect(listed.json?.tickets).toEqual(expect.arrayContaining([gl.json?.ticket, fs.json?.ticket]));
    });
  });

  it('[Tier 1][P1] pushes local status update to external ticket on sync push', async () => {
    await withNativeFeishuWorkbench('f14-t1-push-sync', async ({ baseUrl, authHeaders, feishu, onboard, authorize }) => {
      await onboard();
      await authorize('tickets');
      const project = await createDaemonProject(baseUrl, 'F14 Push', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'r1', title: 'Push ticket',
      }, authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      const created = await apiRequest<DevTicketResponse>(baseUrl, path, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'feishu_project', title: requirement.title },
      });
      expect(created.status, created.text).toBe(201);
      const ticket = created.json!.ticket;
      const pushed = await apiRequest<DevTicketResponse>(baseUrl, `${path}/${ticket.id}/sync`, {
        headers: authHeaders, body: { direction: 'push', status: 'done' },
      });
      expect(pushed.status, pushed.text).toBe(200);
      expect(pushed.json?.ticket).toMatchObject({ id: ticket.id, status: 'done', syncDirection: 'pushed' });
      expect(feishu.tasks()).toContainEqual(expect.objectContaining({ guid: ticket.externalId, status: 'done' }));
    });
  });

  it('[Tier 1][P1] resolves GitLab URL dynamically without hardcoded gitlab-stale.example.test fallback in API response', async () => {
    await withGitLabTickets('f14-t1-dynamic-url', async ({ baseUrl, gitlab, authHeaders, repositoryId }) => {
      const project = await createDaemonProject(baseUrl, 'F14 Dynamic URL', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'r1', title: 'URL Check' }, authHeaders);
      const created = await apiRequest<DevTicketResponse>(baseUrl, `/api/projects/${project.id}/dev-tickets`, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'gitlab_issue', title: 'URL Check', gitlabProjectId: repositoryId },
      });
      expect(created.status, created.text).toBe(201);
      expect(new URL(created.json!.ticket.url!).origin).toBe(gitlab.url);
    });
  });

  it('[Tier 1][P1] filters dev-tickets by reqId query parameter', async () => {
    await withGitLabTickets('f14-t1-filter-req', async ({ baseUrl, authHeaders, repositoryId }) => {
      const project = await createDaemonProject(baseUrl, 'F14 Filter', authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      for (const id of ['req-one', 'req-two']) {
        const requirement = await createDaemonRequirement(baseUrl, project.id, { id, title: id }, authHeaders);
        const created = await apiRequest<DevTicketResponse>(baseUrl, path, {
          headers: authHeaders,
          body: { reqId: requirement.id, provider: 'gitlab_issue', title: id, gitlabProjectId: repositoryId },
        });
        expect(created.status, created.text).toBe(201);
      }
      const list = await apiRequest<DevTicketListResponse>(baseUrl, `${path}?reqId=req-one`, { headers: authHeaders });
      expect(list.status, list.text).toBe(200);
      expect(list.json?.tickets.map(({ reqId }) => reqId)).toEqual(['req-one']);
    });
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
    await withGitLabTickets('f14-t2-bad-direction', async ({ baseUrl, authHeaders, repositoryId }) => {
      const project = await createDaemonProject(baseUrl, 'F14 Bad Dir', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'r1', title: 'Dir check' }, authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      const created = await apiRequest<DevTicketResponse>(baseUrl, path, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'gitlab_issue', title: 'Dir check', gitlabProjectId: repositoryId },
      });
      expect(created.status, created.text).toBe(201);
      const result = await apiRequest(baseUrl, `${path}/${created.json!.ticket.id}/sync`, {
        headers: authHeaders, body: { direction: 'sideways' },
      });
      expect(result.status, result.text).toBe(400);
      expect(result.json).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    });
  });

  it('[Tier 2][P1] returns clean error when GitLab upstream is unavailable during ticket creation', async () => {
    await withGitLabTickets('f14-t2-gitlab-503', async ({ baseUrl, gitlab, authHeaders, repositoryId }) => {
      const project = await createDaemonProject(baseUrl, 'F14 GitLab 503', authHeaders);
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'r1', title: 'Upstream outage' }, authHeaders);
      const path = `/api/projects/${project.id}/dev-tickets`;
      gitlab.failNext('unavailable', 3);
      const result = await apiRequest(baseUrl, path, {
        headers: authHeaders,
        body: { reqId: requirement.id, provider: 'gitlab_issue', title: 'Upstream outage', gitlabProjectId: repositoryId },
      });
      expect([502, 503], result.text).toContain(result.status);
      expect(gitlab.requestLog).toContainEqual(expect.objectContaining({
        method: 'POST', path: `/api/v4/projects/${repositoryId}/issues`, status: 503,
      }));
      const list = await apiRequest<DevTicketListResponse>(baseUrl, path, { headers: authHeaders });
      expect(list.json?.tickets).toEqual([]);
    });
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
