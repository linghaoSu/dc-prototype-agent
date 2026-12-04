// @vitest-environment jsdom
import { parseRequirementSections, requirementsContentSha, type RequirementsStatusResponse } from '@open-design/contracts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchApp } from '../../src/workbench/WorkbenchApp';
import { mapDaemonAgentsToWorkbench } from '../../src/workbench/daemon-bridge';
import {
  WORKBENCH_STATE_STORAGE_KEY,
  loadPersistedWorkbenchState,
  mergeDaemonProjects,
  mergeRemoteFeishuComments,
} from '../../src/workbench/persistence';
import { INITIAL_COMMENTS, INITIAL_PROJECTS } from '../../src/workbench/seed';

function workbenchDocument(projectId: string, reqId: string, title: string, feishu?: RequirementsStatusResponse['feishu']) {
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

afterEach(() => {
  cleanup();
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
    render(<WorkbenchApp disablePersistence skipRemoteHydration initialRoute={{ page: 'settings' }} />);

    expect(document.querySelectorAll('select')).toHaveLength(0);

    const deptTrigger = screen.getByLabelText('部门筛选');
    expect(deptTrigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(deptTrigger);
    expect(deptTrigger.getAttribute('aria-expanded')).toBe('true');

    const listbox = await screen.findByRole('listbox', { name: '部门筛选' });
    expect(listbox).toBeTruthy();

    fireEvent.click(screen.getByRole('option', { name: '云原生 AI 平台部' }));
    expect(deptTrigger.textContent).toContain('云原生 AI 平台部');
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

    expect(mapped.map((a) => a.id)).toEqual(['codex', 'claude', 'cursor']);
    expect(mapped[0]?.status).toBe('connected');
    expect(mapped[0]?.accountLabel).toBe('CLI v0.18.0');
    expect(mapped[1]?.status).toBe('expired');
    expect(mapped[1]?.accountLabel).toBe('请执行 claude login');
    expect(mapped[2]?.status).toBe('unconnected');
  });

  it('loads a scoped project preview and saves a positioned pin through the daemon', async () => {
    const projectId = 'live-preview-project';
    const reqId = 'orders';
    const file = 'pages/orders.html';
    const base = `/api/projects/${projectId}`;
    const readDocument = workbenchDocument(projectId, reqId, '订单页');
    let pinPayload: unknown;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const document = readDocument(url, init);
      if (document) return document;
      if (url === '/api/projects') return Response.json({
        projects: [{ id: projectId, name: '订单中心', createdAt: 1733000000000, updatedAt: 1733100000000 }],
      });
      if (url === `${base}/files`) return Response.json({
        files: [{ name: file, type: 'file', kind: 'html', size: 84, mtime: 1733100000000 }],
      });
      if (url === `${base}/requirements/pages`) return Response.json({ pages: [], stale: 0 });
      if (url.startsWith(`${base}/preview-url?`)) return Response.json({ url: `${base}/preview/test-scope/${file}` });
      if (url === `${base}/pins`) {
        if (init?.method !== 'POST') return Response.json({ pins: [] });
        const body = JSON.parse(String(init.body));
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
    fireEvent.click(screen.getByRole('button', { name: '放置图钉' }));
    fireEvent.click(screen.getByRole('button', { name: '在此处放置图钉' }));
    fireEvent.change(screen.getByPlaceholderText('输入针对该原型层级的修改批注…'), { target: { value: '检查订单筛选器' } });
    fireEvent.click(screen.getByRole('button', { name: '保存标点' }));
    expect(await screen.findByRole('button', { name: '图钉 #3' })).toBeTruthy();
    expect(pinPayload).toMatchObject({ reqId, screenId: file, xPct: 50, yPct: 50, body: '检查订单筛选器' });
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
      if (url.includes('/conversations') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({ conversations: [{ id: 'conv-live-1', title: 'Main' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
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
