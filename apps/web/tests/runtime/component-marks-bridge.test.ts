// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { buildSrcdoc } from '../../src/runtime/srcdoc';
import {
  COMPONENT_BADGE_CLICK_MESSAGE,
  COMPONENT_HIGHLIGHT_MESSAGE,
  COMPONENT_MARKS_MESSAGE,
  COMPONENT_MARKS_SCRIPT_ATTR,
} from '../../src/runtime/component-marks-bridge';

// The H2 component-annotation bridge rides along in every preview srcdoc,
// dormant until the host enables it. These tests run the generated script
// inside a JSDOM window that stands in for the preview iframe.

const BODY = `
  <main data-od-id="page">
    <button class="btn" data-od-id="create" data-od-component="core/button">创建</button>
    <button class="btn" data-od-id="refresh" data-od-component="core/button">刷新</button>
    <span class="tag" data-od-id="state" data-od-component="core/tag">Running</span>
    <span data-od-id="plain">no component</span>
    <i data-od-component="garbage">bad ref</i>
  </main>`;

function setup(options: { selection?: boolean } = {}) {
  const srcdoc = buildSrcdoc(`<!doctype html><html><body>${BODY}</body></html>`, { selectionBridge: true, editBridge: true });
  const match = srcdoc.match(new RegExp(`<script ${COMPONENT_MARKS_SCRIPT_ATTR}>([\\s\\S]*?)</script>`));
  if (!match?.[1]) throw new Error('component marks bridge not injected');
  const selection = srcdoc.match(/<script data-od-selection-bridge>([\s\S]*?)<\/script>/)?.[1];
  if (!selection) throw new Error('selection bridge not injected');
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${BODY}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window;
  const parentPostMessage = vi.fn();
  Object.defineProperty(win, 'parent', { configurable: true, value: { postMessage: parentPostMessage } });
  for (const el of Array.from(win.document.querySelectorAll('[data-od-component]'))) {
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ x: 10, y: 40, width: 72, height: 30, top: 40, left: 10, right: 82, bottom: 70, toJSON: () => ({}) }),
    });
  }
  if (options.selection) new win.Function(selection).call(win);
  new win.Function(match[1]).call(win);
  const post = (data: unknown) => {
    win.dispatchEvent(new win.MessageEvent('message', { data }));
  };
  const flush = () => new Promise<void>((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve())));
  return { win, parentPostMessage, post, flush };
}

describe('component marks bridge', () => {
  it('is dormant until enabled, then paints one badge per valid instance with host labels', async () => {
    const { win, post, flush } = setup();
    await flush();
    expect(win.document.querySelector('[data-od-component-badges]')).toBeNull();
    expect(win.document.documentElement.hasAttribute('data-od-component-marks')).toBe(false);

    post({ type: COMPONENT_MARKS_MESSAGE, enabled: true, labels: { 'core/button': 'dao-style · 按钮', 'core/tag': 'dao-style · 标签' } });
    await flush();
    expect(win.document.documentElement.hasAttribute('data-od-component-marks')).toBe(true);
    const badges = Array.from(win.document.querySelectorAll('[data-od-component-badges] button'));
    expect(badges.map((badge) => badge.textContent)).toEqual(['dao-style · 按钮', 'dao-style · 按钮', 'dao-style · 标签']);
    expect(badges.map((badge) => badge.getAttribute('data-od-component-badge'))).toEqual(['core/button', 'core/button', 'core/tag']);
    // Positioned above the instance (y 40 - 20) at its left edge.
    expect((badges[0] as HTMLElement).style.top).toBe('20px');
    expect((badges[0] as HTMLElement).style.left).toBe('10px');

    post({ type: COMPONENT_MARKS_MESSAGE, enabled: false, labels: {} });
    await flush();
    expect(win.document.querySelector('[data-od-component-badges]')).toBeNull();
    expect(win.document.documentElement.hasAttribute('data-od-component-marks')).toBe(false);
  });

  it('reports a badge click with the instance ref, id and rect', async () => {
    const { win, post, flush, parentPostMessage } = setup();
    post({ type: COMPONENT_MARKS_MESSAGE, enabled: true, labels: {} });
    await flush();
    const badge = win.document.querySelector('[data-od-component-badges] button[data-od-component-badge="core/tag"]') as HTMLElement;
    expect(badge.textContent).toBe('core/tag');
    badge.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    const clicks = parentPostMessage.mock.calls.map((call) => call[0]).filter((m) => (m as { type?: string })?.type === COMPONENT_BADGE_CLICK_MESSAGE);
    expect(clicks).toEqual([
      expect.objectContaining({ ref: 'core/tag', odId: 'state', selector: '[data-od-id="state"]', rect: { x: 10, y: 40, width: 72, height: 30 } }),
    ]);
  });

  it('highlights every instance of one component, with or without the badge layer', async () => {
    const { win, post, flush } = setup();
    post({ type: COMPONENT_HIGHLIGHT_MESSAGE, ref: 'core/button' });
    await flush();
    const highlighted = () => Array.from(win.document.querySelectorAll('[data-od-component-highlight]')).map((el) => el.getAttribute('data-od-id'));
    expect(highlighted()).toEqual(['create', 'refresh']);
    expect(win.document.documentElement.hasAttribute('data-od-component-marks')).toBe(false);

    post({ type: COMPONENT_MARKS_MESSAGE, enabled: true, labels: {} });
    post({ type: COMPONENT_HIGHLIGHT_MESSAGE, ref: 'core/tag' });
    await flush();
    expect(highlighted()).toEqual(['state']);
    post({ type: COMPONENT_HIGHLIGHT_MESSAGE, ref: null });
    await flush();
    expect(highlighted()).toEqual([]);
  });

  it('does not let a badge click pick an element in comment mode', async () => {
    const { win, post, flush, parentPostMessage } = setup({ selection: true });
    post({ type: 'od:comment-mode', enabled: true, mode: 'inspect' });
    post({ type: COMPONENT_MARKS_MESSAGE, enabled: true, labels: {} });
    await flush();
    const badge = win.document.querySelector('[data-od-component-badges] button') as HTMLElement;
    badge.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, clientX: 12, clientY: 22 }));
    const types = parentPostMessage.mock.calls.map((call) => (call[0] as { type?: string })?.type);
    expect(types).toContain(COMPONENT_BADGE_CLICK_MESSAGE);
    expect(types).not.toContain('od:comment-target');
  });

  it('does not re-layout forever while a component is highlighted', async () => {
    const { win, post, flush } = setup();
    post({ type: COMPONENT_MARKS_MESSAGE, enabled: true, labels: {} });
    post({ type: COMPONENT_HIGHLIGHT_MESSAGE, ref: 'core/button' });
    await flush();
    let frames = 0;
    const original = win.requestAnimationFrame.bind(win);
    win.requestAnimationFrame = ((cb: FrameRequestCallback) => { frames += 1; return original(cb); }) as typeof win.requestAnimationFrame;
    // Give the mutation observer every chance to echo our own attribute writes.
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => win.setTimeout(resolve, 20));
    expect(frames).toBe(0);
  });

  it('keeps its nodes out of the edit bridge DOM-path identity', () => {
    const srcdoc = buildSrcdoc('<!doctype html><html><body><p>x</p></body></html>', { editBridge: true });
    expect(srcdoc).toContain('data-od-component-badges');
    expect(srcdoc).toContain(COMPONENT_MARKS_SCRIPT_ATTR);
  });
});
