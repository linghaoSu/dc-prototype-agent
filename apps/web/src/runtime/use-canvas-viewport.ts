import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { INITIAL_CANVAS_VIEW, normalizeCanvasView, readCanvasView, writeCanvasView, type CanvasView } from './canvas-viewport';

/** A preference never grants resource access; the caller supplies verified scope. */
export function useCanvasViewport(key: string | null) {
  const currentKey = useRef(key);
  useLayoutEffect(() => { currentKey.current = key; }, [key]);
  const [snapshot, setSnapshot] = useState(() => ({ key, view: readCanvasView(key) ?? INITIAL_CANVAS_VIEW }));
  const view = snapshot.key === key ? snapshot.view : readCanvasView(key) ?? INITIAL_CANVAS_VIEW;
  const setView = useCallback((next: CanvasView) => {
    // Old pointer handlers cannot write the next actor's viewport preference.
    if (currentKey.current !== key) return;
    const normalized = normalizeCanvasView(next);
    if (!normalized) return;
    writeCanvasView(key, normalized);
    setSnapshot({ key, view: normalized });
  }, [key]);
  return { view, setView };
}
