// @vitest-environment jsdom
import { parseRequirementSections, requirementsContentSha, type FeishuBotConfigDto, type RequirementsConfirmRequest, type RequirementsStatusResponse } from '@open-design/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetWorkspaceContextCache } from '../../src/collab/useWorkspaceContext';
import { WorkbenchApp } from '../../src/workbench/WorkbenchApp';
import { mapDaemonAgentsToWorkbench } from '../../src/workbench/daemon-bridge';
import {
  WORKBENCH_STATE_STORAGE_KEY,
  loadPersistedWorkbenchState,
  mergeDaemonProjects,
  mergeRemoteFeishuComments,
} from '../../src/workbench/persistence';
import { INITIAL_COMMENTS, INITIAL_PROJECTS } from '../../src/workbench/seed';
import { workspaceContextFixture, workspaceDirectoryFixture } from '../helpers/workspace-context';

function workbenchDocument(
  projectId: string,
  reqId: string,
  title: string,
  feishu?: RequirementsStatusResponse['feishu'],
  overrides: Partial<RequirementsStatusResponse> = {},
) {
  const markdown = `# ${title}\n\n## 验收标准\n从后台读取的真实草稿。\n`;
  const status: RequirementsStatusResponse = {
    reqId,
    title,
    path: `docs/requirements/${reqId}/requirements.md`,
    status: 'draft',
    contentSha256: requirementsContentSha(markdown),
    sections: parseRequirementSections(markdown),
    basedOn: null,
    current: null,
    pending: null,
    versions: [],
    openAnnotations: 0,
    team: false,
    changesSinceBase: [],
    teamAhead: null,
    permissions: { canConfirm: true, reason: null },
    ...(feishu ? { feishu } : {}),
    ...overrides,
  };
  const base = `/api/projects/${projectId}`;
  return (url: string, init?: RequestInit): Response | null => {
    if (url.startsWith(`${base}/raw/${status.path}`)) return new Response(markdown);
    if (url === `${base}/requirements/${reqId}`) return Response.json(status);
    if (url === `${base}/requirements/${reqId}/checkpoints`) {
      return init?.method === 'POST'
        ? Response.json({ checkpoint: { id: 'checkpoint-1' } })
        : Response.json({ checkpoints: [] });
    }
    if (url === `${base}/requirements`) return Response.json({ requirements: [], team: false, permissions: status.permissions });
    if (url === `${base}/feature-groups`) return Response.json({ groups: [] });
    return null;
  };
}

beforeEach(() => {
  window.localStorage.setItem('od.workbench.prefs.v1', JSON.stringify({ locale: 'zh' }));
});

afterEach(() => {
  cleanup();
  resetWorkspaceContextCache();
  vi.restoreAllMocks();
  window.localStorage?.clear?.();
});

describe('Wave 4A persistence & daemon hydration', () => {
  it('persists AI edits across unmount + remount and resets cleanly from Settings', async () => {
    const first = render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'compare',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    const textarea = screen.getByPlaceholderText(/输入需求或原型修改指令/);
    fireEvent.change(textarea, { target: { value: '把 GPU 阈值调整为 82%' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    const updated = await screen.findAllByText(/82%/);
    expect(updated.length).toBeGreaterThan(0);

    // Unmounting flushes the pending dirty snapshot synchronously.
    first.unmount();

    const saved = loadPersistedWorkbenchState();
    expect(saved?.version).toBe(1);
    expect(window.localStorage.getItem(WORKBENCH_STATE_STORAGE_KEY)).toContain('82%');

    const second = render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'compare',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    expect(screen.getAllByText(/82%/).length).toBeGreaterThan(0);
    second.unmount();

    // Resetting local draft storage in Settings restores clean seed state.
    render(<WorkbenchApp skipRemoteHydration initialRoute={{ page: 'settings' }} />);
    fireEvent.click(screen.getByRole('button', { name: '重置本地草稿' }));
    expect(window.localStorage.getItem(WORKBENCH_STATE_STORAGE_KEY)).toBeNull();
  });

  it('merges daemon projects and Feishu comments cleanly in pure helpers', () => {
    const mergedProjects = mergeDaemonProjects(INITIAL_PROJECTS, [
      {
        id: 'sample-serving-console',
        name: 'Duplicate Seed',
        skillId: null,
        designSystemId: null,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      },
      {
        id: 'daemon-billing-portal',
        name: '算力计费中心',
        skillId: null,
        designSystemId: null,
        createdAt: 1733000000000,
        updatedAt: 1733100000000,
      },
    ]);

    expect(mergedProjects.filter((p) => p.id === 'sample-serving-console')).toHaveLength(1);
    const added = mergedProjects.find((p) => p.id === 'daemon-billing-portal');
    expect(added?.name.zh).toBe('算力计费中心');

    const mergedComments = mergeRemoteFeishuComments(INITIAL_COMMENTS, 'scale-policy', [
      {
        commentId: 'fc-remote-1',
        solved: false,
        quote: '冷却时间需要补充说明',
        createdAt: '2026-12-03T01:00:00Z',
        replies: [
          {
            replyId: 'rep-1',
            userId: 'ou_tester',
            text: '建议补充缩容冷却窗口参数说明',
            createdAt: '2026-12-03T01:05:00Z',
          },
        ],
      },
    ]);

    expect(mergedComments.some((c) => c.id === 'fc-remote-1' && c.body.includes('冷却窗口'))).toBe(
      true,
    );
  });

  it('soft-hydrates daemon projects & Feishu targets and stays resilient when backend rejects', async () => {
    const readDocument = workbenchDocument('daemon-billing-portal', 'billing-cycle', '计费周期', {
      spaceId: 'sp-remote',
      nodeToken: 'node-remote-document',
      docToken: 'doc-billing-cycle',
      title: '计费周期',
      url: null,
      versions: [],
    });
    let submittedReply: string | null = null;
    let writeAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                id: 'daemon-billing-portal',
                name: '算力计费中心',
                skillId: null,
                designSystemId: null,
                createdAt: 1733000000000,
                updatedAt: 1733100000000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const documentResponse = readDocument(url, init);
      if (documentResponse) return documentResponse;
      if (url.includes('/feishu/target') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            projectKey: 'daemon-billing-portal',
            target: {
              spaceId: 'sp-remote',
              parentNodeToken: 'node-remote-folder',
              setAt: '2026-12-03T01:00:00Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/comments') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            reqId: 'billing-cycle',
            docToken: 'doc-billing-cycle',
            solved: 'all',
            items: [
              {
                commentId: 'fc-remote-hydrated',
                solved: false,
                quote: '请确认计费周期边界',
                createdAt: '2026-12-03T01:00:00Z',
                replies: [
                  {
                    replyId: 'rep-0',
                    userId: 'ou_reviewer',
                    text: '请补充按小时结算的精度说明',
                    createdAt: '2026-12-03T01:02:00Z',
                  },
                  ...(submittedReply ? [{ replyId: 'rep-remote', text: submittedReply, userId: 'ou_author' }] : []),
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/comments') && init?.method === 'POST') {
        writeAttempts += 1;
        if (writeAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'OFFLINE', message: 'offline' } }), { status: 503 });
        }
        submittedReply = JSON.parse(String(init.body)).text;
        return new Response(
          JSON.stringify({ action: 'reply', commentId: 'fc-remote-hydrated', replyId: 'rep-remote' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: { code: 'OFFLINE', message: 'offline' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(
      <WorkbenchApp
        disablePersistence
        initialRoute={{
          page: 'requirement',
          projectId: 'daemon-billing-portal',
          reqId: 'billing-cycle',
          mode: 'document',
          version: 'draft',
          contextTab: 'annotations',
        }}
      />,
    );

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('/api/projects'))).toBe(true);
    });

    // Keep the unsent reply visible until Feishu accepts it.
    const replyButtons = await screen.findAllByRole('button', { name: '回复' });
    fireEvent.click(replyButtons[replyButtons.length - 1]!);
    const replyInput = screen.getByPlaceholderText('输入评论回复…');
    fireEvent.change(replyInput, { target: { value: '已按评审意见补充冷却窗口' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText(/无法更新飞书评论/);
    expect(screen.getByPlaceholderText('输入评论回复…')).toHaveValue('已按评审意见补充冷却窗口');
    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText('已按评审意见补充冷却窗口')).toBeTruthy();
    expect(writeAttempts).toBe(2);
  });

  it('opens an authorized team requirement with Personal selected and asks before publishing other files', async () => {
    const projectId = 'linked-team-project';
    const reqId = 'orders';
    const personal = workspaceContextFixture({ workspaceId: 'u-reviewer', workspaceMemberId: 'personal-reviewer', workspaceType: 'personal' });
    const team = workspaceContextFixture({ workspaceId: 'g-orders', workspaceMemberId: 'team-reviewer' });
    const project = { id: projectId, name: '团队订单中心', workspaceId: team.workspaceId };
    const projectApi = `/api/projects/${projectId}`;
    const reqApi = `${projectApi}/requirements/${reqId}`;
    const readDocument = workbenchDocument(projectId, reqId, '团队订单需求', undefined, { team: true });
    const scopeRequests: Array<string | null> = [];
    const confirmations: RequirementsConfirmRequest[] = [];
    const workspaceRequests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), 'http://localhost');
      const workspace = new Headers(init?.headers).get('x-od-workspace-id');
      if (pathname === '/api/auth/me') return Response.json({ mode: 'multi-user', principal: { kind: 'user', hubUserId: 'reviewer' } });
      if (pathname === '/api/workspace/directory') {
        return Response.json({ ...workspaceDirectoryFixture([personal, team]), activeWorkspaceId: personal.workspaceId });
      }
      if (pathname === '/api/workspace/context') return Response.json({ context: personal });
      if (pathname === `/api/workspaces/${personal.workspaceId}/projects`) return Response.json({ projects: [] });
      if (pathname === `${projectApi}/workspace-scope`) {
        scopeRequests.push(workspace);
        if (scopeRequests.length === 1) return Response.json({}, { status: 503 });
        if (workspace !== null && workspace !== team.workspaceId) return Response.json({}, { status: 403 });
        return Response.json({ scope: { kind: 'team', projectId, workspaceId: team.workspaceId, context: team, visibility: 'team' } });
      }
      if (pathname === projectApi && workspace === team.workspaceId) return Response.json({ project });
      if (pathname.startsWith(`${projectApi}/raw/`) && workspace !== team.workspaceId) return Response.json({}, { status: 403 });
      if (pathname === reqApi || pathname === `${reqApi}/confirm-preview` || pathname === `${reqApi}/confirm`) {
        if (workspace !== team.workspaceId) return Response.json({}, { status: 403 });
        workspaceRequests.push(pathname);
      }
      if (pathname === `${reqApi}/confirm-preview`) return Response.json({
        version: 2, replacesPending: null, team: true, teamAhead: null, openAnnotations: 0,
        otherChanges: ['pages/order-list.html'], permissions: { canConfirm: true, reason: null },
      });
      if (pathname === `${reqApi}/confirm` && init?.method === 'POST') {
        confirmations.push(JSON.parse(String(init.body)) as RequirementsConfirmRequest);
        return Response.json({ outcome: 'confirmed', version: 2 });
      }
      return readDocument(pathname, init) ?? Response.json({}, { status: 404 });
    }));

    render(<WorkbenchApp disablePersistence initialRoute={{
      page: 'requirement', projectId, reqId, mode: 'review', version: 'draft', contextTab: 'ai',
    }} />);
    fireEvent.click(await screen.findByRole('button', { name: '重试读取项目' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认需求版本' }));
    const preview = within(await screen.findByRole('region', { name: '确认预览' }));
    expect(await preview.findByText('pages/order-list.html')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /开启 MR 评审模式/ })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /锁定备注/ })).toBeDisabled();
    const submit = preview.getByRole('button', { name: '提交确认' });
    expect(submit).toBeDisabled();
    expect(confirmations).toHaveLength(0);
    fireEvent.click(preview.getByRole('checkbox', { name: '同时发布其他变更' }));
    fireEvent.click(submit);
    expect(await screen.findByText('需求 v2 已确认')).toBeTruthy();
    expect(scopeRequests).toEqual([null, null, team.workspaceId]);
    expect(workspaceRequests).toEqual(expect.arrayContaining([reqApi, `${reqApi}/confirm-preview`, `${reqApi}/confirm`]));
    expect(confirmations).toEqual([{ mode: 'direct', expectedContentSha256: expect.any(String), includeOtherChanges: true }]);
  });

  it('submits the displayed Feishu revision and requires a fresh preview when Feishu changes', async () => {
    const projectId = 'feishu-confirm-project';
    const reqId = 'orders';
    const personal = workspaceContextFixture({ workspaceId: 'u-feishu', workspaceMemberId: 'feishu-reviewer', workspaceType: 'personal' });
    const reqApi = `/api/projects/${projectId}/requirements/${reqId}`;
    const feishu = { spaceId: 'sp-orders', nodeToken: 'node-orders', docToken: 'doc-orders', title: '订单需求', url: null, versions: [] };
    const readDocument = workbenchDocument(projectId, reqId, '订单需求', feishu, { team: true });
    let markdown = '# 飞书中的最新需求\n\n## 验收标准\n可按日期筛选订单。\n';
    let revision = 4;
    let pendingSha: string | null = null;
    const firstSha = requirementsContentSha(markdown);
    const submissions: RequirementsConfirmRequest[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), 'http://localhost');
      if (pathname === '/api/auth/me') return Response.json({ mode: 'multi-user', principal: { kind: 'user', hubUserId: 'feishu-reviewer' } });
      if (pathname === '/api/workspace/directory') return Response.json(workspaceDirectoryFixture([personal]));
      if (pathname === '/api/workspace/context') return Response.json({ context: personal });
      if (pathname === `/api/workspaces/${personal.workspaceId}/projects`) return Response.json({
        projects: [{ project: { id: projectId, name: '订单中心' }, workspaceId: personal.workspaceId, visibility: 'personal' }],
      });
      if (pathname === '/api/user/feishu/gate') return Response.json({ allowed: true });
      if (pathname === reqApi && pendingSha) {
        return workbenchDocument(projectId, reqId, '订单需求', feishu, {
          team: true, status: 'in-review', pending: 1, versions: [{
            version: 1, path: 'docs/requirements/orders/v1.md', state: 'pending', confirmed: null,
            contentSha256: pendingSha, request: 'direct', basedOn: null, sections: [],
            submittedBy: { id: 'feishu-reviewer', name: 'Reviewer' }, submittedAt: '2026-11-16T00:00:00Z',
            openAnnotations: 0,
          }],
        })(pathname, init);
      }
      if (pathname === `${reqApi}/feishu/doc`) return Response.json({
        feishu, doc: { title: feishu.title }, revision, markdown, contentSha256: requirementsContentSha(markdown),
        drift: { checked: false, drifted: false, confirmedVersion: null, changedSections: [] }, snapshotDrift: null,
      });
      if (pathname === `${reqApi}/confirm-preview`) return Response.json({
        version: 1, replacesPending: pendingSha ? 1 : null, team: true, teamAhead: null, openAnnotations: 0,
        otherChanges: [], permissions: { canConfirm: true, reason: null },
      });
      if (pathname === `${reqApi}/confirm` && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as RequirementsConfirmRequest;
        submissions.push(body);
        if (body.expectedContentSha256 !== requirementsContentSha(markdown)) {
          return Response.json({ error: { code: 'REQ_DOC_CHANGED', message: 'Feishu changed' } }, { status: 409 });
        }
        if (body.expectedContentSha256 === pendingSha) {
          return Response.json({ error: { code: 'REQ_DOC_ALREADY_CONFIRMED', message: 'Already confirmed' } }, { status: 409 });
        }
        return Response.json({ outcome: 'confirmed', version: 1 });
      }
      return readDocument(pathname, init) ?? Response.json({}, { status: 404 });
    }));

    render(<WorkbenchApp disablePersistence initialRoute={{
      page: 'requirement', projectId, reqId, mode: 'review', version: 'draft', contextTab: 'ai',
    }} />);
    fireEvent.click(await screen.findByRole('button', { name: '确认需求版本' }));
    const preview = within(await screen.findByRole('region', { name: '确认预览' }));
    expect(await preview.findByText(/可按日期筛选订单/)).toBeTruthy();
    expect(preview.getByText(/修订 4/)).toBeTruthy();
    markdown = '# 飞书中的最新需求\n\n## 验收标准\n可按日期和状态筛选订单。\n';
    revision += 1;
    fireEvent.click(preview.getByRole('button', { name: '提交确认' }));
    const reload = await preview.findByRole('button', { name: '重新读取预览' });
    expect(submissions).toEqual([{ mode: 'direct', expectedContentSha256: firstSha }]);
    expect(preview.getByRole('button', { name: '提交确认' })).toBeDisabled();
    fireEvent.click(reload);
    expect(await preview.findByText(/可按日期和状态筛选订单/)).toBeTruthy();
    expect(preview.getByText(/修订 5/)).toBeTruthy();
    const reviewedSha = requirementsContentSha(markdown);
    pendingSha = reviewedSha;
    fireEvent.click(preview.getByRole('button', { name: '提交确认' }));
    fireEvent.click(await preview.findByRole('button', { name: '重新读取预览' }));
    expect(await preview.findByText('此文档内容已确认或提交。')).toBeTruthy();
    expect(preview.getByRole('button', { name: '提交确认' })).toBeDisabled();

    // Another tab withdraws the pending version. The same document can be submitted again.
    pendingSha = null;
    fireEvent.click(preview.getByRole('button', { name: '重新读取预览' }));
    expect(await preview.findByText(/可按日期和状态筛选订单/)).toBeTruthy();
    fireEvent.click(preview.getByRole('button', { name: '提交确认' }));
    expect(await screen.findByText('需求 v1 已确认')).toBeTruthy();
    expect(submissions).toEqual([
      { mode: 'direct', expectedContentSha256: firstSha },
      { mode: 'direct', expectedContentSha256: reviewedSha },
      { mode: 'direct', expectedContentSha256: reviewedSha },
    ]);
  });

  it('opens and updates the originating project’s Feishu settings in the selected Workbench language', async () => {
    const projects = [{ id: 'first-bot-project', name: '默认项目' }, { id: 'second-bot-project', name: '账单项目' }];
    const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), 'http://localhost');
      if (pathname === '/api/projects') return Response.json({ projects });
      if (pathname === '/api/user/feishu') return Response.json({ configured: true, methods: ['qr'], linked: false });
      if (pathname.endsWith('/feishu-bot/notifications')) return Response.json({ notifications: [] });
      const bot = /^\/api\/projects\/([^/]+)\/feishu-bot$/u.exec(pathname);
      if (!bot) return Response.json({}, { status: 404 });
      const projectId = bot[1]!;
      const enabled = init?.method === 'PUT';
      if (enabled) writes.push(projectId);
      return Response.json({
        projectId, enabled, configured: true, webhookUrl: null, webhookSecretSet: false,
        chatId: 'oc_fixture', events: [], notifyOnReviewReady: false, notifyOnPrototypeOutdated: false,
        notifyOnCommentMention: false, enableBotChatCommand: false, updatedAt: null,
      } satisfies FeishuBotConfigDto);
    }));
    render(<WorkbenchApp disablePersistence initialRoute={{ page: 'project', projectId: 'second-bot-project' }} />);

    fireEvent.click(await screen.findByRole('button', { name: '需完成飞书授权' }));
    expect(window.location.search).toBe('?section=feishu&projectId=second-bot-project');
    expect(await screen.findByRole('button', { name: '机器人所属项目' })).toHaveTextContent('账单项目');
    expect(await screen.findByRole('button', { name: '绑定飞书' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '切换语言' }));
    expect(await screen.findByRole('button', { name: 'Link Feishu' })).toBeVisible();
    const enable = await screen.findByRole('button', { name: 'Enable bot' });
    fireEvent.click(enable);
    expect(await screen.findByRole('button', { name: 'Disable bot' })).toBeVisible();
    expect(writes).toEqual(['second-bot-project']);
  });

  it('places pins via inline floating canvas popover and opens floating thread popover on pin click', async () => {
    render(
      <WorkbenchApp
        disablePersistence
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'prototype',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    const pinToggle = screen.getByRole('button', { name: '标点' });
    fireEvent.click(pinToggle);
    expect(pinToggle.getAttribute('aria-pressed')).toBe('true');

    const viewport = document.querySelector('.wb-wireframe-viewport') as HTMLElement;
    expect(viewport).toBeTruthy();
    fireEvent.click(viewport);

    const popover = await screen.findByTestId('wb-pin-inline-popover');
    expect(popover).toBeTruthy();

    const input = screen.getByPlaceholderText('输入标点批注…');
    fireEvent.change(input, { target: { value: '建议此处补充 GPU 显存阈值 85% 告警说明' } });
    fireEvent.click(screen.getByRole('button', { name: '添加标点' }));

    expect(screen.queryByTestId('wb-pin-inline-popover')).toBeNull();
    const marker = await screen.findByRole('button', { name: /#5/ });
    fireEvent.click(marker);

    const thread = await screen.findByTestId('wb-pin-thread-popover');
    expect(thread.textContent).toContain('建议此处补充 GPU 显存阈值 85% 告警说明');
  });

  it('batch-sends selected open pins and comments to AI, updates draft, and marks them resolved', async () => {
    render(
      <WorkbenchApp
        disablePersistence
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'document',
          version: 'draft',
          contextTab: 'annotations',
        }}
      />,
    );

    const batchBar = await screen.findByTestId('wb-batch-ai-bar');
    expect(batchBar).toBeTruthy();

    const checkboxes = Array.from(document.querySelectorAll('.wb-batch-checkbox')) as HTMLInputElement[];
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);

    const sendBtn = screen.getByRole('button', { name: /批量发送到 AI \(2\)/ });
    fireEvent.click(sendBtn);

    const aiMessages = await screen.findAllByText(/已直接写入飞书草稿并热同步/);
    expect(aiMessages.length).toBeGreaterThan(0);
    expect(screen.getAllByText(/请统一处理以下 2 条疑问与评审建议/).length).toBeGreaterThan(0);
  });

  it('uses custom accessible WorkbenchDropdown without native select controls', async () => {
    render(<WorkbenchApp disablePersistence skipRemoteHydration initialRoute={{ page: 'workbench' }} />);

    expect(document.querySelectorAll('select')).toHaveLength(0);

    const deptTrigger = screen.getByLabelText('部门筛选');
    expect(deptTrigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(deptTrigger);
    expect(deptTrigger.getAttribute('aria-expanded')).toBe('true');

    const listbox = await screen.findByRole('listbox', { name: '部门筛选' });
    const selected = within(listbox).getByRole('option', { selected: true });
    expect(selected).toHaveFocus();

    fireEvent.keyDown(selected, { key: 'ArrowDown' });
    const activeChoice = within(listbox).getByRole('option', { name: '云原生 AI 平台部' });
    expect(activeChoice).toHaveFocus();
    fireEvent.keyDown(activeChoice, { key: 'Enter' });

    expect(deptTrigger.textContent).toContain('云原生 AI 平台部');
    expect(deptTrigger).toHaveAccessibleDescription('云原生 AI 平台部');
    expect(deptTrigger).toHaveFocus();
    expect(screen.queryByRole('listbox', { name: '部门筛选' })).toBeNull();

    fireEvent.click(deptTrigger);
    expect(await screen.findByRole('listbox', { name: '部门筛选' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '部门筛选' })).toBeNull();
  });

  it('maps daemon /api/agents strictly to Codex/Claude/Cursor and excludes opencode', () => {
    const mapped = mapDaemonAgentsToWorkbench([
      {
        id: 'codex',
        name: 'Codex CLI',
        bin: 'codex',
        available: true,
        authStatus: 'ok',
        version: '0.18.0',
      },
      {
        id: 'claude',
        name: 'Claude Code',
        bin: 'claude',
        available: true,
        authStatus: 'missing',
        authMessage: '请执行 claude login',
      },
      {
        id: 'opencode',
        name: 'OpenCode',
        bin: 'opencode',
        available: true,
        authStatus: 'ok',
      },
    ]);

    expect(mapped.map((a) => a.id)).toEqual(['codex', 'claude', 'cursor', 'antigravity']);
    expect(mapped[0]?.status).toBe('connected');
    expect(mapped[0]?.accountLabel).toBe('CLI v0.18.0');
    expect(mapped[1]?.status).toBe('expired');
    expect(mapped[1]?.accountLabel).toBe('请执行 claude login');
    expect(mapped[2]?.status).toBe('unconnected');
  });

  it('aligns the stored prototype path and keeps unsent pins and replies on the originating project', async () => {
    const projectId = 'live-preview-project';
    const secondProjectId = 'second-preview-project';
    const reqId = 'orders';
    const file = 'pages/orders.html';
    const base = `/api/projects/${projectId}`;
    const secondBase = `/api/projects/${secondProjectId}`;
    const readDocument = workbenchDocument(projectId, reqId, '订单页', undefined, { current: 1 });
    const readOtherDocument = workbenchDocument(secondProjectId, reqId, '第二项目订单页');
    const pinWrites: unknown[] = [];
    let pinPayload: unknown;
    let alignedFile: string | undefined;
    let rereadAlignedPages = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const document = readDocument(url, init) ?? readOtherDocument(url, init);
      if (document) return document;
      if (url === '/api/projects') return Response.json({
        projects: [{ id: projectId, name: '订单中心' }, { id: secondProjectId, name: '第二项目' }],
      });
      if (url === `${base}/files` || url === `${secondBase}/files`) return Response.json({
        files: [{ name: file, type: 'file', kind: 'html', size: 84, mtime: 1733100000000 }],
      });
      if (url === `${base}/requirements/pages`) {
        if (alignedFile) rereadAlignedPages = true;
        return Response.json({ pages: [], stale: 0 });
      }
      if (url === `${secondBase}/requirements/pages`) return Response.json({ pages: [], stale: 0 });
      if (url.startsWith(`${base}/preview-url?`) || url.startsWith(`${secondBase}/preview-url?`)) {
        return Response.json({ url: `${url.split('/preview-url?')[0]}/preview/test-scope/${file}` });
      }
      if (url === `${base}/requirements/${reqId}/pages/align` && init?.method === 'POST') {
        alignedFile = (JSON.parse(String(init.body)) as { file: string }).file;
        return Response.json({ file: alignedFile, reqId, state: 'current' });
      }
      if (url === `${base}/pins/pin-stored/replies`) {
        return Response.json({ error: { message: '暂时无法保存回复' } }, { status: 503 });
      }
      if (url === `${base}/pins` || url === `${secondBase}/pins`) {
        if (init?.method !== 'POST') return Response.json({ pins: [] });
        const body = JSON.parse(String(init.body));
        pinWrites.push({ url, body });
        if (pinWrites.length === 1) return Response.json({ error: { message: '暂时无法保存图钉' } }, { status: 503 });
        pinPayload = body;
        return Response.json({
          pin: { ...body, id: 'pin-stored', projectId, pinNumber: 3, author: 'Reviewer', createdAt: '2026-12-04', resolved: false, replies: [] },
        });
      }
      return Response.json({}, { status: 404 });
    }));

    render(<WorkbenchApp disablePersistence initialRoute={{
      page: 'requirement', projectId, reqId, mode: 'prototype', screenId: file, version: 'draft', contextTab: 'annotations',
    }} />);
    const frame = await screen.findByTitle(file);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toContain(`${base}/preview/test-scope/${file}`);
    fireEvent.click(screen.getByRole('button', { name: '对齐需求' }));
    expect(await screen.findByText('原型页面已标记对齐')).toBeTruthy();
    expect(alignedFile).toBe(file);
    await waitFor(() => expect(rereadAlignedPages).toBe(true));

    const pinFrame = screen.getByTitle(file) as HTMLIFrameElement;
    const frameWindow = pinFrame.contentWindow!;
    const nonce = new URL(pinFrame.src).searchParams.get('odWorkbenchPins');
    const sendToFrame = vi.fn();
    const port = { postMessage: sendToFrame, close: vi.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
    const sendFromFrame = (message: Record<string, unknown>) => {
      act(() => port.onmessage?.(new MessageEvent('message', { data: { ...message, nonce } })));
    };
    fireEvent.load(pinFrame);
    const ready = new MessageEvent('message', {
      origin: 'null', source: frameWindow, data: { type: 'od:workbench-pin-ready', nonce },
    });
    Object.defineProperty(ready, 'ports', { value: [port] });
    fireEvent(window, ready);
    const placePin = () => {
      fireEvent.click(screen.getByRole('button', { name: '放置图钉' }));
      fireEvent.click(screen.getByRole('button', { name: '在此处放置图钉' }));
      const request = sendToFrame.mock.calls.map(([message]) => message)
        .filter((message) => message?.type === 'od:workbench-pin-place').at(-1);
      expect(request).toBeTruthy();
      sendFromFrame({
        type: 'od:workbench-pin-point', request: request.request,
        anchor: { path: [1, 0], tag: 'main', x: 0.5, y: 0.5 },
      });
    };
    const pinBodyPlaceholder = '输入针对该原型层级的修改批注…';
    placePin();
    fireEvent.change(screen.getByPlaceholderText(pinBodyPlaceholder), { target: { value: '检查订单筛选器' } });
    fireEvent.click(screen.getByRole('button', { name: '保存标点' }));
    expect(await screen.findByText(/暂时无法保存图钉/)).toBeTruthy();
    expect(screen.getByPlaceholderText(pinBodyPlaceholder)).toHaveValue('检查订单筛选器');
    const savePin = screen.getByRole('button', { name: '保存标点' });
    await waitFor(() => expect(savePin).toBeEnabled());
    fireEvent.click(savePin);
    await waitFor(() => expect(pinPayload).toBeTruthy());
    sendFromFrame({ type: 'od:workbench-pin-positions', positions: [{ id: 'pin-stored', x: 50, y: 50 }] });
    expect(await screen.findByRole('button', { name: '图钉 #3' })).toBeTruthy();
    expect(pinPayload).toMatchObject({ reqId, screenId: file, xPct: 50, yPct: 50, body: '检查订单筛选器' });

    fireEvent.click(screen.getByRole('button', { name: '图钉 #3' }));
    const reply = screen.getByRole('textbox', { name: '图钉回复' });
    fireEvent.change(reply, { target: { value: '这个筛选器需要日期范围' } });
    fireEvent.click(screen.getByRole('button', { name: '发送回复' }));
    expect(await screen.findByText(/暂时无法保存回复/)).toBeTruthy();
    expect(reply).toHaveValue('这个筛选器需要日期范围');

    placePin();
    fireEvent.change(screen.getByPlaceholderText(pinBodyPlaceholder), { target: { value: '只属于第一个项目的图钉' } });
    window.history.pushState(null, '', `/projects/${secondProjectId}/req/${reqId}?mode=prototype&screen=${encodeURIComponent(file)}&tab=annotations`);
    fireEvent(window, new PopStateEvent('popstate'));
    await waitFor(() => expect(screen.getByTitle(file).getAttribute('src')).toContain(secondBase));
    expect(screen.queryByPlaceholderText(pinBodyPlaceholder)).toBeNull();
    expect(screen.queryByRole('textbox', { name: '图钉回复' })).toBeNull();
    expect(pinWrites).toHaveLength(2);
  });

  it('streams real AI responses via POST /api/runs SSE and surfaces errors cleanly', async () => {
    const encoder = new TextEncoder();
    const createSseStream = (chunks: string[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });

    let runCallCount = 0;
    const readDocument = workbenchDocument('live-proj-1', 'compute-quotas', '真实后端项目');
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({ authenticated: true, user: { id: 'u-1', name: 'Lin Zhou' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                id: 'live-proj-1',
                name: '真实后端项目',
                skillId: null,
                designSystemId: null,
                createdAt: 1733000000000,
                updatedAt: 1733100000000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const documentResponse = readDocument(url, init);
      if (documentResponse) return documentResponse;
      if (url.endsWith('/api/agents')) {
        return new Response(
          JSON.stringify({
            agents: [
              { id: 'codex', name: 'Codex', bin: 'codex', available: true, authStatus: 'ok' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/assistant-conversation')) {
        return new Response(
          JSON.stringify({ conversationId: 'conv-live-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/conversations/conv-live-1/messages')) {
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
      }
      if (url.endsWith('/api/runs') && init?.method === 'POST') {
        runCallCount += 1;
        if (runCallCount === 1) {
          return new Response(JSON.stringify({ runId: 'run-live-1' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ error: { code: 'RUN_FAILED', message: 'Backend overloaded' } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/runs/run-live-1/events')) {
        return new Response(
          createSseStream([
            'event: start\ndata: {"bin":"codex"}\n\n',
            'event: stdout\ndata: {"chunk":"已通过真实后台 "}\n\n',
            'event: stdout\ndata: {"chunk":"Codex SSE 完成需求补充。"}\n\n',
            'event: end\ndata: {"status":"succeeded","code":0}\n\n',
          ]),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(
      <WorkbenchApp
        disablePersistence
        initialRoute={{
          page: 'requirement',
          projectId: 'live-proj-1',
          reqId: 'compute-quotas',
          mode: 'document',
          version: 'draft',
          contextTab: 'ai',
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/真实后端项目/).length).toBeGreaterThan(0);
    });

    const textarea = await screen.findByPlaceholderText(/输入需求或原型修改指令/);
    fireEvent.change(textarea, { target: { value: '补充 GPU 显存上限规则' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(screen.getAllByText(/已通过真实后台 Codex SSE 完成需求补充。/).length).toBeGreaterThan(0);
    });
    expect(runCallCount).toBe(1);

    // Second run fails with HTTP 500 -> surface real failure without faking success.
    fireEvent.change(textarea, { target: { value: '再次执行一次测试' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(screen.getAllByText(/后台执行失败/).length).toBeGreaterThan(0);
    });
    expect(runCallCount).toBe(2);
  });
});
