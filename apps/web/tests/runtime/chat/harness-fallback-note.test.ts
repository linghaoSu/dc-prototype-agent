/**
 * #29:宿主在轮次开头说的那句「这一轮为什么走了普通流程」怎么落地,是 `buildTurnBlocks`
 * 的纯函数决定(不启 jsdom,`chat/AGENTS.md` §5):
 *
 *  ① 有执行记录(壳里有工具行等内容)→ 它是壳里的第一行 `note`,在任何工具行之前;
 *  ② 没有执行记录(8 家 agent 不吐工具事件)→ 它是壳外的 `hostNote` 块,**不**撑起一张
 *     只有它自己的记录(§3「无工具事件 → 不出执行记录」的新例外形态:宿主说明走状态行);
 *  ③ 还在跑的空壳不算有记录 —— 说明先以状态行出现,等第一件事到了再接进记录;
 *  ④ 同一原因重复到达(daemon 重试 / 重启再发)只认一次;
 *  ⑤ 非回退的原因码(用户自己关掉、请求类型不走)和其它 diagnostic 一律不上屏。
 */
import { describe, expect, it } from 'vitest';
import type { PersistedAgentEvent } from '@open-design/contracts';
import { buildTurnBlocks } from '../../../src/runtime/chat/build-turn-blocks';
import type { ExecutionShell, HostNoteBlock, ShellItem } from '../../../src/runtime/chat/contract';

const diagnostic = (name: string, reason: string): PersistedAgentEvent =>
  ({ kind: 'diagnostic', name, reason, timestamp: 1 }) as unknown as PersistedAgentEvent;
const fallback = (reason = 'od_next_rollout_agent_ineligible') => diagnostic('od_next_fallback', reason);
const toolUse = (): PersistedAgentEvent =>
  ({ kind: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.html' }, timestamp: 2 }) as unknown as PersistedAgentEvent;
const text = (value: string): PersistedAgentEvent =>
  ({ kind: 'text', text: value, timestamp: 3 }) as unknown as PersistedAgentEvent;

const shells = (blocks: ReturnType<typeof buildTurnBlocks>) => blocks.filter((b): b is ExecutionShell => b.kind === 'shell');
const hostNotes = (blocks: ReturnType<typeof buildTurnBlocks>) => blocks.filter((b): b is HostNoteBlock => b.kind === 'hostNote');

describe('#29 harness fallback note placement (pure)', () => {
  it('with tool events: the first shell item, before any tool row', () => {
    const blocks = buildTurnBlocks({ events: [fallback(), toolUse()], runStatus: 'running' });
    const shell = shells(blocks)[0]!;
    expect(shell.items.map((i) => i.kind)[0]).toBe('note');
    expect(shell.items.map((i) => i.kind)).toContain('tool');
    const note = shell.items[0] as Extract<ShellItem, { kind: 'note' }>;
    expect(note).toMatchObject({ note: 'od_next_fallback', family: 'agent', reason: 'od_next_rollout_agent_ineligible' });
    expect(hostNotes(blocks)).toHaveLength(0);
  });

  it('with no tool events at all: a hostNote block, and no shell is created for it', () => {
    const blocks = buildTurnBlocks({ events: [fallback(), text('Here is the page.')], runStatus: 'succeeded' });
    expect(shells(blocks)).toHaveLength(0);
    expect(hostNotes(blocks)).toHaveLength(1);
    expect(blocks[0]!.kind).toBe('hostNote');
    expect(hostNotes(blocks)[0]!.note).toMatchObject({ family: 'agent', reason: 'od_next_rollout_agent_ineligible' });
  });

  it('a running shell with nothing in it yet is not a record: the note is a status line until the first item lands', () => {
    const live = buildTurnBlocks({ events: [fallback()], runStatus: 'running', nowMs: 10 });
    expect(hostNotes(live)).toHaveLength(1);
    for (const shell of shells(live)) expect(shell.items.some((i) => i.kind === 'note')).toBe(false);
    const withTool = buildTurnBlocks({ events: [fallback(), toolUse()], runStatus: 'running', nowMs: 10 });
    expect(hostNotes(withTool)).toHaveLength(0);
    expect(shells(withTool)[0]!.items[0]!.kind).toBe('note');
  });

  it('says it once per reason even when the daemon emitted it twice', () => {
    const blocks = buildTurnBlocks({ events: [fallback(), fallback(), toolUse()], runStatus: 'running' });
    expect(shells(blocks)[0]!.items.filter((i) => i.kind === 'note')).toHaveLength(1);
  });

  it.each([
    ['od_next_rollout_x1_capability_fixture_unverified', 'capability'],
    ['od_next_rollout_capability_something_new', 'capability'],
    ['od_next_rollout_assignment_excluded', 'rollout'],
    ['od_next_rollout_prestart_preparation_failed', 'preparation'],
    ['od_next_rollout_never_seen_before', 'other'],
  ])('%s → family %s', (reason, family) => {
    const note = shells(buildTurnBlocks({ events: [fallback(reason), toolUse()], runStatus: 'running' }))[0]!.items[0] as Extract<ShellItem, { kind: 'note' }>;
    expect(note.kind).toBe('note');
    expect(note.family).toBe(family);
  });

  it('ignores non-fallback reasons and every other diagnostic', () => {
    const blocks = buildTurnBlocks({
      events: [
        fallback('od_next_rollout_off'),
        fallback('od_next_rollout_not_applicable'),
        diagnostic('prompt_compose_degraded', 'whatever'),
        toolUse(),
      ],
      runStatus: 'running',
    });
    expect(hostNotes(blocks)).toHaveLength(0);
    expect(shells(blocks)[0]!.items.some((i) => i.kind === 'note')).toBe(false);
  });
});
