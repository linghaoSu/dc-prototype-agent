// @vitest-environment jsdom
/**
 * #29:用户开着 Design Harness,这一轮却走了普通流程 —— 那句说明的两种画法。
 * 落点由 `runtime/chat/build-turn-blocks.ts` 决定(纯函数测试在
 * `tests/runtime/chat/harness-fallback-note.test.ts`);这里只钉**怎么画**:
 *
 *  · 有执行记录:`ExecutionShell` 里一条不可展开的行(`NoteRow`),文案按家族取
 *    (带产品名),原始原因码只挂在 `title` 上,不会把壳切到带步骤的那一套排版;
 *  · 没有执行记录:消息头部一行状态(`HostNoteLine`,和「已暂停」同一形态),
 *    同一组 i18n 键,同样不是抽屉。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { I18nProvider } from '../../../src/i18n';
import { ExecutionShell } from '../../../src/components/chat/ExecutionShell';
import { HostNoteLine } from '../../../src/components/chat/HostNoteLine';
import type { ExecutionShell as Shell, ShellItem, ShellNote } from '../../../src/runtime/chat/contract';

afterEach(cleanup);

const note = (family: string, reason = 'od_next_rollout_agent_ineligible'): ShellNote =>
  ({ kind: 'note', note: 'od_next_fallback', family, reason }) as unknown as ShellNote;

describe('#29 harness fallback note — inside the execution record (NoteRow)', () => {
  function show(items: ShellItem[], locale: 'en' | 'zh-CN' = 'en'): HTMLElement {
    const shell = {
      kind: 'shell', id: 'shell-1', status: 'running', items, segments: [],
      thinking: false, stopped: false, elapsedMs: 1_000, quietMs: null,
    } as unknown as Shell;
    return render(
      <I18nProvider initial={locale}>
        <ExecutionShell shell={shell} deferCollapsedBodies={false} />
      </I18nProvider>,
    ).container;
  }

  it('renders one plain row with the product name, the family wording and the raw reason as title', () => {
    const root = show([note('agent')]);
    const row = root.querySelector('[data-note="od_next_fallback"]') as HTMLElement | null;
    expect(row, '说明行没画出来').not.toBeNull();
    expect(row!.getAttribute('data-note-family')).toBe('agent');
    expect(row!.getAttribute('title')).toBe('od_next_rollout_agent_ineligible');
    expect(row!.textContent).toContain('Design Harness');
    expect(row!.textContent).toContain('the selected agent cannot take it');
    expect(row!.querySelector('svg'), '行首要有 info 图标').not.toBeNull();
    /* 壳本身就是一只 `details`;这里只管说明行自己不是抽屉头,也没有自己的抽屉 */
    expect(row!.tagName).toBe('DIV');
    expect(row!.querySelector('details, summary'), '它不是一只抽屉,不能展开').toBeNull();
  });

  it('wording follows the family and the locale', () => {
    expect(show([note('preparation')]).textContent).toContain('preparing it failed');
    expect(show([note('rollout')], 'zh-CN').textContent).toContain('不在灰度范围内');
  });

  it('does not switch the shell into the todo layout by itself', () => {
    const root = show([note('other')]);
    expect(root.querySelector('[class*="hasTodo"]')).toBeNull();
  });
});

describe('#29 harness fallback note — no execution record (HostNoteLine)', () => {
  it('is one status line with the same wording, the raw reason as title, no drawer', () => {
    const root = render(
      <I18nProvider initial="en">
        <HostNoteLine note={note('capability', 'od_next_rollout_x2_active_unapproved')} />
      </I18nProvider>,
    ).container;
    const line = root.querySelector('[data-testid="chat-host-note-line"]') as HTMLElement | null;
    expect(line).not.toBeNull();
    expect(line!.getAttribute('data-note-family')).toBe('capability');
    expect(line!.getAttribute('title')).toBe('od_next_rollout_x2_active_unapproved');
    expect(line!.textContent).toContain('Design Harness');
    expect(line!.textContent).toContain('capability check has not passed');
    expect(line!.querySelector('svg')).not.toBeNull();
    expect(line!.querySelector('details, summary, button')).toBeNull();
  });
});
