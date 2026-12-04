// @vitest-environment jsdom
// #87 — the compare bridge posts a computed-style hash per `[data-od-id]`
// block: a fixed, ordered property list; size rounded; viewport-driven blocks
// hash without their size so pane-width differences never read as edits.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { COMPARE_STYLE_PROPERTIES, compareBridgeScript, type CompareBridgeMessage } from '../../src/lib/preview/compare-bridge';

const REQUIRED = [
  'color', 'background-color', 'background-image',
  'border-top-width', 'border-right-style', 'border-bottom-color', 'border-left-width',
  'border-top-left-radius', 'border-bottom-right-radius',
  'box-shadow', 'opacity', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing',
  'text-align', 'text-decoration-line', 'display', 'position',
  'padding-top', 'padding-left', 'margin-right', 'margin-bottom', 'gap',
];

/** Runs the bridge in this jsdom window with fixed rects and returns the nodes it posts. */
function runBridge(html: string, rects: Record<string, { width: number; height: number }>): CompareBridgeMessage['nodes'] {
  document.body.innerHTML = html;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const r = rects[this.getAttribute('data-od-id') ?? ''] ?? { width: 0, height: 0 };
    return { x: 0, y: 0, left: 0, top: 0, right: r.width, bottom: r.height, width: r.width, height: r.height, toJSON: () => ({}) } as DOMRect;
  });
  const posted: CompareBridgeMessage[] = [];
  vi.spyOn(window, 'postMessage').mockImplementation(((m: CompareBridgeMessage) => { posted.push(m); }) as typeof window.postMessage);
  const body = compareBridgeScript('before').replace(/^<script[^>]*>/u, '').replace(/<\/script>$/u, '');
  // eslint-disable-next-line no-new-func
  new Function(body)();
  window.dispatchEvent(new Event('load'));
  return posted.at(-1)!.nodes;
}

afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('compare bridge style hash (#87)', () => {
  it('embeds the ordered appearance property list in the script', () => {
    for (const p of REQUIRED) expect(COMPARE_STYLE_PROPERTIES).toContain(p);
    const script = compareBridgeScript('after');
    expect(script).toContain(JSON.stringify(COMPARE_STYLE_PROPERTIES));
    expect(script).toContain('styleHash');
    expect(script).toContain('sizeKey');
  });

  it('changes the style hash on a computed-style edit and keeps text/attr hashes', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    const a = runBridge('<div data-od-id="x" style="color: red">hi</div>', { x: { width: 200, height: 40 } });
    const b = runBridge('<div data-od-id="x" style="color: blue">hi</div>', { x: { width: 200, height: 40 } });
    expect(a[0]!.textHash).toBe(b[0]!.textHash);
    expect(a[0]!.styleHash).toBeTruthy();
    expect(a[0]!.styleHash).not.toBe(b[0]!.styleHash);
    expect(a[0]!.sizeKey).toBe('200x40');
  });

  it('hashes size for ordinary blocks but not for viewport-driven ones', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    const html = '<div data-od-id="x">hi</div>';
    // Ordinary block: a width change is a style change.
    expect(runBridge(html, { x: { width: 200, height: 40 } })[0]!.styleHash)
      .not.toBe(runBridge(html, { x: { width: 260, height: 40 } })[0]!.styleHash);
    // Rounding: sub-pixel jitter is not.
    expect(runBridge(html, { x: { width: 200.2, height: 40 } })[0]!.styleHash)
      .toBe(runBridge(html, { x: { width: 199.9, height: 40 } })[0]!.styleHash);
    // ≥ 95 % of the viewport: size ignored (pane widths may differ).
    expect(runBridge(html, { x: { width: 960, height: 40 } })[0]!.styleHash)
      .toBe(runBridge(html, { x: { width: 990, height: 52 } })[0]!.styleHash);
    // position: fixed / sticky: size ignored.
    const fixed = '<div data-od-id="x" style="position: sticky">hi</div>';
    expect(runBridge(fixed, { x: { width: 200, height: 40 } })[0]!.styleHash)
      .toBe(runBridge(fixed, { x: { width: 300, height: 60 } })[0]!.styleHash);
  });
});
