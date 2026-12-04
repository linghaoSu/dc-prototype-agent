// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { applyManualEditPatch, readManualEditLayerState } from '../../src/edit-mode/source-patches';
import { buildManualEditBridge } from '../../src/edit-mode/bridge';

const original = '<!doctype html><html><body><main style="display:flex !important;color:red"><p>Nested copy</p></main><aside>Sibling</aside></body></html>';
const parse = (source: string) => new DOMParser().parseFromString(source, 'text/html');
function state(source: string, id: string, flag: 'hidden' | 'locked', value: boolean) {
  const result = applyManualEditPatch(source, { id, kind: 'set-layer-state', state: flag, value });
  expect(result.ok).toBe(true);
  return result.source;
}

describe('persisted source layer controls', () => {
  it('hides author display !important and restores it without changing other styles or source paths', () => {
    const hidden = state(original, 'path-0', 'hidden', true);
    const element = parse(hidden).querySelector('main')!;
    expect(element.getAttribute('data-od-layer-hidden')).toBe('true');
    expect(element.style.getPropertyValue('display')).toBe('none');
    expect(element.style.getPropertyPriority('display')).toBe('important');
    expect(element.style.color).toBe('red');
    const shown = state(state(hidden, 'path-0', 'hidden', true), 'path-0', 'hidden', false);
    const restored = parse(shown).querySelector('main')!;
    expect(restored.style.getPropertyValue('display')).toBe('flex');
    expect(restored.style.getPropertyPriority('display')).toBe('important');
    expect(restored.style.color).toBe('red');
    expect(restored.hasAttribute('data-od-layer-display')).toBe(false);
    expect(restored.hasAttribute('data-od-layer-hidden')).toBe(false);
    expect(parse(shown).body.children).toHaveLength(2);
    expect(readManualEditLayerState(shown, 'path-1')).toMatchObject({ layerHidden: false });
    expect(hidden).not.toMatch(/data-od-(?:source-path|source-text|runtime-id|edit-selected)/);
  });

  it('preserves authored hidden and an absent style attribute after showing a layer', () => {
    const authored = original.replace('<aside>', '<aside hidden>');
    const restored = state(state(authored, 'path-1', 'hidden', true), 'path-1', 'hidden', false);
    const aside = parse(restored).querySelector('aside')!;
    expect(aside.hasAttribute('hidden')).toBe(true);
    expect(aside.hasAttribute('style')).toBe(false);
    expect(readManualEditLayerState(restored, 'path-1')).toMatchObject({ isLayerHidden: false });
  });

  it('inherits editing restrictions and permits Layers to remove its own flag while an ancestor stays locked', () => {
    const locked = state(original, 'path-0', 'locked', true);
    expect(readManualEditLayerState(locked, 'path-0-0')).toMatchObject({ layerLocked: false, isLocked: true });
    const child = state(state(locked, 'path-0-0', 'locked', true), 'path-0-0', 'locked', false);
    expect(readManualEditLayerState(child, 'path-0-0')).toMatchObject({ layerLocked: false, isLocked: true });
    const blocked = applyManualEditPatch(child, { id: 'path-0-0', kind: 'set-text', value: 'Unexpected' });
    expect(blocked).toMatchObject({ ok: false, source: child });
    const unlocked = state(child, 'path-0', 'locked', false);
    expect(applyManualEditPatch(unlocked, { id: 'path-0-0', kind: 'set-text', value: 'Editable' })).toMatchObject({ ok: true });
  });

  it('refuses stale inspector edits within a hidden subtree until the layer is restored', () => {
    const hidden = state(original, 'path-0', 'hidden', true);
    for (const patch of [
      { id: 'path-0-0', kind: 'set-style', styles: { width: '42px' } },
      { id: 'path-0-0', kind: 'remove-element' },
      { id: 'path-0-0', kind: 'set-outer-html', html: '<p>Replacement</p>' },
    ] as const) expect(applyManualEditPatch(hidden, patch)).toMatchObject({ ok: false, source: hidden });
    const shown = state(hidden, 'path-0', 'hidden', false);
    expect(applyManualEditPatch(shown, { id: 'path-0-0', kind: 'set-style', styles: { width: '42px' } })).toMatchObject({ ok: true });
  });

  it('keeps malformed display snapshots and the page root unchanged on a rejected operation', () => {
    const hidden = state(original, 'path-0', 'hidden', true);
    const damaged = hidden.replace('data-od-layer-display=', 'data-missing-display=');
    expect(applyManualEditPatch(damaged, { id: 'path-0', kind: 'set-layer-state', state: 'hidden', value: false })).toMatchObject({ ok: false, source: damaged });
    expect(applyManualEditPatch(original, { id: '__body__', kind: 'set-layer-state', state: 'hidden', value: true })).toMatchObject({ ok: false, source: original });
  });
});

type Post = { type: string; targets?: Array<{ id: string; layerLocked?: boolean; isLocked?: boolean; layerHidden?: boolean; isLayerHidden?: boolean; isHidden?: boolean }> };
let current: JSDOM | undefined;
afterEach(() => { current?.window.close(); current = undefined; });
function bridgeFixture(flag: 'locked' | 'hidden' = 'locked') {
  const dom = new JSDOM(`<main data-od-source-path="path-0" data-od-layer-${flag}="true"${flag === 'hidden' ? ' style="display:none!important"' : ''}><p data-od-source-path="path-0-0">Copy</p><button data-od-source-path="path-0-1">Action</button></main>${buildManualEditBridge(false, 'page.html', { requireSourcePath: true })}`, { runScripts: 'dangerously', url: 'http://localhost' });
  current = dom;
  const { window } = dom;
  window.Element.prototype.getBoundingClientRect = function () { return { x: 10, y: 20, width: 100, height: 80, top: 20, left: 10, bottom: 100, right: 110, toJSON: () => ({}) }; };
  const main = window.document.querySelector('main')!, copy = window.document.querySelector('p')!, action = window.document.querySelector('button')!;
  const posts: Post[] = [];
  window.parent.postMessage = message => posts.push(message);
  const message = (data: unknown) => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const click = (element: Element) => element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const pointer = (type: string, x: number, y: number) => {
    const event = new window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true });
    Object.defineProperties(event, { pointerId: { value: 7 }, isPrimary: { value: true } }); copy.dispatchEvent(event);
  };
  const enable = async () => { message({ type: 'od-edit-mode', enabled: true }); await new Promise<void>(resolve => window.setTimeout(resolve, 0)); };
  return { dom, main, copy, action, posts, message, click, pointer, enable };
}

describe('layer editing boundaries in the production bridge', () => {
  it.each(['locked', 'hidden'] as const)('publishes recoverable %s layers while refusing inherited selection, text, style and gestures', async flag => {
    const { copy, posts, message, click, pointer, enable } = bridgeFixture(flag);
    await enable();
    const targets = posts.find(post => post.type === 'od-edit-targets')!.targets!;
    expect(targets.find(target => target.id === 'path-0')).toMatchObject(flag === 'locked' ? { layerLocked: true } : { layerHidden: true });
    expect(targets.find(target => target.id === 'path-0-0')).toMatchObject(flag === 'locked' ? { layerLocked: false, isLocked: true } : { layerHidden: false, isLayerHidden: true, isHidden: true });
    posts.length = 0;
    click(copy); message({ type: 'od-edit-selected-target', id: 'path-0-0' });
    message({ type: 'od-edit-preview-text', id: 'path-0-0', value: 'Unexpected' });
    message({ type: 'od-edit-preview-style', id: 'path-0-0', styles: { width: '42px' } });
    pointer('pointerdown', 10, 20); pointer('pointermove', 40, 50); pointer('pointerup', 40, 50);
    expect(posts.some(post => post.type === 'od-edit-select' || post.type.endsWith('-commit'))).toBe(false);
    expect(copy.hasAttribute('contenteditable')).toBe(false);
    expect(copy.hasAttribute('data-od-edit-selected')).toBe(false);
    expect(copy.textContent).toBe('Copy'); expect(copy.style.width).toBe('');
  });

  it('keeps locked prototype buttons interactive outside edit mode and restores editing after unlock', async () => {
    const { main, copy, action, click, enable } = bridgeFixture();
    let clicks = 0; action.addEventListener('click', () => clicks++);
    click(action); expect(clicks).toBe(1);
    main.removeAttribute('data-od-layer-locked'); await enable(); click(copy);
    expect(copy.getAttribute('contenteditable')).toBe('plaintext-only');
  });

  it('cancels an inline session or drag when its ancestor becomes locked before commit', async () => {
    const { main, copy, posts, message, click, pointer, enable } = bridgeFixture();
    main.removeAttribute('data-od-layer-locked'); await enable(); click(copy);
    copy.textContent = 'Unsaved inline'; main.setAttribute('data-od-layer-locked', 'true'); posts.length = 0;
    message({ type: 'od-edit-text-finish', commit: true });
    expect(copy.textContent).toBe('Copy'); expect(posts.some(post => post.type.endsWith('-commit'))).toBe(false);
    main.removeAttribute('data-od-layer-locked');
    pointer('pointerdown', 10, 20); pointer('pointermove', 40, 50);
    expect(copy.style.transform).not.toBe('');
    main.setAttribute('data-od-layer-locked', 'true'); pointer('pointerup', 40, 50);
    expect(copy.style.transform).toBe(''); expect(posts.some(post => post.type.endsWith('-commit'))).toBe(false);
  });
});
