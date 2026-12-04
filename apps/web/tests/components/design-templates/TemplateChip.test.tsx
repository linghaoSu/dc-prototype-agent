// @vitest-environment jsdom
// H3 — the viewer's "template page" chip and its card: name, live preview,
// open-the-preview-page link, drift note, and the switch action.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageBasedOn } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { TemplateChip } from '../../../src/components/design-templates/TemplateChip';
import type { DesignTemplatePageWithPreview } from '../../../src/providers/design-templates';

const basedOn: PageBasedOn = {
  version: 1, designSystemId: 'user:dce6', templateId: 'app-create', templatePage: 'preview/app-create.html', displayName: '创建命名空间', at: '2026-11-02T08:00:00.000Z',
};
const template: DesignTemplatePageWithPreview = {
  id: 'app-create', displayName: '创建命名空间', description: '创建表单', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred',
  previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-create.html',
};

afterEach(cleanup);

describe('TemplateChip', () => {
  it('names the template, opens a card with preview and link, and fires switch', () => {
    const onSwitch = vi.fn();
    render(
      <I18nProvider initial="zh-CN">
        <TemplateChip basedOn={basedOn} template={template} previewUrl={template.previewUrl} onSwitchTemplate={onSwitch} />
      </I18nProvider>,
    );
    const chip = screen.getByTestId('template-chip');
    expect(chip.textContent).toContain('样板页：创建命名空间');
    expect(screen.queryByTestId('template-card')).toBeNull();
    fireEvent.click(chip);
    const card = screen.getByTestId('template-card');
    expect(card.querySelector('iframe')!.getAttribute('src')).toBe(template.previewUrl);
    expect(screen.getByTestId('template-card-open').getAttribute('href')).toBe(template.previewUrl);
    expect(card.textContent).toContain('创建表单');
    expect(screen.queryByTestId('template-card-drift')).toBeNull();
    fireEvent.click(screen.getByTestId('template-card-switch'));
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('template-card')).toBeNull();
  });

  it('warns when the page drifted and says when the template is gone', () => {
    render(
      <I18nProvider initial="zh-CN">
        <TemplateChip basedOn={basedOn} template={null} previewUrl={null} missingRegions={['sidebar', 'form-footer']} onSwitchTemplate={null} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('template-chip'));
    expect(screen.getByTestId('template-card-drift').textContent).toBe('本页缺少样板页的 2 个主要区域。');
    expect(screen.getByTestId('template-card-gone')).toBeTruthy();
    expect(screen.queryByTestId('template-card-switch')).toBeNull();
    // Falls back to the recorded name when the design system no longer lists the template.
    expect(screen.getByTestId('template-card-name').textContent).toBe('创建命名空间');
  });

  it('says when drift cannot be checked because the template has no labelled areas', () => {
    render(
      <I18nProvider initial="zh-CN">
        <TemplateChip basedOn={basedOn} template={template} previewUrl={template.previewUrl} missingRegions={[]} skeletonRegions={0} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('template-chip'));
    expect(screen.getByTestId('template-card-no-drift-check').textContent).toContain('带区域标识');
    expect(screen.queryByTestId('template-card-drift')).toBeNull();
  });
});
