// @vitest-environment jsdom
/**
 * H1 — the spec-check side panel: what a designer reads for each state, that
 * issue rows carry no selectors or code words, and that clicking a row asks
 * the host to reveal that element (and clicking again clears it).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { DesignConformanceReport } from '@open-design/contracts';

import { I18nProvider } from '../../src/i18n';
import { DesignConformancePanel } from '../../src/components/DesignConformancePanel';

afterEach(() => { cleanup(); });

const render = (ui: ReactElement) => rtlRender(<I18nProvider initial="zh-CN">{ui}</I18nProvider>);

const REPORT: DesignConformanceReport = {
  version: 1,
  designSystem: { id: 'dce6-cloud-console', title: 'DCE6 云控制台' },
  file: 'clusters.html',
  checkedAt: '2026-11-01T00:00:00.000Z',
  sourceSha256: 'a'.repeat(64),
  summary: {
    ok: false,
    issueCount: 2,
    bySeverity: { error: 2, warning: 0, info: 0 },
    byKind: { 'token.color': 1, 'component.unknown': 1 },
    coverage: {
      declarations: { checked: 45, tokenized: 30, ratio: 0.667 },
      components: { recognized: 7, unknown: 1, byLib: { core: 7 }, byComponent: { 'core/button': 3 } },
    },
  },
  issues: [
    {
      id: 'color1', kind: 'token.color', detail: 'literal', severity: 'error', actual: '#3A7BD5', message: 'en',
      suggestion: { token: '--accent', value: '#226bdb', distance: 18 },
      location: { kind: 'rule', selector: '.status-link', property: 'color', source: { line: 200, column: 16 }, elements: [{ tag: 'a', selector: '[data-od-id="cluster-a"]', odId: 'cluster-a' }, { tag: 'a', selector: '[data-od-id="cluster-b"]', odId: 'cluster-b' }], elementCount: 2 },
    },
    {
      id: 'comp1', kind: 'component.unknown', detail: 'unstyled-control', severity: 'error', actual: 'button.cta-create', message: 'en',
      suggestion: { component: { name: 'button', lib: 'core', tag: 'dao-button', page: 'preview/components/core/button.html' } },
      location: { kind: 'element', elements: [{ tag: 'button', selector: '[data-od-id="create"]', odId: 'create' }], elementCount: 1 },
    },
  ],
};

const noop = () => {};

describe('DesignConformancePanel', () => {
  it('lists the deviations in designer language and groups them', () => {
    render(<DesignConformancePanel state={{ status: 'ready', response: { designSystemId: 'dce6-cloud-console', report: REPORT } }} activeIssueId={null} revealMissing={false} onReveal={noop} onRetry={noop} onClose={noop} />);
    expect(screen.getByText('对照设计系统：DCE6 云控制台')).toBeTruthy();
    expect(screen.getByTestId('conformance-summary').textContent).toContain('发现 2 项偏差，其中 2 项需要修正。');
    expect(screen.getByTestId('conformance-summary').textContent).toContain('30 / 45 处样式直接使用了设计系统的规范值');
    expect(screen.getByTestId('conformance-summary').textContent).toContain('识别出 7 个设计系统组件 · core 7 个');
    const rows = screen.getAllByTestId('conformance-issue');
    expect(rows.map((row) => row.textContent)).toEqual([
      '这个按钮不是设计系统组件可以使用 core 的「button」组件',
      '颜色 #3A7BD5 不在设计系统里最接近 accent #226bdb影响 2 处',
    ]);
    for (const row of rows) {
      expect(row.textContent).not.toContain('.status-link');
      expect(row.textContent).not.toContain('data-od-id');
    }
    expect(screen.getByRole('region', { name: '组件' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '颜色' })).toBeTruthy();
  });

  it('clicking a row reveals its first element; clicking the active row clears', () => {
    const onReveal = vi.fn();
    const { rerender } = render(<DesignConformancePanel state={{ status: 'ready', response: { designSystemId: 'd', report: REPORT } }} activeIssueId={null} revealMissing={false} onReveal={onReveal} onRetry={noop} onClose={noop} />);
    fireEvent.click(screen.getAllByTestId('conformance-issue')[1]!);
    expect(onReveal).toHaveBeenLastCalledWith({ issueId: 'color1', elementId: 'cluster-a', selector: '[data-od-id="cluster-a"]' });
    rerender(<I18nProvider initial="zh-CN"><DesignConformancePanel state={{ status: 'ready', response: { designSystemId: 'd', report: REPORT } }} activeIssueId="color1" revealMissing={false} onReveal={onReveal} onRetry={noop} onClose={noop} /></I18nProvider>);
    const active = screen.getAllByTestId('conformance-issue')[1]!;
    expect(active.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(active);
    expect(onReveal).toHaveBeenLastCalledWith(null);
  });

  it('says so when the element could not be found on the page', () => {
    render(<DesignConformancePanel state={{ status: 'ready', response: { designSystemId: 'd', report: REPORT } }} activeIssueId="comp1" revealMissing onReveal={noop} onRetry={noop} onClose={noop} />);
    expect(screen.getByRole('status').textContent).toBe('页面里暂时找不到这个元素，可能已被改动。');
  });

  it('offers the component preview page when the suggestion names one', () => {
    const onOpen = vi.fn();
    render(<DesignConformancePanel state={{ status: 'ready', response: { designSystemId: 'd', report: REPORT } }} activeIssueId={null} revealMissing={false} onReveal={noop} onRetry={noop} onClose={noop} onOpenDesignSystemPage={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: '查看组件预览' }));
    expect(onOpen).toHaveBeenCalledWith('preview/components/core/button.html');
  });

  it('explains a clean page, a project without a design system, and a transport error with retry', () => {
    const clean = { ...REPORT, summary: { ...REPORT.summary, ok: true, issueCount: 0, bySeverity: { error: 0, warning: 0, info: 0 } }, issues: [] };
    const { unmount } = render(<DesignConformancePanel state={{ status: 'ready', response: { designSystemId: 'd', report: clean } }} activeIssueId={null} revealMissing={false} onReveal={noop} onRetry={noop} onClose={noop} />);
    expect(screen.getByText('这个页面符合设计系统规范。')).toBeTruthy();
    expect(screen.queryAllByTestId('conformance-issue')).toEqual([]);
    unmount();

    render(<DesignConformancePanel state={{ status: 'ready', response: { designSystemId: null, report: null, reason: 'no-design-system' } }} activeIssueId={null} revealMissing={false} onReveal={noop} onRetry={noop} onClose={noop} />);
    expect(screen.getByText('这个项目还没有选择设计系统，所以没法检查页面是否符合规范。')).toBeTruthy();
    cleanup();

    const onRetry = vi.fn();
    const onClose = vi.fn();
    render(<DesignConformancePanel state={{ status: 'error' }} activeIssueId={null} revealMissing={false} onReveal={noop} onRetry={onRetry} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭规范检查' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
