// @vitest-environment jsdom
/**
 * H1 — 执行记录里的「规范检查 · N 项偏差」行:只在拿到页面缓存时出现,
 * 一行汇总 + 逐页数字,文件名可点开;没有数据时一行都不画(§3 降级)。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { PersistedAgentEvent } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ExecutionShell } from '../../../src/components/chat/ExecutionShell';
import { buildTurnBlocks } from '../../../src/runtime/chat/build-turn-blocks';
import type { ExecutionShell as ShellData } from '../../../src/runtime/chat/contract';

afterEach(() => { cleanup(); });

const render = (ui: ReactElement) => rtlRender(<I18nProvider initial="zh-CN">{ui}</I18nProvider>);

function shell(): ShellData {
  const events: PersistedAgentEvent[] = [
    { kind: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'home.html', content: '<html/>' } },
    { kind: 'tool_result', toolUseId: 't1', content: 'ok', isError: false },
  ];
  const [first] = buildTurnBlocks({ events, runStatus: 'succeeded', nowMs: 60_000 }).filter((b): b is ShellData => b.kind === 'shell');
  if (!first) throw new Error('no shell');
  return first;
}

describe('ExecutionShell · 规范检查行', () => {
  it('汇总偏差数,展开列出每个页面,点文件名打开', () => {
    const onOpenFile = vi.fn();
    render(
      <ExecutionShell
        shell={shell()}
        deferCollapsedBodies={false}
        onOpenFile={onOpenFile}
        conformance={{ total: 3, ok: false, files: [
          { path: 'pages/home.html', label: 'home.html', count: 3, ok: false },
          { path: 'about.html', label: 'about.html', count: 0, ok: true },
        ] }}
      />,
    );
    expect(screen.getByTestId('conformance-record').textContent).toBe('规范检查 · 3 项偏差');
    const record = screen.getByTestId('conformance-record').closest('details');
    expect(record?.textContent).toContain('home.html · 3 项偏差');
    expect(record?.textContent).toContain('about.html · 符合规范');
    const openButton = Array.from(record!.querySelectorAll('button')).find((b) => b.textContent === 'home.html');
    fireEvent.click(openButton!);
    expect(onOpenFile).toHaveBeenCalledWith('pages/home.html');
  });

  it('全部符合时用完成态措辞', () => {
    render(<ExecutionShell shell={shell()} deferCollapsedBodies={false} conformance={{ total: 0, ok: true, files: [{ path: 'home.html', label: 'home.html', count: 0, ok: true }] }} />);
    expect(screen.getByTestId('conformance-record').textContent).toBe('规范检查 · 符合规范');
  });

  it('没有缓存结果时不出现这一行,也不留占位', () => {
    render(<ExecutionShell shell={shell()} deferCollapsedBodies={false} conformance={null} />);
    expect(screen.queryByTestId('conformance-record')).toBeNull();
    expect(screen.queryByText(/规范检查/)).toBeNull();
  });
});
