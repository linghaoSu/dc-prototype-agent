import { describe, expect, it } from 'vitest';
import { applyOpenTabsCloseAction, isOpenTabsCloseAction } from '../src/runtime/open-tabs.js';

const tabs = ['a.html', 'b.html', 'c.html', 'd.html'];

describe('applyOpenTabsCloseAction', () => {
  it('关闭其他 keeps only the target and focuses it when the active tab closes', () => {
    expect(applyOpenTabsCloseAction(tabs, 'c.html', 'others', 'a.html')).toEqual({
      kept: ['c.html'], closed: ['a.html', 'b.html', 'd.html'], active: 'c.html',
    });
  });

  it('关闭右侧 closes only what follows the target and keeps a surviving active tab', () => {
    expect(applyOpenTabsCloseAction(tabs, 'b.html', 'right', 'a.html')).toEqual({
      kept: ['a.html', 'b.html'], closed: ['c.html', 'd.html'], active: 'a.html',
    });
    expect(applyOpenTabsCloseAction(tabs, 'd.html', 'right', 'b.html').closed).toEqual([]);
  });

  it('关闭全部 closes everything', () => {
    expect(applyOpenTabsCloseAction(tabs, null, 'all', 'b.html')).toEqual({ kept: [], closed: tabs, active: null });
  });

  it('is a no-op for others/right when the target is not open', () => {
    expect(applyOpenTabsCloseAction(tabs, 'zzz.html', 'others', 'b.html')).toEqual({ kept: tabs, closed: [], active: 'b.html' });
    expect(applyOpenTabsCloseAction(tabs, null, 'right', null)).toEqual({ kept: tabs, closed: [], active: 'd.html' });
  });

  it('recognises only the three actions', () => {
    expect(['others', 'right', 'all'].every(isOpenTabsCloseAction)).toBe(true);
    expect(isOpenTabsCloseAction('left')).toBe(false);
  });
});
