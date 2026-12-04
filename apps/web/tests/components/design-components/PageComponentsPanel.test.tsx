// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageComponentsResponse } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { PageComponentsPanel } from '../../../src/components/design-components/PageComponentsPanel';

afterEach(cleanup);

const page: PageComponentsResponse = {
  file: 'index.html',
  designSystemId: 'user:dce6',
  libs: [{ id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' }],
  components: [
    { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', tag: 'dao-button', count: 3, elements: [], known: true, previewUrl: '/p/button.html' },
    { ref: 'core/tag', lib: 'core', name: 'tag', displayName: '标签', libDisplayName: 'dao-style', count: 2, elements: [], known: true },
    { ref: 'biz/card', lib: 'biz', name: 'card', displayName: 'card', libDisplayName: 'biz', count: 1, elements: [], known: false },
  ],
  total: 6,
};

function renderPanel(props: Partial<React.ComponentProps<typeof PageComponentsPanel>> = {}) {
  const onHighlight = vi.fn();
  render(
    <I18nProvider initial="zh-CN">
      <PageComponentsPanel page={page} previewUrlFor={(url) => url ?? null} highlightedRef={null} onHighlight={onHighlight} {...props} />
    </I18nProvider>,
  );
  return { onHighlight };
}

describe('PageComponentsPanel', () => {
  it('lists components by library with counts and a total, mirroring od page components', () => {
    renderPanel();
    expect(screen.getByText('本页组件')).toBeTruthy();
    expect(screen.getByTestId('page-components-total').textContent).toBe('共 6 处组件');
    const libs = screen.getAllByTestId('page-components-lib');
    expect(libs).toHaveLength(2);
    expect(libs[0]!.textContent).toContain('dao-style');
    expect(libs[0]!.querySelector('a')?.getAttribute('href')).toBe('http://192.0.2.100:30000');
    const rows = screen.getAllByTestId('page-components-row');
    expect(rows.map((row) => row.getAttribute('data-ref'))).toEqual(['core/button', 'core/tag', 'biz/card']);
    expect(rows[0]!.textContent).toContain('按钮');
    expect(rows[0]!.textContent).toContain('3');
    expect(rows[2]!.textContent).toContain('当前设计系统里没有这个组件。');
    expect(screen.queryByText('dao-button')).toBeNull();
  });

  it('shows an LLM docs link in a library header only when the lib carries llms.txt', () => {
    renderPanel();
    expect(screen.queryByTestId('page-components-lib-llms')).toBeNull();
    cleanup();
    renderPanel({ page: { ...page, libs: [{ ...page.libs[0]!, llmsUrl: 'http://192.0.2.100:30000/llms.txt' }] } });
    const links = screen.getAllByTestId('page-components-lib-llms');
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('http://192.0.2.100:30000/llms.txt');
    expect(links[0]!.textContent).toBe('LLM 文档');
  });

  it('highlights all instances of a row and opens its card underneath', () => {
    const { onHighlight } = renderPanel();
    fireEvent.click(screen.getAllByTestId('page-components-row')[0]!);
    expect(onHighlight).toHaveBeenCalledWith('core/button');
    expect(screen.getByTestId('component-card')).toBeTruthy();
    expect(screen.getByTestId('component-card-preview').getAttribute('href')).toBe('/p/button.html');
  });

  it('clears a pressed highlight on second click', () => {
    const { onHighlight } = renderPanel({ highlightedRef: 'core/button' });
    const row = screen.getAllByTestId('page-components-row')[0]!;
    expect(row.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(row);
    expect(onHighlight).toHaveBeenCalledWith(null);
  });

  it('offers recognition when nothing is marked yet and reports the outcome', () => {
    const onRecognize = vi.fn();
    renderPanel({ page: { ...page, components: [], total: 0 }, onRecognize, recognizeState: { kind: 'idle' } });
    expect(screen.getByTestId('page-components-empty').textContent).toContain('这一页还没有标注组件。');
    fireEvent.click(screen.getByTestId('page-components-recognize'));
    expect(onRecognize).toHaveBeenCalledTimes(1);
    cleanup();
    renderPanel({ page: { ...page, components: [], total: 0 }, onRecognize, recognizeState: { kind: 'done', added: 4 } });
    expect(screen.getByTestId('page-components-status').textContent).toBe('已标注 4 处组件。');
    cleanup();
    renderPanel({ page: { ...page, designSystemId: null, components: [], total: 0 }, onRecognize });
    expect(screen.getByText('项目没有设计系统，无法识别组件。')).toBeTruthy();
    expect(screen.queryByTestId('page-components-recognize')).toBeNull();
  });
});
