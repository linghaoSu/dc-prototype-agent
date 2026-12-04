// @vitest-environment jsdom
/**
 * 执行记录里的宿主 `od` 命令(线上反馈,2026-11-04):
 *  ① `"$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path tokens.css` 画成一行摘要
 *     「读取设计系统文件 tokens.css」,读回来的文件内容不渲染;标题里不出现 `$OD_BIN`。
 *     认不出的 `od` 子命令:标题折叠成 `od …`,输出超过 20 行只留前 20 行。
 *  ② 失败的命令行要能看到为什么:退出码(agent 给了才有)+ 输出末尾几行。
 * 从真事件流(`buildTurnBlocks`)验起。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { PersistedAgentEvent } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ToolRow } from '../../../src/components/chat/primitives/ToolRow';
import { buildTurnBlocks } from '../../../src/runtime/chat/build-turn-blocks';
import type { ToolRow as ToolRowData, TurnBlock } from '../../../src/runtime/chat/contract';

afterEach(cleanup);

const TOKENS = ':root {\n  --brand-primary-9f3: #0af;\n  --radius: 4px;\n}\n';

function rowsOf(blocks: TurnBlock[]): ToolRowData[] {
  const out: ToolRowData[] = [];
  const walk = (items: readonly unknown[]): void => {
    for (const item of items) {
      const node = item as { kind?: string; items?: readonly unknown[]; segment?: { items?: readonly unknown[] } };
      if (node.kind === 'tool') out.push(item as ToolRowData);
      if (node.items) walk(node.items);
      if (node.segment?.items) walk(node.segment.items);
    }
  };
  walk(blocks as unknown as readonly unknown[]);
  return out;
}

function rowFor(command: string, result: { content: string; isError?: boolean } | null): ToolRowData {
  const events = [
    { kind: 'tool_use', id: 't1', name: 'Bash', input: { command }, startedAt: 1000 },
    ...(result ? [{ kind: 'tool_result', toolUseId: 't1', content: result.content, isError: result.isError ?? false, completedAt: 4100 }] : []),
  ] as unknown as PersistedAgentEvent[];
  const row = rowsOf(buildTurnBlocks({ events, runStatus: result ? 'succeeded' : 'running', nowMs: 5000 }))[0];
  if (!row) throw new Error('fixture: no tool row');
  return row;
}

const show = (row: ToolRowData) => render(<I18nProvider initial="zh-CN"><ToolRow row={row} running={row.pending} /></I18nProvider>);

describe('host od command rows', () => {
  it('design-systems read: one summary line with the file and time; the file content is not rendered', () => {
    const row = rowFor('"$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path tokens.css', { content: TOKENS });
    expect(row.terminal).toBeNull();
    const { container } = show(row);
    const line = screen.getByTestId('host-command-row');
    expect(line.getAttribute('data-host-action')).toBe('ds-read');
    expect(line.textContent).toContain('读取设计系统文件 tokens.css');
    expect(line.textContent).toContain('3.1s');
    expect(container.innerHTML).not.toContain('--brand-primary-9f3');
    expect(container.innerHTML).not.toContain('OD_BIN');
    expect(container.querySelector('details')).toBeNull();
  });

  it('a failed host tool shows exit code and the last lines of its output', () => {
    const row = rowFor('"$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path nope.css', { content: 'Exit code 1\n{"ok":false,"error":{"message":"path is not declared in the manifest"}}', isError: true });
    const { container } = show(row);
    expect(screen.getByTestId('host-command-row').textContent).toContain('读取设计系统文件 nope.css');
    expect(screen.getByTestId('command-failure-exit').textContent).toContain('退出码 1');
    expect(container.textContent).toContain('path is not declared in the manifest');
  });

  it('an unknown od subcommand: title folded to od, output cut to 20 lines with a note', () => {
    const output = Array.from({ length: 50 }, (_, i) => `component-${i + 1}`).join('\n');
    const row = rowFor('"$OD_NODE_BIN" "$OD_BIN" page components index.html', { content: output });
    expect(row.title).toBe('od page components index.html');
    const { container } = show(row);
    expect(container.innerHTML).not.toContain('OD_BIN');
    const details = container.querySelector('details');
    if (details) details.open = true;
    expect(row.terminalOmittedLines).toBe(30);
    expect(row.terminal?.split('\n')).toHaveLength(20);
  });

  it('② a failed mixed command shows why: exit code when known + the tail of its output', () => {
    const row = rowFor('ls -a; command -v python3; "$OD_NODE_BIN" "$OD_BIN" tools design-systems --help', { content: '.\n..\nindex.html\nerror: unknown command "--help"', isError: true });
    expect(row.title).toBe('ls -a; command -v python3; od tools design-systems --help');
    const { container } = show(row);
    expect(container.querySelector('details')).not.toBeNull();
    expect(container.textContent).toContain('error: unknown command "--help"');
    // No exit code in the output → none is invented.
    expect(screen.queryByTestId('command-failure-exit')).toBeNull();
    expect(container.innerHTML).not.toContain('OD_NODE_BIN');
  });

  it('a failure with no output says so instead of an empty box', () => {
    const row = rowFor('ls -a; false', { content: '', isError: true });
    const { container } = show(row);
    expect(container.textContent).toContain('没有输出');
  });
});
