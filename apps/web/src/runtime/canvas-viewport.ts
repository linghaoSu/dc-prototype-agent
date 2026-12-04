/** Shared canvas geometry for the editor and screenshot Flow. */
export interface CanvasView { x: number; y: number; zoom: number }
export interface CanvasRect { x: number; y: number; width: number; height: number }
export interface CanvasZoomBounds { min: number; max: number }
export const MIN_CANVAS_ZOOM = 0.000001;
export const MAX_CANVAS_ZOOM = 4;
export const INITIAL_CANVAS_VIEW: CanvasView = { x: 0, y: 0, zoom: 1 };

export function normalizeCanvasView(value: unknown, bounds: CanvasZoomBounds = { min: MIN_CANVAS_ZOOM, max: MAX_CANVAS_ZOOM }): CanvasView | null {
  if (!value || typeof value !== 'object') return null;
  if (!Number.isFinite(bounds.min) || !Number.isFinite(bounds.max) || bounds.min <= 0 || bounds.max < bounds.min) return null;
  const candidate = value as Partial<CanvasView>;
  if ([candidate.x, candidate.y, candidate.zoom].some((number) => typeof number !== 'number' || !Number.isFinite(number))) return null;
  return {
    x: Math.max(-1_000_000, Math.min(1_000_000, candidate.x!)),
    y: Math.max(-1_000_000, Math.min(1_000_000, candidate.y!)),
    zoom: Math.max(bounds.min, Math.min(bounds.max, candidate.zoom!)),
  };
}

/** Keep the world coordinate beneath a screen point fixed while zooming. */
export function zoomCanvasAt(view: CanvasView, zoom: number, point: { x: number; y: number }): CanvasView {
  const nextZoom = Math.max(MIN_CANVAS_ZOOM, Math.min(MAX_CANVAS_ZOOM, zoom));
  return {
    x: point.x - (point.x - view.x) * nextZoom / view.zoom,
    y: point.y - (point.y - view.y) * nextZoom / view.zoom,
    zoom: nextZoom,
  };
}

/** Largest unobscured rectangle, measured in the actual canvas coordinate space. */
export function availableCanvasRect(canvas: CanvasRect, occlusions: CanvasRect[], padding = 24): CanvasRect {
  let spaces = [canvas];
  for (const obstacle of occlusions) {
    spaces = spaces.flatMap((space) => {
      const left = Math.max(space.x, obstacle.x);
      const top = Math.max(space.y, obstacle.y);
      const right = Math.min(space.x + space.width, obstacle.x + obstacle.width);
      const bottom = Math.min(space.y + space.height, obstacle.y + obstacle.height);
      if (left >= right || top >= bottom) return [space];
      return [
        { x: space.x, y: space.y, width: left - space.x, height: space.height },
        { x: right, y: space.y, width: space.x + space.width - right, height: space.height },
        { x: space.x, y: space.y, width: space.width, height: top - space.y },
        { x: space.x, y: bottom, width: space.width, height: space.y + space.height - bottom },
      ].filter((rect) => rect.width > 0 && rect.height > 0);
    });
  }
  const largest = spaces.reduce((best, next) => next.width * next.height > best.width * best.height ? next : best,
    { x: canvas.x, y: canvas.y, width: 0, height: 0 });
  const inset = Math.min(padding, largest.width / 2, largest.height / 2);
  return { x: largest.x + inset, y: largest.y + inset, width: Math.max(0, largest.width - inset * 2), height: Math.max(0, largest.height - inset * 2) };
}

export function fitCanvasView(content: CanvasRect, available: CanvasRect): CanvasView {
  if (content.width <= 0 || content.height <= 0 || available.width <= 0 || available.height <= 0) return INITIAL_CANVAS_VIEW;
  const zoom = Math.max(MIN_CANVAS_ZOOM, Math.min(MAX_CANVAS_ZOOM, available.width / content.width, available.height / content.height));
  return {
    x: available.x + (available.width - content.width * zoom) / 2 - content.x * zoom,
    y: available.y + (available.height - content.height * zoom) / 2 - content.y * zoom,
    zoom,
  };
}

const STORAGE_PREFIX = 'open-design:canvas-view:';

/** Only non-secret viewport preferences. Owners must include the verified actor. */
export function readCanvasView(key: string | null, bounds?: CanvasZoomBounds): CanvasView | null {
  if (!key || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const document = JSON.parse(raw) as { version?: unknown; view?: unknown };
    return document.version === 1 ? normalizeCanvasView(document.view, bounds) : null;
  } catch { return null; }
}

export function writeCanvasView(key: string | null, view: CanvasView, bounds?: CanvasZoomBounds): void {
  if (!key || typeof window === 'undefined') return;
  const normalized = normalizeCanvasView(view, bounds);
  if (!normalized) return;
  try { window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({ version: 1, view: normalized })); }
  catch { /* A disabled/full preference store must not interrupt editing. */ }
}
