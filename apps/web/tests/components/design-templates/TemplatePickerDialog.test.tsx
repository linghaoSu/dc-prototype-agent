// @vitest-environment jsdom
// H3 — the "start from a template page" picker: groups the design system's
// template pages by kind, previews the selected one, and hands the chosen
// template back; loading and empty states say so in designer language.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../../src/i18n';
import { TemplatePickerDialog } from '../../../src/components/design-templates/TemplatePickerDialog';
import type { DesignTemplatePageWithPreview } from '../../../src/providers/design-templates';

const TEMPLATES: DesignTemplatePageWithPreview[] = [
  { id: 'app', displayName: '告警策略', page: 'preview/app.html', kind: 'list', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app.html' },
  { id: 'app-create', displayName: '创建命名空间', description: '创建表单', page: 'preview/app-create.html', kind: 'form', tags: ['创建'], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-create.html' },
  { id: 'app-steps', displayName: '创建 SeaweedFS 实例', page: 'preview/app-steps.html', kind: 'wizard', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-steps.html' },
];

afterEach(cleanup);

function renderPicker(props: Partial<React.ComponentProps<typeof TemplatePickerDialog>> = {}) {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <I18nProvider initial="zh-CN">
      <TemplatePickerDialog
        templates={TEMPLATES}
        previewUrlFor={(url) => url}
        onSelect={onSelect}
        onClose={onClose}
        {...props}
      />
    </I18nProvider>,
  );
  return { onSelect, onClose };
}

describe('TemplatePickerDialog', () => {
  it('groups template pages by kind with designer names and thumbnails', () => {
    renderPicker({ designSystemTitle: 'dce6 cloud console' });
    expect(screen.getByText('基于样板页起稿')).toBeTruthy();
    expect(screen.getByText(/dce6 cloud console/)).toBeTruthy();
    const groups = screen.getAllByTestId('template-picker-group');
    expect(groups.map((group) => group.getAttribute('data-kind'))).toEqual(['list', 'form', 'wizard']);
    expect(groups[1]!.textContent).toContain('表单页');
    expect(groups[1]!.textContent).toContain('创建命名空间');
    const cards = screen.getAllByTestId('template-picker-card');
    expect(cards).toHaveLength(3);
    expect(groups[0]!.getAttribute('role')).toBe('group');
    expect(cards[0]!.tagName).not.toBe('BUTTON');
    // Every card shows its page from the start (lazily, not only the selected one).
    const frames = document.querySelectorAll('[data-testid="template-picker-card"] iframe');
    expect(frames).toHaveLength(3);
    const frame = cards[1]!.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('/api/design-systems/user%3Adce6/static/preview/app-create.html');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('loading')).toBe('lazy');
    // No file names leak into the designer-facing surface.
    expect(screen.queryByText(/app-create\.html/)).toBeNull();
  });

  it('previews the selected template and returns it on use', () => {
    const { onSelect } = renderPicker();
    fireEvent.click(screen.getAllByTestId('template-picker-card')[1]!);
    const detail = screen.getByTestId('template-picker-detail');
    expect(detail.textContent).toContain('创建命名空间');
    expect(detail.textContent).toContain('创建表单');
    expect(screen.getByTestId('template-picker-open').getAttribute('href')).toBe('/api/design-systems/user%3Adce6/static/preview/app-create.html');
    fireEvent.click(screen.getByTestId('template-picker-use'));
    expect(onSelect).toHaveBeenCalledWith(TEMPLATES[1]);
  });

  it('marks the page’s current template and offers to switch', () => {
    renderPicker({ currentTemplateId: 'app-steps' });
    expect(screen.getAllByTestId('template-picker-card')[2]!.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('当前')).toBeTruthy();
    expect(screen.getByTestId('template-picker-use').textContent).toBe('换成这张样板页');
  });

  it('is keyboard-operable: Enter selects, Enter again uses', () => {
    const { onSelect } = renderPicker();
    const card = screen.getAllByTestId('template-picker-card')[2]!;
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(card.getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(TEMPLATES[2]);
  });

  it('explains loading and empty states', () => {
    const { onClose } = renderPicker({ templates: null });
    expect(screen.getByTestId('template-picker-loading')).toBeTruthy();
    cleanup();
    renderPicker({ templates: [] });
    expect(screen.getByTestId('template-picker-empty').textContent).toBe('这个设计系统还没有样板页。');
    expect(onClose).not.toHaveBeenCalled();
  });
});
