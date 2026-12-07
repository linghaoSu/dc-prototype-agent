// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchApp } from '../../src/workbench/WorkbenchApp';
import { matchSmartReferences } from '../../src/workbench/checkpoint-store';
import {
  INITIAL_DEPARTMENTS,
  INITIAL_PROJECTS,
  INITIAL_REQUIREMENTS,
  INITIAL_SCREENS,
} from '../../src/workbench/seed';
import {
  buildFeishuBotNotification,
  createDevTicketFromDraft,
  draftDevTicketsForRequirement,
  parseFeishuGroupImport,
  parseGitLabIssueImport,
  syncDevTicketStatus,
} from '../../src/workbench/wave2-engines';

beforeEach(() => {
  window.localStorage.setItem('od.workbench.prefs.v1', JSON.stringify({ locale: 'zh' }));
});

afterEach(() => {
  cleanup();
  window.localStorage?.clear?.();
});

describe('Wave 2 M5 engines', () => {
  it('distills GitLab Issue and Feishu group discussions cleanly', () => {
    const issueDraft = parseGitLabIssueImport({
      issueRefOrUrl: 'https://gitlab.example.test/example-org/sample-serving-console/-/issues/1042',
      body: '节点异常时自动摘除推理实例',
    });
    expect(issueDraft.sourceKind).toBe('gitlab_issue');
    expect(issueDraft.sourceRef).toBe('GitLab Issue #1042');
    expect(issueDraft.distilledPrompt).toContain('GitLab Issue #1042');

    const groupDraft = parseFeishuGroupImport({
      groupName: 'Example 产研群',
      messagesText: '林舟：增加灰度切流开关\n陈楠：切流失败秒级回切',
    });
    expect(groupDraft.sourceKind).toBe('feishu_group');
    expect(groupDraft.participants).toEqual(['林舟', '陈楠']);
    expect(groupDraft.distilledPrompt).toContain('林舟、陈楠');
  });

  it('indexes cross-project screens alongside current project and dce6 templates', () => {
    const refs = matchSmartReferences(
      '模型版本发布 SHA256 制品校验 灰度',
      INITIAL_SCREENS.filter((s) => s.projectId === 'sample-serving-console'),
      undefined,
      undefined,
      {
        currentProjectId: 'sample-serving-console',
        allProjects: INITIAL_PROJECTS,
        allDepartments: INITIAL_DEPARTMENTS,
        allScreens: INITIAL_SCREENS,
      },
    );

    const crossRef = refs.find((item) => item.sourceScope === 'cross_project');
    expect(crossRef).toBeTruthy();
    expect(crossRef?.sourceProjectName?.zh).toContain('模型仓库');
  });

  it('builds manual dev ticket drafts and supports bi-directional push/pull sync', () => {
    const req = INITIAL_REQUIREMENTS[0]!;
    const drafts = draftDevTicketsForRequirement(req, INITIAL_SCREENS, 2);
    expect(drafts.map((d) => d.moduleTag)).toEqual(['frontend', 'backend', 'qa']);

    const created = createDevTicketFromDraft(drafts[0]!, 'gitlab_issue', INITIAL_PROJECTS[0]!, 1);
    expect(created.externalId).toBe('GL-201');
    expect(created.externalStatus).toBe('gitlab::Open');

    const pushed = syncDevTicketStatus(created, 'in_progress', 'pushed');
    expect(pushed.syncDirection).toBe('pushed');
    expect(pushed.externalStatus).toBe('gitlab::Doing');

    const pulled = syncDevTicketStatus(pushed, 'done', 'pulled');
    expect(pulled.syncDirection).toBe('pulled');
    expect(pulled.externalStatus).toBe('gitlab::Closed');
  });

  it('respects FeishuBotToggleConfig without clawos delegation', () => {
    const sent = buildFeishuBotNotification(
      'review_ready',
      {
        notifyOnReviewReady: true,
        notifyOnPrototypeOutdated: true,
        notifyOnCommentMention: true,
        enableBotChatCommand: true,
      },
      {
        titleZh: '评审就绪',
        titleEn: 'Review ready',
        summaryZh: 'v2 基线可评审',
        summaryEn: 'v2 ready',
      },
    );
    expect(sent.status).toBe('sent');

    const disabled = buildFeishuBotNotification(
      'review_ready',
      {
        notifyOnReviewReady: false,
        notifyOnPrototypeOutdated: true,
        notifyOnCommentMention: true,
        enableBotChatCommand: true,
      },
      {
        titleZh: '评审就绪',
        titleEn: 'Review ready',
        summaryZh: 'v2 基线可评审',
        summaryEn: 'v2 ready',
      },
    );
    expect(disabled.status).toBe('disabled');
  });
});

describe('Wave 2 M5 UI workflows', () => {
  it('supports GitLab Issue & Feishu group import inside ConversationalIntakeView', async () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{ page: 'intake', projectId: 'sample-serving-console' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '从 GitLab Issue 导入' }));
    expect(screen.getByTestId('wb-import-gitlab-card')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '填入示例' }));
    fireEvent.click(screen.getByRole('button', { name: '解析并生成归位方案' }));

    expect((await screen.findAllByText(/GitLab Issue #1042/)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: '从飞书群聊导入' }));
    expect(screen.getByTestId('wb-import-feishu-card')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '填入示例' }));
    fireEvent.click(screen.getByRole('button', { name: '解析群聊并梳理需求' }));

    expect((await screen.findAllByText(/Example 产研协同群/)).length).toBeGreaterThan(0);
  });

  it('opens Frontend Inspect panel on PrototypeStage with dce6 tokens and Mock JSON', () => {
    render(
      <WorkbenchApp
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

    fireEvent.click(screen.getByRole('button', { name: '前端 Inspect' }));
    const panel = screen.getByTestId('wb-fe-inspect-panel');
    expect(panel).toBeTruthy();
    expect(screen.getByText('--bg-panel')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /复用 Mock JSON/ }));
    expect(panel.textContent).toContain('scale-settings');
  });

  it('requires manual click to create R&D tickets and syncs status bi-directionally in ReviewStage', () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'review',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    const section = screen.getByTestId('wb-dev-tickets-section');
    expect(section).toBeTruthy();
    expect(screen.queryByText('GL-201')).toBeNull();

    const createButtons = screen.getAllByRole('button', { name: '确认生成研发任务单' });
    fireEvent.click(createButtons[0]!);

    expect(screen.getByText('GL-201')).toBeTruthy();
    expect(screen.getByText('gitlab::Open')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('GL-201 状态'));
    fireEvent.click(screen.getByRole('option', { name: '开发中' }));
    expect(screen.getByText('gitlab::Doing')).toBeTruthy();
    expect(screen.getByText('已同步至远端')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '拉取远端状态' }));
    expect(screen.getByText('gitlab::Review')).toBeTruthy();
    expect(screen.getByText('已拉取远端更新')).toBeTruthy();
  });

  it('dispatches in-product Feishu test notifications inside Settings without clawos', () => {
    const { container } = render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{ page: 'settings', section: 'feishu' }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '发送测试通知' }));
    const log = screen.getByTestId('wb-feishu-notify-log');
    expect(log.textContent).toContain('已投递');
    expect(container.textContent).not.toMatch(/clawos|opencode/i);
  });
});
