// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageComponentInstance } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ComponentCard } from '../../../src/components/design-components/ComponentCard';

afterEach(cleanup);

const button: PageComponentInstance = {
  ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button',
  previewPage: 'preview/components/core/button.html', previewUrl: '/api/design-systems/user%3Adce6/static/preview/components/core/button.html',
  docsUrl: 'http://192.0.2.100:30000', count: 3, elements: [], known: true,
};

function renderCard(props: Partial<React.ComponentProps<typeof ComponentCard>> = {}) {
  return render(
    <I18nProvider initial="zh-CN">
      <ComponentCard component={button} previewUrl={button.previewUrl ?? null} {...props} />
    </I18nProvider>,
  );
}

describe('ComponentCard', () => {
  it('leads with the library and the designer name, links the preview page and docs, and folds dev info away', () => {
    renderCard({ onClose: vi.fn() });
    expect(screen.getByTestId('component-card-lib').textContent).toBe('dao-style');
    expect(screen.getByTestId('component-card-name').textContent).toBe('按钮');
    expect(screen.getByText('本页 3 处')).toBeTruthy();
    expect(screen.getByTestId('component-card-preview').getAttribute('href')).toBe(button.previewUrl);
    expect(screen.getByTestId('component-card-preview').textContent).toContain('打开预览页');
    expect(screen.getByTestId('component-card-docs').getAttribute('href')).toBe('http://192.0.2.100:30000');
    const dev = screen.getByTestId('component-card-dev') as HTMLDetailsElement;
    expect(dev.open).toBe(false);
    expect(dev.textContent).toContain('开发信息');
    expect(dev.textContent).toContain('dao-button');
    expect(dev.textContent).toContain('core/button');
    // Nothing code-flavoured outside the disclosure.
    const card = screen.getByTestId('component-card');
    const outside = card.textContent!.replace(dev.textContent!, '');
    expect(outside).not.toContain('dao-button');
    expect(outside).not.toContain('core/button');
    expect(card.querySelector('iframe')?.getAttribute('src')).toBe(button.previewUrl);
  });

  it('links the library llms.txt as LLM docs only when the manifest names one', () => {
    renderCard({ onClose: vi.fn() });
    expect(screen.queryByTestId('component-card-llms')).toBeNull();
    cleanup();
    renderCard({ component: { ...button, llmsUrl: 'http://192.0.2.100:30000/llms.txt' } });
    const link = screen.getByTestId('component-card-llms');
    expect(link.getAttribute('href')).toBe('http://192.0.2.100:30000/llms.txt');
    expect(link.textContent).toContain('LLM 文档');
  });

  it('closes and highlights through its callbacks', () => {
    const onClose = vi.fn();
    const onHighlightAll = vi.fn();
    renderCard({ onClose, onHighlightAll });
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('component-card-highlight'));
    expect(onHighlightAll).toHaveBeenCalledWith('core/button');
  });

  it('explains a component the design system does not know and one without a preview page', () => {
    renderCard({ component: { ...button, known: false, previewUrl: undefined, previewPage: undefined, docsUrl: undefined }, previewUrl: null });
    expect(screen.getByText('当前设计系统里没有这个组件。')).toBeTruthy();
    expect(screen.queryByTestId('component-card-preview')).toBeNull();
    expect(screen.queryByTestId('component-card-docs')).toBeNull();
    cleanup();
    renderCard({ component: { ...button, previewUrl: undefined }, previewUrl: null });
    expect(screen.getByText('这个组件没有预览页。')).toBeTruthy();
  });
});
