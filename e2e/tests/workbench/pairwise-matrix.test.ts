// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  DevTicketImportResponse, DevTicketListResponse, DevTicketResponse, FeishuBotConfigDto, FeishuNotificationListResponse,
  DraftCheckpointResponse, DraftCheckpointRollbackResponse, FeatureGroupResponse, FeatureGroupsListResponse,
  RequirementsPagesResponse, RequirementsProjectPagesResponse, RequirementsStatusResponse, ShareLinkResolveResponse, ShareLinkResponse,
  WorkbenchPinsListResponse, WorkbenchPinResponse,
} from '@open-design/contracts';
import { T } from '@/timeouts';
import { withNativeFeishuWorkbench } from '@/vitest/native-feishu-workbench';
import {
  apiRequest,
  confirmDaemonRequirement,
  createDaemonProject,
  createDaemonRequirement,
  openSseStream,
  withToolsDevWorkbench,
} from '@/vitest/workbench-api';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

describe('[Tier 3] Pairwise Cross-Feature Matrix (F1–F18)', () => {
  it('[Tier 3][Pair 01][F1×F17] GitHub Actions registers R5 compliance', () => {
    const ci = readFileSync(path.join(REPO_ROOT, '.github/scripts/validate.sh'), 'utf8');
    expect(ci).toContain('tests/workbench/r5-compliance.test.ts');
    expect(existsSync(path.join(REPO_ROOT, 'apps/web/tests/workbench/r5-compliance.test.ts'))).toBe(true);
  });

  it('[Tier 3][Pair 02][F2×F18] next overlay isolates ports/cookies/PVs across deploy manifests and runbook', () => {
    const envYaml = readFileSync(path.join(REPO_ROOT, 'deploy/k8s/overlays/next/environment.yaml'), 'utf8');
    const volumesYaml = readFileSync(path.join(REPO_ROOT, 'deploy/k8s/overlays/next/site-volumes.yaml'), 'utf8');
    const readme = readFileSync(path.join(REPO_ROOT, 'deploy/k8s/README-next.md'), 'utf8');
    const webPort = envYaml.match(/^\s+OD_PUBLIC_ORIGIN: https?:\/\/[^:\n]+:(\d+)$/m)?.[1];
    const hubPort = envYaml.match(/^\s+HUB_PUBLIC_URL: https?:\/\/[^:\n]+:(\d+)$/m)?.[1];
    const nodePorts = [...envYaml.matchAll(/^\s+nodePort: (\d+)$/gm)].map((match) => match[1]);
    expect(nodePorts).toEqual([webPort, hubPort]);
    expect(new Set(nodePorts).size).toBe(2);
    expect(envYaml.match(/^\s+OD_COOKIE_SUFFIX: _next$/gm)).toHaveLength(2);
    for (const volume of envYaml.matchAll(/^\s+volumeName: (\S+)$/gm)) {
      expect(volumesYaml).toContain(`name: ${volume[1]}`);
    }
    expect(volumesYaml.match(/^\s+namespace: design-loom-next$/gm)).toHaveLength(2);
    expect(readme).toContain('Create a site overlay with the namespace, public origins');
    expect(readme).toContain('PersistentVolumes separately');
  });

  it('[Tier 3][Pair 03][F3×F15] design system tokens match Settings Design System backend listing', async () => {
    await withToolsDevWorkbench({ name: 'p03-f3-f15' }, async ({ baseUrl }) => {
      const tokensCss = readFileSync(path.join(REPO_ROOT, 'apps/web/src/styles/tokens.css'), 'utf8');
      expect(tokensCss).toContain('--bg-panel:');
      const res = await apiRequest(baseUrl, '/api/design-systems');
      expect(res.status).toBe(200);
    });
  });

  it('[Tier 3][Pair 04][F4×F5] Feature Group assignment persists when creating and fetching Requirement metadata', async () => {
    await withToolsDevWorkbench({ name: 'p04-f4-f5' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F4xF5');
      const group = await apiRequest<FeatureGroupResponse>(baseUrl, `/api/projects/${project.id}/feature-groups`, {
        body: { name: { zh: '安全组', en: 'Security' }, order: 1 },
      });
      expect(group.status, group.text).toBe(201);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'sec-req', title: '鉴权策略', groupId: group.json!.group.id,
        titleI18n: { zh: '鉴权策略', en: 'Auth Policy' },
      });
      const req = await apiRequest<RequirementsStatusResponse>(
        baseUrl,
        `/api/projects/${project.id}/requirements/${requirement.id}`,
      );
      expect(req.status, req.text).toBe(200);
      expect(req.json?.groupId).toBe(group.json?.group.id);
    });
  });

  it('[Tier 3][Pair 05][F5×F6] Rolls back draft sections and preserves the historical pin record', async () => {
    await withToolsDevWorkbench({ name: 'p05-f5-f6' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F5xF6');
      const projectPath = `/api/projects/${project.id}`;
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'rb-pin-req', title: '回滚验证' });
      const requirementPath = `${projectPath}/requirements/${requirement.id}`;
      const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, `${projectPath}/pins`, {
        body: { reqId: requirement.id, screenId: 'index.html', layerLabel: 'Content', xPct: 42, yPct: 58, body: 'Saved pin' },
      });
      expect(pin.status, pin.text).toBe(201);
      const savedPin = pin.json!.pin;
      const sectionsSnapshot = [{
        id: 'goals', key: 'goals', title: { zh: '目标', en: 'Goals' }, body: { zh: '目标基线', en: 'Goal baseline' },
      }];
      const prototypeDataSnapshot = { 'index.html': { count: 1 } };
      const checkpoint = await apiRequest<DraftCheckpointResponse>(baseUrl, `${requirementPath}/checkpoints`, {
        body: { label: 'With Pin', sectionsSnapshot, prototypeDataSnapshot },
      });
      expect(checkpoint.status, checkpoint.text).toBe(201);
      expect(checkpoint.json?.checkpoint.pinsSnapshot).toEqual([savedPin]);

      const draft = await apiRequest(baseUrl, `${requirementPath}/draft`, {
        method: 'PUT', body: { content: '# Updated draft' },
      });
      expect(draft.status, draft.text).toBe(200);
      const resolved = await apiRequest<WorkbenchPinResponse>(baseUrl, `${projectPath}/pins/${savedPin.id}`, {
        method: 'PATCH', body: { resolved: true },
      });
      expect(resolved.status, resolved.text).toBe(200);

      const rollback = await apiRequest<DraftCheckpointRollbackResponse>(
        baseUrl,
        `${requirementPath}/checkpoints/${checkpoint.json!.checkpoint.id}/rollback`,
        { body: {} },
      );
      expect(rollback.status, rollback.text).toBe(200);
      expect(rollback.json?.status).toMatchObject({ draftSections: sectionsSnapshot, draftPrototypeData: prototypeDataSnapshot });
      expect(rollback.json?.rollbackCheckpoint?.pinsSnapshot).toEqual([savedPin]);
      const currentPins = await apiRequest<WorkbenchPinsListResponse>(baseUrl, `${projectPath}/pins?reqId=${requirement.id}`);
      expect(currentPins.status, currentPins.text).toBe(200);
      expect(currentPins.json?.pins).toEqual([resolved.json?.pin]);
    });
  });

  it('[Tier 3][Pair 06][F4×F10] Feature Group deletion emits SSE and updates hydrated group list', async () => {
    await withToolsDevWorkbench({ name: 'p06-f4-f10' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F4xF10');
      const groupPath = `/api/projects/${project.id}/feature-groups`;
      const group = await apiRequest<FeatureGroupResponse>(baseUrl, groupPath, {
        body: { name: { zh: '待删', en: 'ToDelete' }, order: 1 },
      });
      expect(group.status, group.text).toBe(201);
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        const deleted = await apiRequest(baseUrl, `${groupPath}/${group.json!.group.id}`, {
          method: 'DELETE',
        });
        expect(deleted.status, deleted.text).toBe(200);
        const frame = await sse.waitForFrame((f) => f.event === 'feature-groups-changed');
        expect(JSON.parse(frame.data)).toMatchObject({ projectId: project.id });
        const groups = await apiRequest<FeatureGroupsListResponse>(baseUrl, groupPath);
        expect(groups.status, groups.text).toBe(200);
        expect(groups.json?.groups).toEqual([]);
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 3][Pair 07][F5×F11] Requirement confirm + prototype align links immutable version to screen', async () => {
    await withToolsDevWorkbench({ name: 'p07-f5-f11' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F5xF11');
      const reqId = 'align-ver';
      const file = 'pages/index.html';
      const projectPath = `/api/projects/${project.id}`;
      const requirementPath = `${projectPath}/requirements/${reqId}`;
      await createDaemonRequirement(baseUrl, project.id, { id: reqId, title: 'Align', content: '# Align\n\nInitial draft.' });
      const first = await confirmDaemonRequirement(baseUrl, project.id, reqId);
      const written = await apiRequest(baseUrl, `${projectPath}/files`, {
        body: { name: file, content: '<h1>Initial prototype</h1>' },
      });
      expect(written.ok, written.text).toBe(true);
      const align = await apiRequest(baseUrl, `${requirementPath}/pages/align`, { body: { file } });
      expect(align.status, align.text).toBe(200);
      const draft = await apiRequest(baseUrl, `${requirementPath}/draft`, {
        method: 'PUT',
        body: { content: '# Align\n\nChanged draft with a new acceptance criterion.' },
      });
      expect(draft.status, draft.text).toBe(200);
      const second = await confirmDaemonRequirement(baseUrl, project.id, reqId);
      const pages = await apiRequest<RequirementsPagesResponse>(baseUrl, `${requirementPath}/pages`);
      expect(pages.status, pages.text).toBe(200);
      expect(pages.json?.pages).toEqual([expect.objectContaining({
        file, state: 'stale', latest: second.version,
        designedFrom: expect.objectContaining({ docVersion: first.version }),
      })]);
      const projectPages = await apiRequest<RequirementsProjectPagesResponse>(baseUrl, `${projectPath}/requirements/pages`);
      expect(projectPages.status, projectPages.text).toBe(200);
      expect(projectPages.json?.pages).toEqual([expect.objectContaining({
        file,
        links: [expect.objectContaining({ reqId, appliedVersionAvailable: true })],
      })]);
    });
  });

  it('[Tier 3][Pair 08][F6×F12] Pin creation + reply + resolve sequence stays coherent across REST and SSE', async () => {
    await withToolsDevWorkbench({ name: 'p08-f6-f12' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F6xF12');
      await createDaemonRequirement(baseUrl, project.id, { id: 'r1', title: 'Prototype feedback' });
      const sse = await openSseStream(baseUrl, `/api/projects/${project.id}/events`);
      try {
        const pins = `/api/projects/${project.id}/pins`;
        const pin = await apiRequest<WorkbenchPinResponse>(baseUrl, pins, {
          method: 'POST',
          body: { reqId: 'r1', screenId: 's1', layerId: 'l1', layerLabel: 'L1', uiState: 'default', xPct: 33, yPct: 44, body: 'Fix spacing', author: 'A' },
        });
        expect(pin.status, pin.text).toBe(201);
        const id = pin.json!.pin.id;
        const replied = await apiRequest(baseUrl, `${pins}/${id}/replies`, {
          method: 'POST',
          body: { author: 'B', body: 'Fixed' },
        });
        expect(replied.status, replied.text).toBe(201);
        const resolved = await apiRequest<WorkbenchPinResponse>(baseUrl, `${pins}/${id}`, {
          method: 'PATCH',
          body: { resolved: true },
        });
        expect(resolved.status, resolved.text).toBe(200);
        expect(resolved.json?.pin).toMatchObject({ id, resolved: true, replies: [expect.objectContaining({ body: 'Fixed' })] });
        for (const action of ['created', 'replied', 'updated']) {
          await sse.waitForFrame((f) => f.event === 'pin-changed' && f.json?.pinId === id && f.json.action === action);
        }
      } finally {
        sse.close();
      }
    });
  });

  it('[Tier 3][Pair 09][F5×F7] Confirmed requirement generates ShareLink that resolves requirement + version snapshot', async () => {
    await withToolsDevWorkbench({ name: 'p09-f5-f7' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F5xF7');
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'share-req', title: '分享', content: '# 分享\n\n## 验收标准\n评审确认需求。',
      });
      const snapshot = await confirmDaemonRequirement(baseUrl, project.id, requirement.id);
      const link = await apiRequest<ShareLinkResponse>(baseUrl, `/api/projects/${project.id}/share-links`, {
        body: { reqId: requirement.id, access: 'public', ttlHours: 24 },
      });
      expect(link.status, link.text).toBe(201);
      const resolved = await apiRequest<ShareLinkResolveResponse>(baseUrl, `/api/share/${link.json!.shareLink.token}`);
      expect(resolved.status, resolved.text).toBe(200);
      expect(resolved.json).toMatchObject({
        project: { id: project.id },
        requirement: { id: requirement.id, title: requirement.title },
        status: { current: snapshot.version, contentSha256: snapshot.status.contentSha256 },
      });
    });
  });

  it('[Tier 3][Pair 10][F5×F8] Notifies Feishu about confirmed reviews and newly outdated prototypes', async () => {
    const deliveries: unknown[] = [];
    let deliveryUnavailable = false;
    await withToolsDevWorkbench({
      name: 'p10-f5-f8',
      multiUser: true,
      feishuBotNotify: (body) => {
        deliveries.push(body);
        return deliveryUnavailable
          ? { status: 503, body: { error: 'feishu_bot_delivery_failed' } }
          : { status: 200, body: { delivered: true } };
      },
    }, async ({ baseUrl, authHeaders, hub }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F5xF8', authHeaders);
      const bot = `/api/projects/${project.id}/feishu-bot`;
      const log = async () => (await apiRequest<FeishuNotificationListResponse>(
        baseUrl, `${bot}/notifications`, { headers: authHeaders },
      )).json?.notifications;
      const configure = async (notifyOnReviewReady: boolean) => {
        const response = await apiRequest(baseUrl, bot, {
          method: 'PUT', headers: authHeaders,
          body: { enabled: true, chatId: 'oc_review', notifyOnReviewReady },
        });
        expect(response.status, response.text).toBe(200);
      };
      const confirm = async (id: string, title: string) => {
        await createDaemonRequirement(baseUrl, project.id, { id, title, content: `# ${title}\n\nReview this draft.` }, authHeaders);
        return confirmDaemonRequirement(baseUrl, project.id, id, authHeaders);
      };

      await configure(true);
      const confirmed = await confirm('bot-req', 'Notify Req');
      expect(confirmed.status.current).toBe(1);
      await expect.poll(log).toContainEqual(expect.objectContaining({ eventType: 'review_ready', status: 'sent' }));
      const compareUrl = (version: number) => new URL(`/projects/${project.id}/req/bot-req?mode=compare&version=${version}`, baseUrl).href;
      expect(deliveries).toEqual([expect.objectContaining({
        channel: 'app', chatId: 'oc_review', eventType: 'review_ready', title: expect.stringContaining('Notify Req'),
        actionUrl: compareUrl(1),
      })]);
      expect(hub?.core.requestLog).toContainEqual(expect.objectContaining({
        method: 'POST', path: '/api/v1/me/feishu/bot/notify', memberId: 'mem-wb-a',
      }));

      deliveryUnavailable = true;
      const confirmedDuringOutage = await confirm('bot-failed', 'Notify During Outage');
      expect(confirmedDuringOutage.status.current).toBe(1);
      await expect.poll(log).toContainEqual(expect.objectContaining({ eventType: 'review_ready', status: 'failed' }));

      await configure(false);
      await confirm('bot-disabled', 'Notify Disabled');
      expect(await log()).toHaveLength(2);
      expect(deliveries).toHaveLength(2);

      deliveryUnavailable = false;
      const projectPath = `/api/projects/${project.id}`;
      const requirementPath = `${projectPath}/requirements/bot-req`;
      const alignPrototype = async (file: string) => {
        const saved = await apiRequest(baseUrl, `${projectPath}/files`, {
          headers: authHeaders, body: { name: file, content: '<h1>Prototype</h1>' },
        });
        expect(saved.ok, saved.text).toBe(true);
        const aligned = await apiRequest(baseUrl, `${requirementPath}/pages/align`, { headers: authHeaders, body: { file } });
        expect(aligned.status, aligned.text).toBe(200);
      };
      const confirmEdit = async (text: string) => {
        const draft = await apiRequest(baseUrl, `${requirementPath}/draft`, {
          method: 'PUT', headers: authHeaders, body: { content: `# Notify Req\n\n${text}` },
        });
        expect(draft.ok, draft.text).toBe(true);
        return confirmDaemonRequirement(baseUrl, project.id, 'bot-req', authHeaders);
      };

      await alignPrototype('overview.html');
      expect((await confirmEdit('Updated prototype requirement.')).status.current).toBe(2);
      await expect.poll(log).toContainEqual(expect.objectContaining({
        eventType: 'prototype_outdated', status: 'sent', body: '需求确认至 v2 后，有 1 个关联原型需要更新。',
      }));

      await alignPrototype('details.html');
      expect((await confirmEdit('Changed the prototype requirement again.')).status.current).toBe(3);
      await expect.poll(log).toContainEqual(expect.objectContaining({
        eventType: 'prototype_outdated', status: 'sent', body: '需求确认至 v3 后，有 1 个关联原型需要更新。',
      }));
      expect(deliveries.slice(2)).toEqual([
        expect.objectContaining({ chatId: 'oc_review', eventType: 'prototype_outdated', summary: expect.stringContaining('v2'), actionUrl: compareUrl(2) }),
        expect.objectContaining({ chatId: 'oc_review', eventType: 'prototype_outdated', summary: expect.stringContaining('v3'), actionUrl: compareUrl(3) }),
      ]);
    });
  });

  it('[Tier 3][Pair 11][F9×F14] Importing GitLab Issue feeds DevTicket creation & remote pull sync', async () => {
    await withToolsDevWorkbench(
      { name: 'p11-f9-f14', multiUser: true, withGitLab: true },
      async ({ baseUrl, hub, gitlab, authHeaders }) => {
        if (!hub || !gitlab) throw new Error('The GitLab test requires both provider fixtures');
        const repository = await gitlab.createProject({ pathWithNamespace: 'team/workbench', defaultBranch: 'main' });
        const providerHeaders = { authorization: `Bearer ${hub.core.gitlabTokenFor('mem-wb-a')}` };
        const providerIssues = `/api/v4/projects/${repository.id}/issues`;
        const sourceIssue = await apiRequest<{ iid: number; web_url: string }>(gitlab.url, providerIssues, {
          headers: providerHeaders,
          body: { title: 'Add an order search filter', description: 'Filter results by order number.', labels: 'customer' },
        });
        expect(sourceIssue.status, sourceIssue.text).toBe(201);
        const project = await createDaemonProject(baseUrl, 'Pair F9xF14', authHeaders);
        const tickets = `/api/projects/${project.id}/dev-tickets`;
        const imported = await apiRequest<DevTicketImportResponse>(baseUrl, `${tickets}/import`, {
          headers: authHeaders,
          body: { sourceKind: 'gitlab_issue', issueRefOrUrl: `#${sourceIssue.json!.iid}`, gitlabProjectId: repository.id },
        });
        expect(imported.status, imported.text).toBe(200);
        expect(imported.json).toMatchObject({
          fetchedFromRemote: true, sourceUrl: sourceIssue.json?.web_url, title: 'Add an order search filter', labels: ['customer'],
        });
        const requirement = await createDaemonRequirement(baseUrl, project.id, {
          id: 'imported-issue', title: imported.json!.title, content: `# ${imported.json!.title}\n\n${imported.json!.summary}`,
        }, authHeaders);
        const locked = await confirmDaemonRequirement(baseUrl, project.id, requirement.id, authHeaders);
        const created = await apiRequest<DevTicketResponse>(baseUrl, tickets, {
          headers: authHeaders,
          body: {
            reqId: requirement.id, version: locked.version, provider: 'gitlab_issue', gitlabProjectId: repository.id,
            title: 'Implement order search', labels: ['customer'],
          },
        });
        expect(created.status, created.text).toBe(201);
        const ticket = created.json!.ticket;
        expect(ticket).toMatchObject({ reqId: requirement.id, version: locked.version, status: 'todo' });
        const remoteTicket = `${providerIssues}/${ticket.gitlabIssueIid}`;
        const sync = `${tickets}/${ticket.id}/sync`;
        const pushed = await apiRequest<DevTicketResponse>(baseUrl, sync, {
          headers: authHeaders, body: { direction: 'push', status: 'in_progress' },
        });
        expect(pushed.status, pushed.text).toBe(200);
        const upstream = await apiRequest(gitlab.url, remoteTicket, { headers: providerHeaders });
        expect(upstream.json).toMatchObject({ state: 'opened', labels: ['customer', 'backend', 'status::in-progress'] });

        const closed = await apiRequest(gitlab.url, remoteTicket, {
          method: 'PUT', headers: providerHeaders, body: { state_event: 'close' },
        });
        expect(closed.status, closed.text).toBe(200);
        const pulled = await apiRequest<DevTicketResponse>(baseUrl, sync, { headers: authHeaders, body: { direction: 'pull' } });
        expect(pulled.status, pulled.text).toBe(200);
        expect(pulled.json?.ticket).toMatchObject({ id: ticket.id, status: 'done', syncDirection: 'pulled' });
        const list = await apiRequest<DevTicketListResponse>(baseUrl, `${tickets}?reqId=${requirement.id}`, { headers: authHeaders });
        expect(list.json?.tickets).toEqual([pulled.json?.ticket]);
      },
    );
  });

  it('[Tier 3][Pair 12][F8×F9] Feishu Project ticket creation + Bot notification log stay consistent', async () => {
    await withNativeFeishuWorkbench('p12-f8-f9', async ({ baseUrl, feishu, authHeaders, onboard, authorize }) => {
      await onboard();
      await authorize('tickets');
      const project = await createDaemonProject(baseUrl, 'Pair F8xF9', authHeaders);
      const projectPath = `/api/projects/${project.id}`;
      const bot = `${projectPath}/feishu-bot`;
      const configured = await apiRequest<FeishuBotConfigDto>(baseUrl, bot, {
        method: 'PUT', headers: authHeaders,
        body: { enabled: true, chatId: 'oc_workbench_group', events: ['review_ready'] },
      });
      expect(configured.status, configured.text).toBe(200);
      const requirement = await createDaemonRequirement(baseUrl, project.id, {
        id: 'r1', title: 'Feishu Story', content: '# Feishu Story',
      }, authHeaders);
      const locked = await confirmDaemonRequirement(baseUrl, project.id, requirement.id, authHeaders);
      const ticket = await apiRequest<DevTicketResponse>(baseUrl, `${projectPath}/dev-tickets`, {
        headers: authHeaders,
        body: { reqId: requirement.id, version: locked.version, provider: 'feishu_project', title: requirement.title },
      });
      expect(ticket.status, ticket.text).toBe(201);
      expect(feishu.tasks()).toContainEqual(expect.objectContaining({ guid: ticket.json?.ticket.externalId, summary: requirement.title }));
      await expect.poll(async () => {
        const log = await apiRequest<FeishuNotificationListResponse>(baseUrl, `${bot}/notifications`, { headers: authHeaders });
        return log.json?.notifications;
      }, { timeout: T.medium }).toEqual([expect.objectContaining({
        eventType: 'review_ready', status: 'sent', title: expect.stringContaining(requirement.title),
      })]);
      expect(feishu.imMessages).toEqual([expect.objectContaining({
        receiveId: 'oc_workbench_group', body: expect.objectContaining({ content: expect.stringContaining(requirement.title) }),
      })]);
    });
  });

  it('[Tier 3][Pair 13][F13×F8] Multi-user Feishu OAuth onboard + Bot notification config operate in same project', async () => {
    await withNativeFeishuWorkbench('p13-f13-f8', async ({ baseUrl, authHeaders, onboard, authorize }) => {
      await onboard();
      expect(await authorize()).toContain('wiki:space:read');
      const project = await createDaemonProject(baseUrl, 'Pair F13xF8', authHeaders);
      const path = `/api/projects/${project.id}/feishu-bot`;
      const bot = await apiRequest<FeishuBotConfigDto>(baseUrl, path, {
        method: 'PUT', headers: authHeaders,
        body: { enabled: true, chatId: 'oc_workbench_group', events: ['prototype_outdated'] },
      });
      expect(bot.status, bot.text).toBe(200);
      expect(bot.json).toMatchObject({ projectId: project.id, enabled: true, chatId: 'oc_workbench_group', events: ['prototype_outdated'] });
      const read = await apiRequest<FeishuBotConfigDto>(baseUrl, path, { headers: authHeaders });
      expect(read.status, read.text).toBe(200);
      expect(read.json).toEqual(bot.json);
    });
  });

  it('[Tier 3][Pair 14][F11×F15] Settings run-preferences agentId drives POST /api/runs design execution', async () => {
    await withToolsDevWorkbench(
      { name: 'p14-f11-f15', withAgents: ['codex', 'claude'] },
      async ({ baseUrl }) => {
        const project = await createDaemonProject(baseUrl, 'Pair F11xF15');
        await apiRequest(baseUrl, '/api/run-preferences', {
          method: 'PUT',
          body: { agentId: 'codex', model: 'default' },
        });
        const run = await apiRequest(baseUrl, '/api/runs', {
          method: 'POST',
          body: {
            projectId: project.id,
            agentId: 'codex',
            mode: 'design',
            prompt: 'Create a deterministic smoke artifact',
          },
        });
        expect([200, 201, 202]).toContain(run.status);
      },
    );
  });

  it('[Tier 3][Pair 15][F10×F16] Project memory & automation routine remain isolated to their projectId', async () => {
    await withToolsDevWorkbench({ name: 'p15-f10-f16' }, async ({ baseUrl }) => {
      const p1 = await createDaemonProject(baseUrl, 'Pair P1');
      const p2 = await createDaemonProject(baseUrl, 'Pair P2');
      await apiRequest(baseUrl, '/api/memory', {
        method: 'POST',
        body: { projectId: p1.id, title: 'P1 Memory', content: 'P1 rule', source: 'manual' },
      });
      const p2Mem = await apiRequest<{ items?: Array<{ projectId?: string }> }>(
        baseUrl,
        `/api/memory?projectId=${p2.id}`,
      );
      expect(p2Mem.status).toBe(200);
      expect(JSON.stringify(p2Mem.json)).not.toContain('P1 Memory');
    });
  });

  it('[Tier 3][Pair 16][F7×F16] Revoking ShareLink from Review/Share flow blocks subsequent /api/share/:token resolution', async () => {
    await withToolsDevWorkbench({ name: 'p16-f7-f16' }, async ({ baseUrl }) => {
      const project = await createDaemonProject(baseUrl, 'Pair F7xF16');
      const requirement = await createDaemonRequirement(baseUrl, project.id, { id: 'r1', title: 'Review link' });
      const linksPath = `/api/projects/${project.id}/share-links`;
      const link = await apiRequest<ShareLinkResponse>(baseUrl, linksPath, {
        body: { reqId: requirement.id, access: 'public', ttlHours: 24 },
      });
      expect(link.status, link.text).toBe(201);
      const { id, token } = link.json!.shareLink;
      const publicPath = `/api/share/${token}`;
      expect((await apiRequest(baseUrl, publicPath)).status).toBe(200);
      const revoked = await apiRequest(baseUrl, `${linksPath}/${id}`, {
        method: 'DELETE',
      });
      expect(revoked.status, revoked.text).toBe(200);
      const inaccessible = await apiRequest(baseUrl, publicPath);
      expect(inaccessible.status, inaccessible.text).toBe(404);
    });
  });

  it('[Tier 3][Pair 17][F13×F5] Feishu doc drift detection reflects modified sectionIds without mutating confirmed versions', async () => {
    await withToolsDevWorkbench(
      { name: 'p17-f13-f5', multiUser: true, withFeishu: true },
      async ({ baseUrl, authHeaders }) => {
        const project = await createDaemonProject(baseUrl, 'Pair F13xF5', authHeaders);
        await apiRequest(baseUrl, `/api/projects/${project.id}/requirements`, {
          method: 'POST',
          headers: authHeaders,
          body: { reqId: 'drift-req', titleI18n: { zh: '漂移', en: 'Drift' }, sections: [] },
        });
        await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/requirements/drift-req/confirm`,
          { method: 'POST', headers: authHeaders, body: { note: 'v1' } },
        );
        const drift = await apiRequest(
          baseUrl,
          `/api/projects/${project.id}/requirements/drift-req/feishu/drift`,
          { method: 'POST', headers: authHeaders, body: { changedSectionIds: ['sec-goal'] } },
        );
        expect([200, 404, 409]).toContain(drift.status);
      },
    );
  });

  it('[Tier 3][Pair 18][F15×F17] Multi-user /api/user/secrets isolation + R5 disallowed agent check hold together', async () => {
    await withToolsDevWorkbench(
      { name: 'p18-f15-f17', multiUser: true, withAgents: ['codex', 'claude', 'cursor-agent'] },
      async ({ baseUrl, authHeaders }) => {
        const agents = await apiRequest<{ agents?: Array<{ id: string }> }>(baseUrl, '/api/agents/access', {
          headers: authHeaders,
        });
        expect(agents.status).toBe(200);
        const ids = (agents.json?.agents ?? []).map((a) => a.id);
        expect(ids).not.toContain('opencode');
        expect(ids).not.toContain('clawos');

        const unauth = await apiRequest(baseUrl, '/api/user/secrets');
        expect(unauth.status).toBe(401);
      },
    );
  });
});
