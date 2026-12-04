import type { FrameLocator, Locator, Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import { T } from '../timeouts.js';

/** Use Next's own session preference when its dev indicator covers the Reader. */
export async function hideNextDevIndicator(page: Page) {
  const portal = page.locator('nextjs-portal');
  const trigger = portal.getByRole('button', { name: 'Open Next.js Dev Tools', exact: true });
  if (!await trigger.isVisible()) return;
  await trigger.click();
  await portal.locator('[data-preferences]').click();
  await portal.locator('[data-hide-dev-tools]').click();
  await expect(trigger).not.toBeVisible();
}

/** Browser proof that authorized PNG bytes reached the real diagram Reader. */
export async function expectFlowReader(frame: FrameLocator, states: number, info?: Pick<TestInfo, 'attach'>) {
  await expect(frame.locator('.diagram-container > svg > g[data-node-id]')).toHaveCount(states);
  let diagnostics: unknown[] = [];
  try {
    await expect.poll(async () => {
      let rows: Array<{ id: string | null; kind: string; length: number; width: number; height: number; error: string | null }>;
      try { rows = await frame.locator('image[data-loom-image]').evaluateAll(async images => {
        const rows = [];
        // Captures are DPR2. Decode sequentially and release each temporary
        // image so this oracle does not add a second ~1GB decoded image set.
        for (const element of images) {
          const href = element.getAttribute('href');
          const kind = href?.startsWith('blob:') ? 'blob' : href?.startsWith('data:image/png;base64,') ? 'png-data' : href ? 'other' : 'missing';
          const row = { id: element.getAttribute('data-loom-image'), kind, length: href?.length ?? 0, width: 0, height: 0, error: null as string | null };
          if (href && (kind === 'blob' || kind === 'png-data')) {
            const image = new Image(); image.src = href;
            try { await image.decode(); row.width = image.naturalWidth; row.height = image.naturalHeight; }
            catch (error) { row.error = String(error); }
            finally { image.src = ''; }
          }
          rows.push(row);
        }
        return rows;
      }); } catch (error) {
        // A successful refresh replaces the revision-bound opaque document.
        // Resolve the current frame again on the next bounded poll iteration.
        if (!/Frame was detached|Execution context was destroyed/u.test(String(error))) throw error;
        diagnostics = [{ error: String(error) }]; return 0;
      }
      diagnostics = rows;
      return rows.filter(row => row.width > 0 && row.height > 0).length;
    }, { timeout: T.long }).toBe(states);
  } catch (error) {
    await info?.attach('flow-reader-image-diagnostics', { body: JSON.stringify(diagnostics, null, 2), contentType: 'application/json' });
    throw error;
  }
}

export function flowReaderTransform(frame: FrameLocator) {
  return frame.locator('.diagram-container > svg').getAttribute('style');
}

/** Use the Reader's real pointer gesture, away from cards and its controls. */
export async function panFlowReader(page: Page, frame: FrameLocator, iframe: Locator) {
  const before = await flowReaderTransform(frame);
  const point = await frame.locator('.diagram-container').evaluate(container => {
    const bounds = container.getBoundingClientRect();
    const excluded = '.diagram-nav,.focus-chip,.node-finder,.diagram-guide,.overview-map,.route-probe,.semantic-lens,[data-node-id],[data-relationship-hit-key]';
    for (let y = Math.min(bounds.bottom, innerHeight) - 24; y > Math.max(bounds.top, 0) + 64; y -= 16) {
      for (let x = Math.min(bounds.right, innerWidth) - 24; x > Math.max(bounds.left, 0) + 84; x -= 16) {
        const hit = document.elementFromPoint(x, y);
        if (hit && container.contains(hit) && !hit.closest(excluded)) return { x, y };
      }
    }
    throw Error('The Reader needs a visible blank canvas point for pointer pan');
  });
  const bounds = await iframe.boundingBox();
  if (!bounds) throw Error('The real Flow Reader must have a visible viewport');
  await page.mouse.move(bounds.x + point.x, bounds.y + point.y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + point.x - 60, bounds.y + point.y - 40, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => flowReaderTransform(frame)).not.toBe(before);
  // The bridge persists its camera on the animation frame after pointerup.
  await frame.locator('.diagram-container').evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** Logical center and scale are the persisted camera contract across resizes. */
export function flowReaderCamera(frame: FrameLocator) {
  return frame.locator('.diagram-container > svg').evaluate(() => {
    const view = (window as unknown as { Archify?: { view?: {
      state: () => { scale: number }; logicalViewport: () => { x: number; y: number; width: number; height: number } | null;
    } } }).Archify?.view;
    const viewport = view?.logicalViewport();
    const state = view?.state();
    if (!viewport || !state || ![viewport.x, viewport.y, viewport.width, viewport.height, state.scale].every(Number.isFinite)) {
      throw Error('The real Reader must expose a finite logical camera');
    }
    return { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 2, scale: state.scale };
  });
}

/** Geometry captured from the running Reader, including narrow embedded panes. */
export function flowReaderGeometry(frame: FrameLocator) {
  return frame.locator('.diagram-container > svg').evaluate(element => {
    const svg = element as SVGSVGElement;
    const container = svg.parentElement!;
    const style = getComputedStyle(svg);
    const clip = container.getBoundingClientRect();
    const view = (window as unknown as { Archify?: { view?: { state?: unknown; logicalViewport?: unknown } } }).Archify?.view;
    return {
      innerWidth, innerHeight, viewBox: svg.getAttribute('viewBox'),
      width: style.width, minWidth: style.minWidth, height: style.height,
      svg: { width: svg.clientWidth, height: svg.clientHeight },
      container: { width: container.clientWidth, height: container.clientHeight, scrollLeft: container.scrollLeft,
        left: clip.left, right: clip.right, top: clip.top, bottom: clip.bottom },
      cards: Array.from(svg.querySelectorAll(':scope > g[data-node-id]')).map(card => {
        const bounds = card.getBoundingClientRect();
        return { id: card.getAttribute('data-node-id'), left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom };
      }),
      transform: svg.getAttribute('style'), viewState: typeof view?.state === 'function' ? view.state() : view?.state,
      logicalViewport: typeof view?.logicalViewport === 'function' ? view.logicalViewport() : view?.logicalViewport,
    };
  });
}
