// @vitest-environment jsdom
/**
 * #86:一串命令的执行记录行要说实话 —— 跑了什么、哪一段失败了。
 *
 * 真机 run `2e26b103-d5f4-4260-88b2-6b9f2c8370d8`(events.jsonl 182–184):agent 一次跑了五段,
 * 前四段读设计系统文件、搜图标与交互,全部成功;最后一段 rg 猜错了路径
 * (文件其实在 `card-layout/` 下),于是整条退出码非 0。界面按权重最高的第一段画成
 * 「读取 expansion.html 失败 0.6s」,正文只看得到 rg 那句 stderr —— 用户读成
 * 「设计系统文件读不出来」。
 *
 * 命令形态与 stderr 逐字取自那次记录;rg 的模式在交接里被省略,这里用同形的模式补上。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { PersistedAgentEvent } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ToolRow } from '../../../src/components/chat/primitives/ToolRow';
import { buildTurnBlocks } from '../../../src/runtime/chat/build-turn-blocks';
import type { ExecutionShell, ShellItem, ToolRow as ToolRowData } from '../../../src/runtime/chat/contract';

afterEach(cleanup);

const RUN_GITLAB = '/od/run-tmp/2e26b103-d5f4-4260-88b2-6b9f2c8370d8/gitlab/3553-359e55e154d9';
const COMMAND = [
  "sed -n '70,105p' design-system/preview/components/core/expansion.html",
  "sed -n '1,30p' design-system/preview/app-shell.css",
  "rg -n 'icon-(chevron|arrow)' design-system/icons.css | head -15",
  "rg -n 'expand|collapse' design-system/interactions.js | head -12",
  `rg -n 'card-layout|card-grid' ${RUN_GITLAB}/src/components/CardGrid.vue`,
].join('; ');
const STDERR = `rg: ${RUN_GITLAB}/src/components/CardGrid.vue: No such file or directory (os error 2)`;
const STDOUT = [
  '<div class="dao-expansion">',
  '  <button class="dao-expansion__header">',
  ':root { --app-shell-gap: 16px; }',
  '12:.icon-chevron-down { mask: url(chevron.svg); }',
  '40:  expand(panel) {',
].join('\n');

function rowOf(command: string, result: { content: string; isError: boolean }): ToolRowData {
  const events = [
    { kind: 'tool_use', id: 'c1', name: 'Bash', input: { command: `/bin/sh -c "${command}"` }, startedAt: 1000 },
    { kind: 'tool_result', toolUseId: 'c1', content: result.content, isError: result.isError, completedAt: 1600 },
  ] as unknown as PersistedAgentEvent[];
  const shell = buildTurnBlocks({ events, runStatus: 'succeeded' }).find((b): b is ExecutionShell => b.kind === 'shell');
  const row = shell?.items.find((i: ShellItem): i is ToolRowData => i.kind === 'tool');
  if (!row) throw new Error('fixture 坏了:没有工具行');
  return row;
}

const show = (row: ToolRowData) => render(
  <I18nProvider initial="zh-CN"><ToolRow row={row} deferBody={false} /></I18nProvider>,
);

describe('一串命令的执行记录行(#86 · 真机 run 2e26b103)', () => {
  const failing = () => rowOf(COMMAND, { content: `Exit code 2\n${STDOUT}\n${STDERR}`, isError: true });

  it('不再冒充「读取 expansion.html」:整条是一行执行', () => {
    const row = failing();
    expect(row.tool).toBe('exec');
    expect(row.file).toBeNull();
    expect(row.command).toContain(COMMAND);
  });

  it('失败点名是哪个文件不存在,而不是笼统的「失败」', () => {
    const row = failing();
    expect(row.failDetail?.missingFiles).toEqual(['CardGrid.vue']);
    const { container, getByTestId } = show(row);
    expect(getByTestId('command-failure-missing').textContent).toBe('失败：CardGrid.vue 不存在');
    expect(container.textContent ?? '').not.toContain('读取 expansion.html');
  });

  it('前几段成功的输出留着,排在那句 stderr 前面', () => {
    const row = failing();
    expect(row.failDetail?.tail).toEqual([...STDOUT.split('\n'), STDERR]);
    expect(row.failDetail?.omittedLines).toBe(0);
    const text = show(row).container.textContent ?? '';
    expect(text).toContain('<div class="dao-expansion">');
    expect(text.indexOf(':root { --app-shell-gap: 16px; }')).toBeLessThan(text.indexOf(STDERR));
  });

  it('单段读取照旧:sed -n 读一个文件仍是「读取 a.html」', () => {
    const row = rowOf("sed -n '1,30p' a.html", { content: '<p>a</p>', isError: false });
    expect(row.tool).toBe('read');
    expect(row.file).toEqual({ path: 'a.html', label: 'a.html' });
    expect(show(row).container.textContent ?? '').toContain('读取');
  });

  it('cat a; cat b 是一行执行,不是读取 a', () => {
    const row = rowOf('cat a; cat b', { content: 'A\nB', isError: false });
    expect(row.tool).toBe('exec');
    expect(row.file).toBeNull();
  });
});
