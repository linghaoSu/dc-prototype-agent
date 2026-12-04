import { describe, expect, it } from 'vitest';
import type { PageComponentInstance, PageComponentsResponse } from '@open-design/contracts';
import {
  commentComponentLabel,
  commentComponentRefFor,
  componentBadgeLabel,
  componentBadgeLabels,
  componentMarksStorageKey,
  componentRefFromAttribute,
  findPageComponent,
  groupPageComponentsByLib,
  isBadgeClickMessage,
  placeComponentCard,
  readComponentMarksPreference,
  writeComponentMarksPreference,
} from '../../src/runtime/design-components';

function instance(patch: Partial<PageComponentInstance> & Pick<PageComponentInstance, 'ref' | 'lib' | 'name'>): PageComponentInstance {
  return {
    displayName: patch.name,
    libDisplayName: patch.lib,
    count: 1,
    elements: [],
    known: true,
    ...patch,
  };
}

const page: PageComponentsResponse = {
  file: 'index.html',
  designSystemId: 'user:dce6',
  libs: [
    { id: 'core', displayName: 'dao-style', docsUrl: 'http://192.0.2.100:30000' },
    { id: 'extend', displayName: 'dao-style-extend' },
  ],
  components: [
    instance({ ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', count: 3 }),
    instance({ ref: 'extend/stepper', lib: 'extend', name: 'stepper', displayName: '步骤条', libDisplayName: 'dao-style-extend' }),
    instance({ ref: 'core/tag', lib: 'core', name: 'tag', displayName: '标签', libDisplayName: 'dao-style', count: 2 }),
    instance({ ref: 'biz/cluster-card', lib: 'biz', name: 'cluster-card', libDisplayName: 'biz', known: false }),
  ],
  total: 7,
};

describe('design-components runtime helpers', () => {
  it('labels badges as "library · component" and collapses a lib that equals the name', () => {
    expect(componentBadgeLabel({ displayName: '按钮', libDisplayName: 'dao-style' })).toBe('dao-style · 按钮');
    expect(componentBadgeLabel({ displayName: 'buttons', libDisplayName: 'buttons' })).toBe('buttons');
    expect(componentBadgeLabels(page.components)).toEqual({
      'core/button': 'dao-style · 按钮',
      'extend/stepper': 'dao-style-extend · 步骤条',
      'core/tag': 'dao-style · 标签',
      'biz/cluster-card': 'biz · cluster-card',
    });
  });

  it('groups by lib in catalogue order and sums counts', () => {
    const groups = groupPageComponentsByLib(page);
    expect(groups.map((group) => [group.lib.id, group.total, group.components.map((component) => component.ref)])).toEqual([
      ['core', 5, ['core/button', 'core/tag']],
      ['extend', 1, ['extend/stepper']],
      ['biz', 1, ['biz/cluster-card']],
    ]);
    expect(groups[2]!.lib).toEqual({ id: 'biz', displayName: 'biz' });
  });

  it('resolves comment component refs with designer names when the page is loaded', () => {
    expect(commentComponentRefFor('core/button', page)).toEqual({ lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style' });
    expect(commentComponentRefFor('core/unknown', page)).toEqual({ lib: 'core', name: 'unknown' });
    expect(commentComponentRefFor('core/button', null)).toEqual({ lib: 'core', name: 'button' });
    expect(commentComponentRefFor('not a ref', page)).toBeUndefined();
    expect(commentComponentRefFor(undefined, page)).toBeUndefined();
    expect(commentComponentLabel({ lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style' })).toBe('dao-style · 按钮');
    expect(commentComponentLabel({ lib: 'core', name: 'button' })).toBe('core · button');
    expect(findPageComponent(page, 'core/tag')?.count).toBe(2);
    expect(componentRefFromAttribute(' core/button ')).toBe('core/button');
    expect(componentRefFromAttribute('button')).toBeNull();
  });

  it('persists the layer preference per project', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    };
    expect(readComponentMarksPreference('p1', storage)).toBe(false);
    writeComponentMarksPreference('p1', true, storage);
    expect(store.get(componentMarksStorageKey('p1'))).toBe('1');
    expect(readComponentMarksPreference('p1', storage)).toBe(true);
    expect(readComponentMarksPreference('p2', storage)).toBe(false);
    writeComponentMarksPreference('p1', false, storage);
    expect(readComponentMarksPreference('p1', storage)).toBe(false);
    expect(readComponentMarksPreference('p1', null)).toBe(false);
  });

  it('validates badge click messages', () => {
    expect(isBadgeClickMessage({ type: 'od:component-badge-click', ref: 'core/button', rect: { x: 1, y: 2, width: 3, height: 4 } })).toBe(true);
    expect(isBadgeClickMessage({ type: 'od:component-badge-click', ref: 'button', rect: { x: 1, y: 2, width: 3, height: 4 } })).toBe(false);
    expect(isBadgeClickMessage({ type: 'od:component-badge-click', ref: 'core/button', rect: { x: 'a' } })).toBe(false);
    expect(isBadgeClickMessage({ type: 'od:comment-target' })).toBe(false);
    expect(isBadgeClickMessage(null)).toBe(false);
  });

  it('places the card below the instance when there is room, else above, clamped to the frame', () => {
    const iframeBox = { left: 100, top: 50, width: 800, height: 600 };
    const card = { width: 300, height: 320 };
    expect(placeComponentCard({ iframeBox, rect: { x: 20, y: 30, width: 72, height: 30 }, card })).toEqual({ left: 120, top: 118 });
    // Near the bottom: above the instance.
    expect(placeComponentCard({ iframeBox, rect: { x: 20, y: 540, width: 72, height: 30 }, card })).toEqual({ left: 120, top: 262 });
    // Far right: clamped so the card stays inside the frame.
    expect(placeComponentCard({ iframeBox, rect: { x: 760, y: 30, width: 72, height: 30 }, card }).left).toBe(100 + 800 - 300 - 8);
  });
});
