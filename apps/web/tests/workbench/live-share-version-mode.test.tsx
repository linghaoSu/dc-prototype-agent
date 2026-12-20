// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareLinkDto, ShareLinkResolveResponse } from '@open-design/contracts';
import { LiveShareLinkModal } from '../../src/workbench/components/LiveShareLinkModal';
import { SharedWorkbenchView } from '../../src/workbench/views/SharedWorkbenchView';
import { WORKBENCH_PREFS_STORAGE_KEY } from '../../src/workbench/checkpoint-store';
import * as shareProvider from '../../src/providers/workbench-share';

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(WORKBENCH_PREFS_STORAGE_KEY);
  vi.restoreAllMocks();
});

describe('LiveShareLinkModal and SharedWorkbenchView version modes', () => {
  it('explains why a public draft preview is blocked and offers team sharing without publishing', async () => {
    vi.spyOn(shareProvider, 'listWorkbenchShareLinks').mockResolvedValue({ shareLinks: [] });
    const create = vi.spyOn(shareProvider, 'createWorkbenchShareLink').mockRejectedValue(new Error('offline'));
    const review = vi.fn();
    render(<LiveShareLinkModal projectId="p" reqId="req" screenId="tests.html" title="Tests"
      screens={[{ id: 'tests.html', name: { zh: '测试', en: 'Tests' } }]} screenStatus="ready"
      versions={[]} locale="en" refreshKey={0} onClose={vi.fn()} onReview={review} />);
    const submit = screen.getByRole('button', { name: 'Create link' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    const choosePublic = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Access' }));
      fireEvent.click(screen.getByRole('option', { name: 'Public link' }));
    };
    choosePublic();
    expect(submit.disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('No confirmed version');
    fireEvent.click(screen.getByRole('button', { name: 'Switch to team sharing' }));
    expect(submit.disabled).toBe(false);
    expect(create).not.toHaveBeenCalled();
    choosePublic();
    fireEvent.click(screen.getByRole('button', { name: 'Go to Review' }));
    expect(review).toHaveBeenCalledOnce();
  });

  it('lets users switch between 始终最新 and 锁定版本 (with specific confirmed version) and labels existing links', async () => {
    const existingLatest: ShareLinkDto = {
      id: 'shr-1',
      token: 'tok_latest',
      projectId: 'proj-1',
      reqId: 'req-1',
      screenId: 'pages/orders.html',
      access: 'team',
      versionMode: 'latest',
      url: '/share/tok_latest',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const createdLocked: ShareLinkDto = {
      id: 'shr-2',
      token: 'tok_locked_v1',
      projectId: 'proj-1',
      reqId: 'req-1',
      screenId: 'pages/orders.html',
      access: 'team',
      versionMode: 'locked',
      lockedVersion: 1,
      url: '/share/tok_locked_v1',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      createdAt: '2026-12-02T00:00:00.000Z',
    };

    vi.spyOn(shareProvider, 'listWorkbenchShareLinks').mockResolvedValue({ shareLinks: [existingLatest] });
    const createSpy = vi.spyOn(shareProvider, 'createWorkbenchShareLink').mockResolvedValue({ shareLink: createdLocked });

    render(
      <LiveShareLinkModal
        projectId="proj-1"
        reqId="req-1"
        screenId="pages/orders.html"
        screens={[{ id: 'pages/orders.html', name: { zh: '订单列表', en: 'Orders' } }]}
        screenStatus="ready"
        versions={[
          { version: 2, state: 'current' },
          { version: 1, state: 'superseded' },
        ]}
        activeVersion="draft"
        title="订单管理"
        locale="zh"
        refreshKey={0}
        onClose={vi.fn()}
      />,
    );

    await screen.findByText('始终最新', { selector: '.wb-chip--live' });

    const latestRadio = screen.getByRole('radio', { name: /始终最新/i });
    const lockedRadio = screen.getByRole('radio', { name: /锁定版本/i });
    expect(latestRadio.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(lockedRadio);
    expect(lockedRadio.getAttribute('aria-checked')).toBe('true');

    // Select v1 in the locked target dropdown
    const targetTrigger = screen.getByRole('button', { name: '锁定目标版本' });
    fireEvent.click(targetTrigger);
    fireEvent.click(screen.getByRole('option', { name: 'v1' }));

    fireEvent.click(screen.getByRole('button', { name: '创建链接' }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        'proj-1',
        expect.objectContaining({
          reqId: 'req-1',
          screenId: 'pages/orders.html',
          access: 'team',
          versionMode: 'locked',
          lockedVersion: 1,
        }),
      );
    });

    await screen.findByText('锁定 v1', { selector: '.wb-chip--locked' });
  });

  it('displays 始终最新 vs 锁定版本 vN badges in SharedWorkbenchView header', async () => {
    localStorage.setItem(WORKBENCH_PREFS_STORAGE_KEY, JSON.stringify({ locale: 'zh' }));
    const resolvePayload = (mode: 'latest' | 'locked', lockedVersion?: number): ShareLinkResolveResponse => ({
      shareLink: {
        id: `shr-${mode}`,
        token: `tok-${mode}`,
        projectId: 'proj-1',
        reqId: 'req-1',
        access: 'team',
        versionMode: mode,
        ...(lockedVersion !== undefined ? { lockedVersion } : {}),
        url: `/share/tok-${mode}`,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      project: { id: 'proj-1', name: 'infer-next-test' },
      requirement: null,
      status: null,
      teamRequirement: {
        title: '模型测试管理',
        version: lockedVersion ?? 2,
        markdown: '# 模型测试管理\n\n## 范围\n测试内容',
      },
      previewUrl: null,
      pages: [],
    });

    const spy = vi.spyOn(shareProvider, 'resolveWorkbenchShareLink')
      .mockResolvedValueOnce(resolvePayload('latest'))
      .mockResolvedValueOnce(resolvePayload('locked', 1));

    const { rerender } = render(<SharedWorkbenchView token="tok-latest" />);
    await screen.findByText('始终最新');

    rerender(<SharedWorkbenchView token="tok-locked" />);
    await screen.findByText('锁定版本 v1');
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
