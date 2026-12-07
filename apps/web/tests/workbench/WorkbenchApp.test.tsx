// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchApp } from '../../src/workbench/WorkbenchApp';

beforeEach(() => {
  window.localStorage.setItem('od.workbench.prefs.v1', JSON.stringify({ locale: 'zh' }));
});

afterEach(() => {
  cleanup();
  window.localStorage?.clear?.();
});

describe('WorkbenchApp integration flow', () => {
  it('renders OpenDesign Home without legacy brand/runtime noise and enters conversational intake without a 6-field form', () => {
    const { container } = render(
      <WorkbenchApp skipRemoteHydration initialRoute={{ page: 'workbench' }} />,
    );

    expect(screen.getAllByText(/Example 模型服务管理控制台/).length).toBeGreaterThan(0);
    expect(container.innerHTML).not.toMatch(/opencode|clawos|#ff8400/i);

    const homeInput = screen.getByPlaceholderText(/描述你要新增或调整的需求/);
    fireEvent.change(homeInput, { target: { value: '新增模型灰度切流规则与看板' } });
    fireEvent.click(screen.getByRole('button', { name: '开始梳理需求' }));

    expect(screen.queryByText(/目标飞书目录/)).toBeNull();
    expect(screen.getAllByText(/对话.*需求|放置方案|推荐放置/).length).toBeGreaterThan(0);
  });

  it('writes AI-native edits directly to PRD draft + prototype data and rolls back both in one click', async () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'document',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    expect(screen.getAllByText('扩缩容策略').length).toBeGreaterThan(0);

    const textarea = screen.getByPlaceholderText(/输入需求或原型修改指令/);
    fireEvent.change(textarea, { target: { value: '把 GPU 阈值调整为 80%' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    const updatedDocParagraph = await screen.findAllByText(/当 GPU 利用率.*80%/);
    expect(updatedDocParagraph.length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('tab', { name: '原型' }));
    expect(screen.getAllByText(/80\s*%/).length).toBeGreaterThan(0);

    const rollbackButtons = screen.getAllByRole('button', { name: '回滚此轮' });
    fireEvent.click(rollbackButtons[rollbackButtons.length - 1]!);

    expect(screen.getAllByText(/75%/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/当 GPU 利用率.*80%/)).toBeNull();
  });

  it('jumps via cross-layer annotation pins without opening any modal dialog', () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'document',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'annotations',
        }}
      />,
    );

    expect(document.querySelector('.wb-modal')).toBeNull();
    const pinChip = screen.getAllByText(/#1/)[0]!;
    fireEvent.click(pinChip);

    expect(document.querySelector('.wb-modal')).toBeNull();
    expect(screen.getAllByText(/镜像与资源规格选择器|规则绑定|实例预览|JSON/).length).toBeGreaterThan(0);
  });

  it('shows Codex/Claude/Cursor only, Feishu QR + Bot toggles, and plain-text dce6 default in Settings', () => {
    const { container } = render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{ page: 'settings', section: 'agents' }}
      />,
    );

    expect(screen.getAllByText('Codex').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Claude').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Cursor').length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(/opencode|clawos/i);

    fireEvent.click(screen.getByRole('tab', { name: /飞书授权与机器人/ }));
    expect(screen.getAllByText(/飞书应用内机器人通知与指令/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('tab', { name: /设计体系/ }));
    expect(screen.getByText(/团队默认设计体系：dce6/)).toBeTruthy();
  });
});
