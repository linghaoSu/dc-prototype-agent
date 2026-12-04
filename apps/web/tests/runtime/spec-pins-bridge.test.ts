// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { buildSrcdoc } from '../../src/runtime/srcdoc';
import { COMPONENT_MARKS_MESSAGE, COMPONENT_MARKS_SCRIPT_ATTR } from '../../src/runtime/component-marks-bridge';
import {
  ELEMENT_HIGHLIGHT_ATTR,
  ELEMENT_HIGHLIGHT_MESSAGE,
  ELEMENT_HIGHLIGHT_RESULT_MESSAGE,
  SPEC_LOCATE_MESSAGE,
  SPEC_LOCATE_RESULT_MESSAGE,
  SPEC_LOCATED_ATTR,
  SPEC_PIN_CLICK_MESSAGE,
  SPEC_PINS_CONTAINER_ATTR,
  SPEC_PINS_MESSAGE,
  SPEC_PINS_SCRIPT_ATTR,
} from '../../src/runtime/spec-pins-bridge';

// The H4 pin bridge rides along in every preview srcdoc, dormant until the host
// posts to it. These tests run the generated script inside a JSDOM window that
// stands in for the preview iframe.

const PAGE = `
  <main data-od-id="page">
    <select data-od-id="status-filter" data-od-component="core/select"><option>待审批</option></select>
    <textarea data-od-id="approve-note-input"></textarea>
    <button data-od-id="agree-btn" hidden>同意</button>
  </main>`;

const DOC = `
  <article data-od-spec-screen="screen.order-list">
    <section data-od-spec-section="screen.order-list.fields">fields</section>
    <section data-od-spec-section="screen.order-list.rules">rules</section>
  </article>`;

function setup(body: string, options: { componentMarks?: boolean } = {}) {
  const srcdoc = buildSrcdoc(`<!doctype html><html><body>${body}</body></html>`, {});
  const match = srcdoc.match(new RegExp(`<script ${SPEC_PINS_SCRIPT_ATTR}>([\\s\\S]*?)</script>`));
  if (!match?.[1]) throw new Error('spec pins bridge not injected');
  const marks = srcdoc.match(new RegExp(`<script ${COMPONENT_MARKS_SCRIPT_ATTR}>([\\s\\S]*?)</script>`));
  if (!marks?.[1]) throw new Error('component marks bridge not injected');
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window;
  const parentPostMessage = vi.fn();
  Object.defineProperty(win, 'parent', { configurable: true, value: { postMessage: parentPostMessage } });
  for (const el of Array.from(win.document.querySelectorAll('[data-od-id]'))) {
    const hidden = el.hasAttribute('hidden');
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => (hidden
        ? { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }
        : { x: 10, y: 40, width: 120, height: 30, top: 40, left: 10, right: 130, bottom: 70, toJSON: () => ({}) }),
    });
    (el as HTMLElement).scrollIntoView = vi.fn();
  }
  for (const el of Array.from(win.document.querySelectorAll('[data-od-spec-section],[data-od-spec-screen]'))) (el as HTMLElement).scrollIntoView = vi.fn();
  if (options.componentMarks) new win.Function(marks[1]).call(win);
  new win.Function(match[1]).call(win);
  const post = (data: unknown) => { win.dispatchEvent(new win.MessageEvent('message', { data })); };
  const flush = () => new Promise<void>((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve())));
  return { win, parentPostMessage, post, flush, srcdoc };
}

describe('spec pins bridge', () => {
  it('is injected into every preview srcdoc once, with its style, dormant', async () => {
    const { win, srcdoc, flush } = setup(PAGE);
    expect(srcdoc.match(new RegExp(`<script ${SPEC_PINS_SCRIPT_ATTR}>`, 'g'))).toHaveLength(1);
    expect(srcdoc).toContain('data-od-spec-pins-style');
    await flush();
    expect(win.document.querySelector(`[${SPEC_PINS_CONTAINER_ATTR}]`)).toBeNull();
  });

  it('paints one numbered pin per visible element, reports pin clicks and clears on an empty list', async () => {
    const { win, post, flush, parentPostMessage } = setup(PAGE);
    post({ type: SPEC_PINS_MESSAGE, items: [
      { n: 1, elementId: 'status-filter', label: '状态筛选' },
      { n: 2, elementId: 'approve-note-input', label: '审批意见' },
      { n: 3, elementId: 'agree-btn', label: '同意' },
      { n: 4, elementId: 'gone', label: '不存在' },
    ] });
    await flush();
    const container = win.document.querySelector(`[${SPEC_PINS_CONTAINER_ATTR}]`)!;
    expect(container).not.toBeNull();
    const pins = Array.from(container.querySelectorAll('button[data-od-spec-pin]'));
    expect(pins.map((pin) => pin.getAttribute('data-od-spec-pin'))).toEqual(['1', '2']);
    expect(pins[0]!.textContent).toBe('1');
    expect(pins[1]!.getAttribute('title')).toBe('2 · 审批意见');
    expect((pins[0] as HTMLElement).style.left).toBe('20px');
    expect((pins[0] as HTMLElement).style.top).toBe('50px');

    (pins[1] as HTMLElement).dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(parentPostMessage).toHaveBeenCalledWith({ type: SPEC_PIN_CLICK_MESSAGE, n: 2, elementId: 'approve-note-input' }, '*');
    expect(win.document.querySelector('[data-od-id="approve-note-input"]')!.hasAttribute(ELEMENT_HIGHLIGHT_ATTR)).toBe(true);
    await flush();
    expect(container.querySelector('button[data-od-spec-pin="2"]')!.hasAttribute('data-active')).toBe(true);

    post({ type: SPEC_PINS_MESSAGE, items: [] });
    await flush();
    expect(win.document.querySelector(`[${SPEC_PINS_CONTAINER_ATTR}]`)).toBeNull();
  });

  it('flashes and scrolls to one element on od:element-highlight and answers whether it exists', () => {
    const { win, post, parentPostMessage } = setup(PAGE);
    post({ type: ELEMENT_HIGHLIGHT_MESSAGE, odId: 'status-filter' });
    const el = win.document.querySelector('[data-od-id="status-filter"]') as HTMLElement;
    expect(el.hasAttribute(ELEMENT_HIGHLIGHT_ATTR)).toBe(true);
    expect(el.scrollIntoView).toHaveBeenCalled();
    expect(parentPostMessage).toHaveBeenLastCalledWith({ type: ELEMENT_HIGHLIGHT_RESULT_MESSAGE, odId: 'status-filter', found: true, rect: { x: 10, y: 40, width: 120, height: 30 } }, '*');

    post({ type: ELEMENT_HIGHLIGHT_MESSAGE, odId: 'approve-note-input' });
    expect(el.hasAttribute(ELEMENT_HIGHLIGHT_ATTR)).toBe(false);
    expect(win.document.querySelector('[data-od-id="approve-note-input"]')!.hasAttribute(ELEMENT_HIGHLIGHT_ATTR)).toBe(true);

    post({ type: ELEMENT_HIGHLIGHT_MESSAGE, odId: 'removed-element' });
    expect(win.document.querySelectorAll(`[${ELEMENT_HIGHLIGHT_ATTR}]`)).toHaveLength(0);
    expect(parentPostMessage).toHaveBeenLastCalledWith({ type: ELEMENT_HIGHLIGHT_RESULT_MESSAGE, odId: 'removed-element', found: false }, '*');

    post({ type: ELEMENT_HIGHLIGHT_MESSAGE, odId: null });
    expect(win.document.querySelectorAll(`[${ELEMENT_HIGHLIGHT_ATTR}]`)).toHaveLength(0);
  });

  it('scrolls the rendered document to a section or screen on od:spec-locate', () => {
    const { win, post, parentPostMessage } = setup(DOC);
    post({ type: SPEC_LOCATE_MESSAGE, sectionId: 'screen.order-list.rules' });
    const rules = win.document.querySelector('[data-od-spec-section="screen.order-list.rules"]') as HTMLElement;
    expect(rules.hasAttribute(SPEC_LOCATED_ATTR)).toBe(true);
    expect(rules.scrollIntoView).toHaveBeenCalled();
    expect(parentPostMessage).toHaveBeenLastCalledWith({ type: SPEC_LOCATE_RESULT_MESSAGE, found: true, sectionId: 'screen.order-list.rules', screenId: null }, '*');

    post({ type: SPEC_LOCATE_MESSAGE, sectionId: 'screen.order-list.missing', screenId: 'screen.order-list' });
    expect(rules.hasAttribute(SPEC_LOCATED_ATTR)).toBe(false);
    expect(win.document.querySelector('[data-od-spec-screen="screen.order-list"]')!.hasAttribute(SPEC_LOCATED_ATTR)).toBe(true);

    post({ type: SPEC_LOCATE_MESSAGE, screenId: 'screen.nowhere' });
    expect(parentPostMessage).toHaveBeenLastCalledWith({ type: SPEC_LOCATE_RESULT_MESSAGE, found: false, sectionId: null, screenId: 'screen.nowhere' }, '*');
  });

  it('settles with the component-marks layer on: a static page stops re-laying out both overlays', async () => {
    const { win, post, flush } = setup(PAGE, { componentMarks: true });
    post({ type: COMPONENT_MARKS_MESSAGE, enabled: true, labels: { 'core/select': 'dao-style · 下拉选择' } });
    post({ type: SPEC_PINS_MESSAGE, items: [{ n: 1, elementId: 'status-filter', label: '状态筛选' }, { n: 2, elementId: 'approve-note-input', label: '审批意见' }] });
    for (let i = 0; i < 4; i += 1) await flush();
    const counters = () => ({
      pins: (win as unknown as { __odSpecPinsLayouts?: number }).__odSpecPinsLayouts ?? 0,
      marks: (win as unknown as { __odComponentMarksLayouts?: number }).__odComponentMarksLayouts ?? 0,
    });
    const before = counters();
    expect(win.document.querySelectorAll(`[${SPEC_PINS_CONTAINER_ATTR}] button`)).toHaveLength(2);
    expect(win.document.querySelectorAll('[data-od-component-badges] button')).toHaveLength(1);
    for (let i = 0; i < 6; i += 1) await flush();
    // Nothing on the page moved, so neither overlay's own writes may have woken the other.
    expect(counters()).toEqual(before);
    // A real page change still re-lays out both.
    win.document.querySelector('[data-od-id="page"]')!.appendChild(win.document.createElement('p'));
    for (let i = 0; i < 2; i += 1) await flush();
    const after = counters();
    expect(after.pins).toBeGreaterThan(before.pins);
    expect(after.marks).toBeGreaterThan(before.marks);
  });
});
