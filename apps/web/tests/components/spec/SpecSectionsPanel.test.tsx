// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSpecUpdateRequest } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { ProjectSpecRequestError } from '../../../src/providers/project-spec';
import { SpecSectionsPanel, type SpecSectionsPanelState } from '../../../src/components/spec/SpecSectionsPanel';
import { buildFixtureReport, buildFixtureSpec } from '../../fixtures/project-spec';

afterEach(cleanup);

function ready(): SpecSectionsPanelState {
  const spec = buildFixtureSpec();
  return { status: 'ready', spec, report: buildFixtureReport(spec) };
}

function renderPanel(state: SpecSectionsPanelState, overrides: Partial<React.ComponentProps<typeof SpecSectionsPanel>> = {}) {
  const onRequestUpdate = vi.fn(async (_request: ProjectSpecUpdateRequest) => ({ runId: 'run_02', conversationId: 'c1', assistantMessageId: 'm1' }));
  const onRefresh = vi.fn();
  const onLocateSection = vi.fn();
  const onLocateElement = vi.fn();
  const onRemoveScreen = vi.fn(async () => {});
  const onClose = vi.fn();
  const view = render(
    <I18nProvider initial="zh-CN">
      <SpecSectionsPanel
        state={state}
        onRequestUpdate={onRequestUpdate}
        onRefresh={onRefresh}
        onLocateSection={onLocateSection}
        onLocateElement={onLocateElement}
        onRemoveScreen={onRemoveScreen}
        onClose={onClose}
        {...overrides}
      />
    </I18nProvider>,
  );
  return { view, onRequestUpdate, onRefresh, onLocateSection, onLocateElement, onRemoveScreen, onClose };
}

const rowById = (id: string) => screen.getAllByTestId('spec-section-row').find((row) => row.getAttribute('data-section-id') === id)!;
const checkOf = (id: string) => rowById(id).querySelector('input[type="checkbox"]') as HTMLInputElement;

describe('SpecSectionsPanel', () => {
  it('draws the screen tree, ticks the outdated sections by default and shows suggestions unticked', () => {
    renderPanel(ready());
    expect(screen.getByText('文档结构')).toBeTruthy();
    expect(screen.getByTestId('spec-panel-summary').textContent).toContain('3 节过期');
    expect(screen.getAllByTestId('spec-screen').map((s) => s.getAttribute('data-screen-id'))).toEqual(['screen.order-list', 'screen.approve']);

    expect(checkOf('screen.order-list.fields').checked).toBe(true);
    expect(checkOf('screen.order-list.annotations').checked).toBe(true);
    expect(checkOf('screen.approve.purpose').checked).toBe(true);
    expect(checkOf('screen.order-list.rules').checked).toBe(false);
    expect(checkOf('screen.order-list.acceptance').checked).toBe(false);
    expect(checkOf('screen.order-list.purpose').checked).toBe(false);
    // An absent section is listed but cannot be ticked.
    expect(checkOf('screen.order-list.entryExit').disabled).toBe(true);
    expect(rowById('screen.order-list.entryExit').textContent).toContain('尚未生成');

    expect(rowById('screen.order-list.fields').getAttribute('data-status')).toBe('outdated');
    const reasons = rowById('screen.order-list.fields').querySelector('[data-testid="spec-section-reasons"]')!.textContent!;
    expect(reasons).toContain('pages/order-list.html 自撰写后有改动');
    expect(reasons).toContain('已不在页面中');
    expect(rowById('screen.order-list.rules').querySelector('[data-testid="spec-section-suggested"]')!.textContent).toBe('建议与字段一起更新');
    expect(rowById('screen.order-list.purpose').querySelector('[data-testid="spec-section-suggested"]')).toBeNull();
    expect(rowById('screen.order-list.questions').textContent).toContain('1 个问题已有回答');
    expect(screen.getByText('页面已删除')).toBeTruthy();
    expect(screen.getByTestId('spec-new-screens').textContent).toContain('pages/settings.html');
    expect(screen.getByTestId('spec-will-read').textContent).toContain('pages/order-list.html (已记录版本)');
    expect(screen.getByTestId('spec-will-read').textContent).not.toContain('aaaaaaa');
  });

  it('sends the ticked sections with the report fingerprint as baseFingerprint, then refreshes', async () => {
    const state = ready();
    const { onRequestUpdate, onRefresh } = renderPanel(state);
    fireEvent.click(checkOf('screen.order-list.rules'));
    fireEvent.click(checkOf('screen.approve.purpose'));
    fireEvent.click(screen.getByTestId('spec-new-screen-check'));
    fireEvent.click(screen.getByTestId('spec-update-selected'));
    await waitFor(() => expect(onRequestUpdate).toHaveBeenCalledTimes(1));
    const body = onRequestUpdate.mock.calls[0]![0];
    expect(body).toEqual({
      mode: 'sections',
      sectionIds: ['screen.order-list.annotations', 'screen.order-list.fields', 'screen.order-list.rules'],
      newScreens: [{ nodeIds: ['page=pages%2Fsettings.html&state=&viewport=1440x900'], file: 'pages/settings.html', title: '设置' }],
      baseFingerprint: state.status === 'ready' ? state.spec.fingerprint : '',
      reason: [
        { sectionId: 'screen.order-list.annotations', reasons: [{ kind: 'element-missing', file: 'pages/order-list.html', elementIds: ['approve-note-input'] }] },
        { sectionId: 'screen.order-list.fields', reasons: expect.arrayContaining([expect.objectContaining({ kind: 'page-changed' })]) },
      ],
    });
    await waitFor(() => expect(screen.getByTestId('spec-update-notice').getAttribute('data-kind')).toBe('started'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    // The accepted rows are generating now: nothing stays ticked for a second press.
    expect(screen.getByTestId('spec-selected-count').textContent).toBe('已选 0 节');
    expect((screen.getByTestId('spec-update-selected') as HTMLButtonElement).disabled).toBe(true);
  });

  it('never sends generating or absent rows and counts only checkable ticks', async () => {
    const state = ready();
    const { onRequestUpdate } = renderPanel(state, { generating: new Set(['screen.order-list.fields']) });
    expect(rowById('screen.order-list.fields').getAttribute('data-status')).toBe('generating');
    expect(checkOf('screen.order-list.fields').disabled).toBe(true);
    // Seeded ticks: fields (generating → dropped), annotations, approve.purpose.
    expect(screen.getByTestId('spec-selected-count').textContent).toBe('已选 2 节');
    fireEvent.click(screen.getByTestId('spec-update-selected'));
    await waitFor(() => expect(onRequestUpdate).toHaveBeenCalledTimes(1));
    expect(onRequestUpdate.mock.calls[0]![0].sectionIds).toEqual(['screen.order-list.annotations', 'screen.approve.purpose']);
  });

  it('on 409 SPEC_BASE_STALE tells the user and refreshes the report; a busy update does not refresh', async () => {
    const stale = vi.fn(async () => { throw new ProjectSpecRequestError(409, 'SPEC_BASE_STALE', 'stale'); });
    const { onRefresh } = renderPanel(ready(), { onRequestUpdate: stale });
    fireEvent.click(screen.getByTestId('spec-update-selected'));
    await waitFor(() => expect(screen.getByTestId('spec-update-notice').getAttribute('data-kind')).toBe('stale'));
    expect(screen.getByTestId('spec-update-notice').textContent).toContain('请重新勾选');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    cleanup();

    const busy = vi.fn(async () => { throw new ProjectSpecRequestError(409, 'SPEC_UPDATE_BUSY', 'busy'); });
    const second = renderPanel(ready(), { onRequestUpdate: busy });
    fireEvent.click(screen.getByTestId('spec-update-selected'));
    await waitFor(() => expect(screen.getByTestId('spec-update-notice').getAttribute('data-kind')).toBe('busy'));
    expect(second.onRefresh).not.toHaveBeenCalled();
    cleanup();

    // Slice B's third 409: no agent to run the update. Not a stale report, so no refresh either.
    const noAgent = vi.fn(async () => { throw new ProjectSpecRequestError(409, 'AGENT_UNAVAILABLE', 'no agent'); });
    const third = renderPanel(ready(), { onRequestUpdate: noAgent });
    fireEvent.click(screen.getByTestId('spec-update-selected'));
    await waitFor(() => expect(screen.getByTestId('spec-update-notice').getAttribute('data-kind')).toBe('no-agent'));
    expect(screen.getByTestId('spec-update-notice').textContent).toContain('没有可用的智能体');
    expect(third.onRefresh).not.toHaveBeenCalled();
  });

  it('re-seeds the ticks when a fresh report arrives', () => {
    const state = ready();
    const { view } = renderPanel(state);
    fireEvent.click(checkOf('screen.order-list.rules'));
    expect(checkOf('screen.order-list.rules').checked).toBe(true);
    const spec = buildFixtureSpec();
    const report = buildFixtureReport(spec);
    report.computedAt = '2026-11-02T10:00:00.000Z';
    report.sections = report.sections.filter((row) => row.id !== 'screen.order-list.fields');
    act(() => {
      view.rerender(
        <I18nProvider initial="zh-CN">
          <SpecSectionsPanel state={{ status: 'ready', spec, report }} onRequestUpdate={vi.fn()} onRefresh={vi.fn()} onLocateSection={vi.fn()} onClose={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(checkOf('screen.order-list.rules').checked).toBe(false);
    expect(checkOf('screen.order-list.fields').checked).toBe(false);
    expect(checkOf('screen.order-list.annotations').checked).toBe(true);
  });

  it('locates sections in the document and elements on the page, and marks elements the report says are gone', () => {
    const { onLocateSection, onLocateElement } = renderPanel(ready());
    fireEvent.click(rowById('screen.order-list.rules').querySelector('[data-testid="spec-section-locate"]')!);
    expect(onLocateSection).toHaveBeenCalledWith('screen.order-list.rules', 'screen.order-list');
    const toggle = rowById('screen.order-list.annotations').querySelector('[data-testid="spec-section-elements-toggle"]')!;
    const accordion = rowById('screen.order-list.annotations').querySelector('[data-testid="spec-section-elements"]')!;
    expect(accordion.classList.contains('open')).toBe(false);
    fireEvent.click(toggle);
    expect(accordion.classList.contains('open')).toBe(true);
    const elements = rowById('screen.order-list.annotations').querySelectorAll('[data-testid="spec-element"]');
    expect(elements).toHaveLength(2);
    expect(elements[0]!.textContent).toContain('状态筛选');
    expect(elements[0]!.getAttribute('data-lost')).toBeNull();
    expect(elements[1]!.getAttribute('data-lost')).toBe('true');
    expect(elements[1]!.textContent).toContain('元素已不在页面中');
    fireEvent.click(elements[0]!);
    expect(onLocateElement).toHaveBeenCalledWith('screen.order-list', 'status-filter');
  });

  it('removes a retired screen after the dialog confirms and refreshes', async () => {
    const { onRemoveScreen, onRefresh } = renderPanel(ready());
    fireEvent.click(screen.getByTestId('spec-remove-screen'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('审批结果');
    expect(onRemoveScreen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('spec-remove-screen-confirm'));
    await waitFor(() => expect(onRemoveScreen).toHaveBeenCalledWith('screen.approve', '审批结果'));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  });

  it('shows the generate entry when there is no spec and the legacy hint for an old document', () => {
    const onGenerateDocument = vi.fn();
    renderPanel({ status: 'missing', legacyHtml: false }, { onGenerateDocument });
    expect(screen.getByTestId('spec-panel-missing').textContent).toContain('还没有需求说明');
    fireEvent.click(screen.getByText('生成项目文档'));
    expect(onGenerateDocument).toHaveBeenCalled();
    cleanup();
    renderPanel({ status: 'missing', legacyHtml: true });
    expect(screen.getByTestId('spec-panel-missing').textContent).toContain('旧版文档');
  });

  it('hides the checkboxes’ action row for a read-only viewer', () => {
    renderPanel(ready(), { readOnly: true });
    expect(screen.queryByTestId('spec-panel-actions')).toBeNull();
    expect(checkOf('screen.order-list.fields').disabled).toBe(true);
    expect(screen.queryByTestId('spec-remove-screen')).toBeNull();
  });
});
