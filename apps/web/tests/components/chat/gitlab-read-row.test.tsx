// @vitest-environment jsdom
/**
 * #27 G3 — 执行记录里的 GitLab 读取行(spec §2.7 / §8.2 G3 红测):
 *  · 成功:一行摘要「读取 GitLab 仓库 <仓库> · <ref>@<sha> · N 个文件」;
 *  · 失败:仓库名 + 原因(「按你的 GitLab 账户」没有权限);
 *  · **DOM 里没有文件内容** —— 给一个满是代码的 tool output,断言那段代码串不在页面上,
 *    也不在行数据的 `terminal` / `failReason` 里(别的消费者也拿不到)。
 * 从真事件流(`buildTurnBlocks`)验起,不手搓行数据。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PersistedAgentEvent } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ToolRow } from '../../../src/components/chat/primitives/ToolRow';
import { buildTurnBlocks } from '../../../src/runtime/chat/build-turn-blocks';
import type { ToolRow as ToolRowData, TurnBlock } from '../../../src/runtime/chat/contract';

afterEach(cleanup);

const CODE = 'export const SecretButton = () => <button className="brand-9f3">Pay</button>;';
const SHA = '1a2b3c4d'.padEnd(40, 'e');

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

function rowFor(name: string, input: Record<string, unknown>, result: { content: string; isError?: boolean } | null): ToolRowData {
  const events = [
    { kind: 'tool_use', id: 't1', name, input, startedAt: 1000 },
    ...(result ? [{ kind: 'tool_result', toolUseId: 't1', content: result.content, isError: result.isError ?? false, completedAt: 2400 }] : []),
  ] as unknown as PersistedAgentEvent[];
  const row = rowsOf(buildTurnBlocks({ events, runStatus: result ? 'succeeded' : 'running', nowMs: 3000 }))[0];
  if (!row) throw new Error('fixture: no tool row');
  return row;
}

function show(row: ToolRowData, locale: 'zh-CN' | 'en' = 'zh-CN') {
  return render(<I18nProvider initial={locale}><ToolRow row={row} running={row.pending} onShowFailure={() => {}} /></I18nProvider>);
}

describe('GitLab read rows', () => {
  it('od gitlab read (Bash): one summary line; the code it printed is nowhere in the DOM or the row', () => {
    const output = `==> src/App.tsx <==\n${CODE}\n==> src/theme.css <==\n:root{--brand:#0af}\n`;
    const row = rowFor('Bash', { command: '"$OD_NODE_BIN" "$OD_BIN" gitlab read ai-engineering/infery-ui src/App.tsx src/theme.css --ref main' }, { content: output });
    expect(row.terminal).toBeNull();
    expect(row.failReason).toBeNull();
    const { container } = show(row);
    const line = screen.getByTestId('gitlab-read-row');
    expect(line.textContent).toContain('读取 GitLab 仓库');
    expect(line.textContent).toContain('ai-engineering/infery-ui');
    expect(line.textContent).toContain('main');
    expect(line.textContent).toContain('2 个文件');
    expect(container.innerHTML).not.toContain('SecretButton');
    expect(container.innerHTML).not.toContain('--brand');
    expect(container.querySelector('details')).toBeNull();
  });

  it('MCP gitlab_read_files JSON: canonical repo, ref@sha and file count from metadata; content never shown', () => {
    const content = JSON.stringify({ repository: { repositoryId: 4217, pathWithNamespace: 'ai-engineering/infery-ui' }, ref: 'main', sha: SHA, files: [{ path: 'src/App.tsx', status: 'ok', encoding: 'utf8', content: CODE }] });
    const row = rowFor('mcp__open-design__gitlab_read_files', { repo: '…-engineering/infery-ui', paths: ['src/App.tsx'] }, { content });
    const { container } = show(row);
    const text = screen.getByTestId('gitlab-read-row').textContent ?? '';
    expect(text).toContain('ai-engineering/infery-ui');
    expect(text).toContain('main@1a2b3c4');
    expect(text).toContain('1 个文件');
    expect(container.innerHTML).not.toContain('SecretButton');
  });

  it('a failed read names the repository and the reason (your GitLab account); the error body is not rendered', () => {
    const row = rowFor('Bash', { command: 'od gitlab tree …-engineering/infery-ui' }, { content: `designloom gitlab: the repository does not exist or your GitLab account cannot read it (GITLAB_REPO_UNAVAILABLE)\n${CODE}`, isError: true });
    expect(row.failed).toBe(true);
    expect(row.failReason).toBeNull();
    const { container } = show(row);
    const line = screen.getByTestId('gitlab-read-row');
    expect(line.getAttribute('data-failure')).toBe('unavailable');
    expect(line.textContent).toContain('…-engineering/infery-ui');
    expect(line.textContent).toContain('按你的 GitLab 账户');
    expect(container.innerHTML).not.toContain('SecretButton');
    expect(container.querySelector('details')).toBeNull();
    // The "failed" affordance must not open a body with the raw output either.
    const why = container.querySelector('button');
    if (why) fireEvent.click(why);
    expect(container.innerHTML).not.toContain('SecretButton');
  });

  it('other actions and the in-flight state read as plain summaries (en)', () => {
    const pending = rowFor('Bash', { command: 'od gitlab clone-ro ai-engineering/infery-ui --ref v1.0.0' }, null);
    expect(pending.pending).toBe(true);
    show(pending, 'en');
    expect(screen.getByTestId('gitlab-read-row').textContent).toMatch(/clone.*ai-engineering\/infery-ui/iu);
    cleanup();
    show(rowFor('gitlab_get_merge_request', { repo: 'ai-engineering/infery-ui', iid: 42 }, { content: '{}' }), 'en');
    expect(screen.getByTestId('gitlab-read-row').textContent).toContain('!42');
    cleanup();
    show(rowFor('Bash', { command: 'od gitlab repos --search infery' }, { content: 'a/b  private\n' }), 'en');
    expect(screen.getByTestId('gitlab-read-row').textContent).toContain('infery');
  });

  it('this is "not rendered", not redaction: the run event keeps the raw output (review S4)', () => {
    const events = [
      { kind: 'tool_use', id: 't1', name: 'Bash', input: { command: 'od gitlab read a/b src/App.tsx' }, startedAt: 1000 },
      { kind: 'tool_result', toolUseId: 't1', content: CODE, isError: false, completedAt: 2000 },
    ] as unknown as PersistedAgentEvent[];
    const row = rowsOf(buildTurnBlocks({ events, runStatus: 'succeeded', nowMs: 3000 }))[0]!;
    expect(row.terminal).toBeNull();
    // The event API / export still carry it; only the record does not draw it.
    expect(JSON.stringify(events)).toContain('SecretButton');
  });

  it('other commands keep their normal row', () => {
    const row = rowFor('Bash', { command: 'cat src/App.tsx' }, { content: CODE });
    show(row);
    expect(screen.queryByTestId('gitlab-read-row')).toBeNull();
  });
});
