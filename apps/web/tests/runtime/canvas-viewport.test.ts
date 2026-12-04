// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { availableCanvasRect, fitCanvasView, normalizeCanvasView, readCanvasView, writeCanvasView, zoomCanvasAt } from '../../src/runtime/canvas-viewport';

describe('canvas viewport', () => {
  beforeEach(() => localStorage.clear());

  it('keeps a world coordinate under the pointer across zooms', () => {
    const original = { x: -80, y: 32, zoom: 0.5 };
    const point = { x: 240, y: 160 };
    const zoomed = zoomCanvasAt(original, 2, point);
    expect((point.x - zoomed.x) / zoomed.zoom).toBe((point.x - original.x) / original.zoom);
    expect((point.y - zoomed.y) / zoomed.zoom).toBe((point.y - original.y) / original.zoom);
  });

  it('fits actual remaining space beside a moved inspector', () => {
    const available = availableCanvasRect({ x: 0, y: 0, width: 1200, height: 800 },
      [{ x: 860, y: 20, width: 320, height: 760 }]);
    expect(available).toEqual({ x: 24, y: 24, width: 812, height: 752 });
    const view = fitCanvasView({ x: 0, y: 0, width: 1440, height: 900 }, available);
    expect(view.zoom).toBeCloseTo(812 / 1440);
    expect(view.x).toBe(24);
    expect(view.y + 900 * view.zoom).toBeLessThanOrEqual(776);
  });

  it('does not subtract an inspector outside the actual canvas', () => {
    expect(availableCanvasRect({ x: 0, y: 0, width: 700, height: 500 },
      [{ x: 800, y: 0, width: 320, height: 500 }])).toEqual({ x: 24, y: 24, width: 652, height: 452 });
  });

  it('centers Flow bounds with negative node positions and preserves stable world coordinates', () => {
    const view = fitCanvasView({ x: -300, y: -100, width: 1000, height: 600 }, { x: 24, y: 24, width: 800, height: 600 });
    expect(view).toEqual({ x: 264, y: 164, zoom: 0.8 });
  });

  it('fits a Flow spread wider than ten viewports without a ten-percent floor', () => {
    const view = fitCanvasView({ x: -1_000_000, y: -1_000_000, width: 2_000_000, height: 2_000_000 }, { x: 24, y: 24, width: 800, height: 600 });
    expect(view.zoom).toBeCloseTo(0.0003, 7);
    expect(-1_000_000 * view.zoom + view.x).toBe(124);
    expect(1_000_000 * view.zoom + view.x).toBe(724);
    expect(normalizeCanvasView(view)).toEqual(view);
  });

  it('isolates persisted views by actor, file and named state', () => {
    const a = 'actor-a/project/page/home/desktop';
    const b = 'actor-b/project/page/home/desktop';
    const alternate = 'actor-a/project/page/checkout/desktop';
    const view = { x: 40, y: -60, zoom: 2 };
    writeCanvasView(a, view);
    expect(readCanvasView(a)).toEqual(view);
    expect(readCanvasView(b)).toBeNull();
    expect(readCanvasView(alternate)).toBeNull();
    expect(readCanvasView(null)).toBeNull();
  });

  it('rejects damaged preferences and clamps pathological values', () => {
    localStorage.setItem('open-design:canvas-view:broken', '{');
    expect(readCanvasView('broken')).toBeNull();
    expect(normalizeCanvasView({ x: 1, y: NaN, zoom: 1 })).toBeNull();
    expect(normalizeCanvasView({ x: 2_000_000, y: 0, zoom: 20 })).toEqual({ x: 1_000_000, y: 0, zoom: 4 });
  });

  it('persists opt-in zoom bounds without widening the editor default', () => {
    const bounds = { min: 0.25, max: 8 }, view = { x: 40, y: -60, zoom: 8 };
    writeCanvasView('flow', view, bounds);
    expect(readCanvasView('flow', bounds)).toEqual(view);
    expect(readCanvasView('flow')?.zoom).toBe(4);
    writeCanvasView('editor', view);
    expect(readCanvasView('editor')?.zoom).toBe(4);
    writeCanvasView('flow', { ...view, zoom: 0.25 }, bounds);
    expect(readCanvasView('flow', bounds)?.zoom).toBe(0.25);
  });
});
