import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePrototypeStateReference, type ProjectFlowEdge, type ProjectFlowNode, type ProjectFlowSemanticSummary } from '@open-design/contracts';
import { renderProjectFlowViewer } from '../../src/services/project-flow-viewer.js';

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)('jsdom');
const boundaryFixture = vi.hoisted(() => ({ enabled: false }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readFile: async (...args: Parameters<typeof fs.readFile>) => {
    const content = await fs.readFile(...args);
    return boundaryFixture.enabled && String(args[0]).endsWith('/assets/template.html') && typeof content === 'string'
      ? '<!-- <head> is quoted documentation -->' + content.replace('<body>', '<body><script>window.rendererBoundaryExample="</body>";</script>') : content;
  } };
});
const node = (width: number, state: string | null = null): ProjectFlowNode => ({
  ...normalizePrototypeStateReference({ file: 'orders.html', state, viewport: { width, height: 900 } }),
  title: 'Orders </script><script>attack()</script>', sourceDigest: 'a'.repeat(64),
  capture: { status: 'fresh', imageUrl: '/api/projects/private/flow/images/' + 'b'.repeat(64) + '.png', capturedDigest: 'a'.repeat(64), capturedAt: 1, error: null },
});
const close: Array<() => void> = [];
afterEach(() => { for (const fn of close.splice(0)) fn(); boundaryFixture.enabled = false; vi.restoreAllMocks(); });

async function cameraReader(flow = true) {
  const rendered = await renderProjectFlowViewer([node(1280)], [], {});
  const dom = new JSDOM(rendered.html, { runScripts: 'outside-only', pretendToBeVisual: true });
  close.push(() => dom.window.close());
  const window = dom.window as any, document = window.document;
  if (flow) window.eval(document.querySelector('[data-design-loom-flow-stage]').textContent);
  const script = Array.from(document.scripts).map((item: any) => item.textContent).find((text: any) => text.includes('Archify.view = (function () {')) as string;
  const start = script.indexOf('Archify.view = (function () {'), end = script.indexOf('\n    })();', start) + '\n    })();'.length;
  const container = document.querySelector('.diagram-container'), svg = container.querySelector('svg');
  Object.defineProperty(svg, 'viewBox', { value: { baseVal: { x: 0, y: 0, width: 1000, height: 800 } } });
  Object.defineProperty(svg, 'clientWidth', { value: 1000 }); Object.defineProperty(svg, 'clientHeight', { value: 800 });
  Object.defineProperty(container, 'clientWidth', { value: 1000 });
  svg.getBoundingClientRect = () => { const state = window.Archify.view?.state() ?? { scale: 1, x: 0, y: 0 }; return { left: 100 + state.x, top: 80 + state.y, width: 1000 * state.scale, height: 800 * state.scale }; };
  container.getBoundingClientRect = () => ({ left: 100, top: 80, width: 1000, height: 800 });
  container.setPointerCapture = vi.fn(); container.releasePointerCapture = vi.fn();
  window.viewerText = (key: string) => key; window.Archify = { focus: { active: () => null } };
  window.eval(script.slice(start, end));
  const pointer = (type: string, x: number, y: number) => {
    const event = new window.MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerId', { value: 7 }); svg.dispatchEvent(event);
  };
  return { window, container, svg, pointer, view: window.Archify.view };
}

describe('the existing Archify reader for canonical prototype Flow', () => {
  it('shows the business main flow and allows public readers to recover original relations without a request', async () => {
    const first = node(1280), drawer = node(1280, 'drawer');
    const edges: ProjectFlowEdge[] = [{ id: 'open', from: first.id, to: drawer.id, externalUrl: null, label: 'Menu', provenance: 'observed', kind: 'primary', count: 1, trigger: null },
      { id: 'back', from: drawer.id, to: first.id, externalUrl: null, label: 'Close', provenance: 'inferred', kind: 'back', count: 1, trigger: null }];
    const semanticSummary: ProjectFlowSemanticSummary = { status: 'ready', sourceDigest: 'a'.repeat(64), relations: [
      { id: 'review', from: first.id, to: drawer.id, label: 'Review orders', condition: 'Orders available', kind: 'branch', importance: 'primary',
        provenance: 'inferred', edgeIds: ['open'], evidence: [{ file: 'orders.html', sha256: 'b'.repeat(64), lineStart: 1, lineEnd: 2 }] },
      { id: 'close', from: drawer.id, to: first.id, label: 'Auxiliary menu', condition: null, kind: 'return', importance: 'auxiliary',
        provenance: 'inferred', edgeIds: ['back'], evidence: [{ file: 'orders.html', sha256: 'b'.repeat(64), lineStart: 3, lineEnd: 3 }] },
    ] };
    const result = await renderProjectFlowViewer([first, drawer], edges, {}, { locale: 'zh-CN', semanticSummary });
    const runtimeErrors: unknown[] = [];
    const virtualConsole = new VirtualConsole().forwardTo(console);
    virtualConsole.on('jsdomError', (error: unknown) => runtimeErrors.push(error));
    const dom = new JSDOM(result.html, { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole }); close.push(() => dom.window.close());
    const document = dom.window.document;
    expect(document.querySelectorAll('path.loom-edge[data-loom-relationships="business"]')).toHaveLength(1);
    expect(document.querySelectorAll('path.loom-edge[data-loom-relationships="original"]')).toHaveLength(2);
    const business = document.querySelector('path.loom-edge[data-loom-relationships="business"]')!;
    expect(business.getAttribute('data-provenance')).toBe('inferred');
    expect(business.textContent).toContain('AI 推断');
    expect(business.textContent).toContain('Orders available');
    expect(business.textContent).toContain('orders.html:1-2');
    expect(business.textContent).toContain('observed: Menu');
    dom.window.eval(document.querySelector('[data-design-loom-flow-bridge]').textContent);
    expect(document.documentElement.getAttribute('data-loom-relationships')).toBe('business');
    document.querySelector('[data-loom-presentation="original"]').click();
    expect(document.documentElement.getAttribute('data-loom-relationships')).toBe('original');
    expect(document.querySelector('[data-loom-presentation="original"]').getAttribute('aria-pressed')).toBe('true');
    expect(runtimeErrors).toEqual([]);
    // Observe completion of the bridge's camera callback, not a fixed sleep.
    await new Promise<void>(resolve => dom.window.requestAnimationFrame(() => resolve()));
    expect(runtimeErrors).toEqual([]);
    expect(document.querySelectorAll('svg > [data-node-id]')).toHaveLength(2);
    expect(result.html).toContain("connect-src 'none'");
  });
  it('pans at fitted scale, freely zooms about the pointer and resets the same Reader camera', async () => {
    const { window, container, svg, pointer, view } = await cameraReader();
    expect(view.state()).toMatchObject({ scale: 1, x: 0, y: 0 });
    pointer('pointerdown', 300, 200); pointer('pointermove', 350, 230); pointer('pointerup', 350, 230);
    expect(view.state()).toMatchObject({ scale: 1, x: 50, y: 30 });
    const before = view.state(), point = { x: 350, y: 280 };
    const anchor = { x: (point.x - 100 - before.x) / before.scale, y: (point.y - 80 - before.y) / before.scale };
    const wheel = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: point.x, clientY: point.y, deltaY: -120 });
    svg.dispatchEvent(wheel);
    const after = view.state(); expect(wheel.defaultPrevented).toBe(true); expect(after.scale).toBeGreaterThan(1);
    expect((point.x - 100 - after.x) / after.scale).toBeCloseTo(anchor.x, 8);
    expect((point.y - 80 - after.y) / after.scale).toBeCloseTo(anchor.y, 8);
    view.centerAt(1200, 1000, { scale: 0.25 }); expect(view.state().scale).toBe(0.25);
    expect(view.logicalViewport().width).toBe(4000); expect(container.querySelector('[data-view="out"]').disabled).toBe(true);
    view.centerAt(500, 400, { scale: 8 }); expect(view.state().scale).toBe(8);
    expect(container.querySelector('[data-view="in"]').disabled).toBe(true);
    container.querySelector('[data-view="reset"]').click();
    expect(view.state()).toMatchObject({ scale: 1, x: 0, y: 0, mode: 'overview' });
  });

  it('keeps the ordinary business-document Reader range and fitted pan behavior', async () => {
    const { window, container, svg, pointer, view } = await cameraReader(false);
    view.zoomOut(); expect(view.state().scale).toBe(1);
    pointer('pointerdown', 300, 200); pointer('pointermove', 350, 230); pointer('pointerup', 350, 230);
    expect(view.state()).toMatchObject({ scale: 1, x: 0, y: 0 });
    const wheel = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 }); svg.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false); expect(view.state().scale).toBe(1);
    view.centerAt(500, 400, { scale: 8 }); expect(view.state().scale).toBe(3);
    expect(container.querySelector('[data-view="in"]').disabled).toBe(true);
  });
  it('injects CSP and the bridge at real document boundaries despite tag text in a comment and renderer script', async () => {
    boundaryFixture.enabled = true;
    const result = await renderProjectFlowViewer([node(1280)], [], {});
    const dom = new JSDOM(result.html); close.push(() => dom.window.close());
    expect(dom.window.document.head.firstElementChild.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    const stage = dom.window.document.querySelector('script[data-design-loom-flow-stage]');
    expect(stage).not.toBeNull();
    expect(dom.window.document.head.children[1]).toBe(stage);
    expect(dom.window.document.head.lastElementChild.hasAttribute('data-design-loom-flow-style')).toBe(true);
    const stageDom = new JSDOM(`<head>${stage!.outerHTML}</head>`, { runScripts: 'dangerously' }); close.push(() => stageDom.window.close());
    expect(stageDom.window.document.documentElement.getAttribute('data-present')).toBe('true');
    expect(stageDom.window.document.documentElement.hasAttribute('data-embed')).toBe(false);
    expect(dom.window.document.body.lastElementChild.hasAttribute('data-design-loom-flow-bridge')).toBe(true);
    expect(dom.window.document.body.querySelector('script:not([data-design-loom-flow-bridge])').textContent).toContain('window.rendererBoundaryExample="</body>"');
    expect(result.html).toContain('<!-- <head> is quoted documentation -->');
  });
  it('uses the actual template and semantic hooks, groups viewports without exposing private image URLs or executable labels', async () => {
    const first = node(1280), second = node(1440), drawer = node(1280, 'drawer');
    const result = await renderProjectFlowViewer([first, second, drawer], [{ id: 'open', from: first.id, to: drawer.id, externalUrl: null, label: 'Open', provenance: 'observed', kind: 'primary', count: 1, trigger: null }], {}, { locale: 'zh-CN' });
    expect(result.channel).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(result.html).toContain('archify-reader-contract');
    expect(result.html).toContain('Archify.focus =');
    expect(result.html).toContain('Archify.view =');
    expect(result.html).not.toContain('/api/projects/private');
    expect(result.html).not.toContain('<script>attack()');
    const dom = new JSDOM(result.html); close.push(() => dom.window.close());
    expect(dom.window.document.querySelectorAll('svg > [data-node-id]')).toHaveLength(2);
    expect(dom.window.document.querySelector('[data-edge-id]')?.getAttribute('data-edge-label')).toBe('Open');
    expect(dom.window.document.querySelector('script[data-design-loom-flow-data]')?.textContent).toContain(first.id);
    expect(dom.window.document.querySelector('script[data-design-loom-flow-data]')?.textContent).toContain(second.id);
    expect(dom.window.document.querySelector('svg')?.hasAttribute('data-layout-contract')).toBe(false);
  });

  it('renders reader copy in the requested web locale instead of a zh/English switch', async () => {
    const first = node(1280), drawer = node(1280, null);
    for (const [locale, title, defaultState] of [
      ['zh-CN', '项目原型流程', '默认状态'],
      ['zh-TW', '项目原型流程', '默认状态'],
      ['ja', 'Project prototype flow', 'Default state'],
      ['nl', 'Project prototype flow', 'Default state'],
    ] as const) {
      const result = await renderProjectFlowViewer([first, drawer], [], {}, { locale });
      const dom = new JSDOM(result.html); close.push(() => dom.window.close());
      expect(dom.window.document.querySelector('#loom-title')?.textContent, locale).toBe(title);
      expect(dom.window.document.querySelector('.loom-state-name')?.textContent, locale).toBe(defaultState);
      const data = JSON.parse(dom.window.document.querySelector('script[data-design-loom-flow-data]')!.textContent!);
      expect(data.copy.defaultState, locale).toBe(defaultState);
      expect(data).not.toHaveProperty('zh');
    }
  });

  it('accepts only its parent and channel, validates member images, and opens the selected exact viewport', async () => {
    const first = node(1280), second = node(1440);
    const result = await renderProjectFlowViewer([first, second], [], {}, { locale: 'en' });
    const document = new JSDOM(result.html).window.document;
    const bridge = document.querySelector('script[data-design-loom-flow-bridge]')!.textContent;
    const data = document.querySelector('script[data-design-loom-flow-data]')!.outerHTML;
    const svg = document.querySelector('.diagram-container > svg')!.outerHTML;
    document.defaultView!.close();
    const parent = { postMessage: vi.fn() }, focused = vi.fn(), restored = vi.fn();
    const dom = new JSDOM(`<html data-present="true"><body><div class="diagram-container" data-wide-diagram="true">${svg}</div>${data}<script>${bridge}</script></body></html>`, { runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window: any) {
        Object.defineProperty(window, 'parent', { value: parent });
        window.Archify = { focus: { set: focused }, view: { centerAt: restored, state: () => ({ scale: 1 }), logicalViewport: () => ({ x: 0, y: 0, width: 1, height: 1 }) } };
      } });
    close.push(() => dom.window.close());
    expect(dom.window.document.querySelector('.diagram-container').hasAttribute('data-wide-diagram')).toBe(false);
    const send = (value: unknown, source: unknown = parent) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { source, data: value }));
    const bytes = new dom.window.ArrayBuffer(65541), pixels = new dom.window.Uint8Array(bytes);
    pixels.set([137, 80, 78, 71, 13, 10, 26, 10]); for (let i = 8; i < pixels.length; i++) pixels[i] = i % 256;
    const image = dom.window.document.querySelector('[data-loom-image]')!;
    const dataUri = (value: ArrayBuffer) => 'data:image/png;base64,' + Buffer.from(new Uint8Array(value)).toString('base64');
    send({ type: 'design-loom-flow:images', channel: 'wrong', images: [{ id: first.id, bytes }] });
    send({ type: 'design-loom-flow:images', channel: result.channel, images: [{ id: first.id, bytes }] }, {});
    send({ type: 'design-loom-flow:images', channel: result.channel, images: [{ id: 'unknown', bytes }] });
    send({ type: 'design-loom-flow:images', channel: result.channel, images: [{ id: first.id, bytes: new dom.window.ArrayBuffer(24) }] });
    expect(image.hasAttribute('href')).toBe(false);
    send({ type: 'design-loom-flow:images', channel: result.channel, images: [{ id: first.id, bytes }] });
    expect(image.getAttribute('href')).toBe(dataUri(bytes));
    const group = dom.window.document.querySelector('[data-node-id]')!;
    group.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const select = dom.window.document.querySelector('[data-loom-viewport]')!;
    select.value = second.id; select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    dom.window.document.querySelector('[data-loom-open]')!.click();
    expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'design-loom-flow:open', channel: result.channel, memberId: second.id }), '*');
    select.value = first.id; select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const replacement = bytes.slice(0); new dom.window.Uint8Array(replacement)[65540] = 7;
    send({ type: 'design-loom-flow:images', channel: result.channel, images: [{ id: first.id, bytes: replacement }] });
    expect(image.getAttribute('href')).toBe(dataUri(replacement));
    send({ type: 'design-loom-flow:images', channel: result.channel, images: [{ id: first.id, bytes }] }, {});
    expect(image.getAttribute('href')).toBe(dataUri(replacement));
    send({ type: 'design-loom-flow:focus', channel: result.channel, id: 'flow-state-0', memberId: 'unknown' });
    expect(focused).not.toHaveBeenCalled();
    send({ type: 'design-loom-flow:focus', channel: result.channel, id: 'flow-state-0', memberId: second.id });
    expect(focused).toHaveBeenCalledWith('flow-state-0', expect.objectContaining({ preserveView: true, updateUrl: false }));
    send({ type: 'design-loom-flow:restore', channel: result.channel, center: { x: 10, y: 20 }, scale: 0 });
    send({ type: 'design-loom-flow:restore', channel: result.channel, center: { x: Infinity, y: 20 }, scale: 2 });
    expect(restored).not.toHaveBeenCalled();
    send({ type: 'design-loom-flow:restore', channel: result.channel, center: { x: 10, y: 20 }, scale: 2 });
    expect(restored).toHaveBeenCalledWith(10, 20, { scale: 2, instant: true });
    for (const scale of [0.25, 8]) {
      send({ type: 'design-loom-flow:restore', channel: result.channel, center: { x: 10, y: 20 }, scale });
      expect(restored).toHaveBeenLastCalledWith(10, 20, { scale, instant: true });
    }
    restored.mockClear();
    for (const scale of [0.249, 8.001, NaN]) send({ type: 'design-loom-flow:restore', channel: result.channel, center: { x: 10, y: 20 }, scale });
    expect(restored).not.toHaveBeenCalled();
    group.ownerSVGElement.getScreenCTM = () => ({ inverse: () => ({}) });
    dom.window.DOMPoint = class { constructor(public x: number, public y: number) {} matrixTransform() { return this; } };
    group.setPointerCapture = vi.fn(); group.releasePointerCapture = vi.fn();
    const pointer = (type: string, x: number, y: number) => {
      const event = new dom.window.MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(event, 'pointerId', { value: 5 }); group.dispatchEvent(event);
    };
    parent.postMessage.mockClear();
    pointer('pointerdown', 10, 20);
    expect(parent.postMessage).not.toHaveBeenCalled();
    send({ type: 'design-loom-flow:permissions', channel: result.channel, editable: true });
    pointer('pointerdown', 10, 20); pointer('pointermove', 40, 70);
    expect(group.style.transform).toBe('translate(30px, 50px)');
    expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'design-loom-flow:gesture', active: true }), '*');
    send({ type: 'design-loom-flow:permissions', channel: result.channel, editable: false });
    expect(group.style.transform).toBe('');
    expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'design-loom-flow:gesture', active: false }), '*');
    pointer('pointerup', 40, 70);
    expect(parent.postMessage.mock.calls.some(call => call[0].type === 'design-loom-flow:layout')).toBe(false);
    send({ type: 'design-loom-flow:permissions', channel: result.channel, editable: true });
    pointer('pointerdown', 10, 20); pointer('pointermove', 40, 70); pointer('pointerup', 40, 70);
    expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'design-loom-flow:layout', id: 'flow-state-0', position: { x: 30, y: 50 } }), '*');
    select.value = first.id; select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    expect(image.hasAttribute('href')).toBe(false);
    group.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(image.hasAttribute('href')).toBe(false);
  });
});
