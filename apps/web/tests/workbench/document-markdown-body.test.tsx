// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DocumentMarkdownBody } from '../../src/workbench/components/DocumentMarkdownBody';

afterEach(cleanup);

describe('DocumentMarkdownBody', () => {
  it('renders Feishu merged-cell HTML tables as real table elements with rowSpan and colSpan', () => {
    const content = [
      '### 功能清单',
      '建议对照原型查看：https://example.com/demo',
      '<table><thead><tr><th>功能模块</th><th><b>功能点</b></th></tr></thead><tbody><tr><td rowspan="2">模型服务</td><td>预置模板部署<br/>支持编辑</td></tr><tr><td>通用模板部署</td></tr></tbody></table>',
    ].join('\n');

    const { container } = render(<DocumentMarkdownBody content={content} sectionId="sec-1" />);

    expect(screen.getByText('功能清单').tagName).toBe('H4');
    const link = screen.getByRole('link', { name: 'https://example.com/demo' });
    expect(link.getAttribute('href')).toBe('https://example.com/demo');

    const table = container.querySelector('table.wb-doc-table');
    expect(table).not.toBeNull();
    const mergedCell = screen.getByText('模型服务').closest('td');
    expect(mergedCell?.getAttribute('rowspan')).toBe('2');
    expect(container.textContent).not.toContain('<table');
    expect(container.textContent).not.toContain('</td>');
  });

  it('renders GFM pipe tables, lists, quotes, inline code, and fenced code blocks', () => {
    const content = [
      '> 参考源 PRD',
      '- `deploy.html`：**新建部署**',
      '| 列 A | 列 B |',
      '| --- | --- |',
      '| 值 1 | 值 2 |',
      '```yaml',
      'replicas: 2',
      '```',
    ].join('\n');

    const { container } = render(<DocumentMarkdownBody content={content} sectionId="sec-2" />);
    expect(container.querySelector('blockquote.wb-doc-quote')?.textContent).toContain('参考源 PRD');
    expect(container.querySelector('ul.wb-doc-list li code')?.textContent).toBe('deploy.html');
    expect(container.querySelector('ul.wb-doc-list li strong')?.textContent).toBe('新建部署');
    expect(container.querySelectorAll('table.wb-doc-table tbody tr')).toHaveLength(1);
    expect(container.querySelector('pre.wb-doc-code-block code')?.textContent).toBe('replicas: 2');
  });
});
