// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useCanvasViewport } from '../../src/runtime/use-canvas-viewport';
import { readCanvasView } from '../../src/runtime/canvas-viewport';

describe('canvas preference authority', () => {
  beforeEach(() => localStorage.clear());

  it('drops old actor pointer handlers without patching the new view or preference', () => {
    const { result, rerender } = renderHook(({ scope }) => useCanvasViewport(scope), { initialProps: { scope: 'daemon/actor-a/project/page' as string | null } });
    act(() => result.current.setView({ x: 80, y: 40, zoom: 2 }));
    const oldHandler = result.current.setView;
    rerender({ scope: 'daemon/actor-b/project/page' });
    expect(result.current.view).toEqual({ x: 0, y: 0, zoom: 1 });
    act(() => oldHandler({ x: 800, y: 400, zoom: 4 }));
    expect(result.current.view).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(readCanvasView('daemon/actor-b/project/page')).toBeNull();
    expect(readCanvasView('daemon/actor-a/project/page')).toEqual({ x: 80, y: 40, zoom: 2 });
    rerender({ scope: null });
    expect(result.current.view).toEqual({ x: 0, y: 0, zoom: 1 });
    rerender({ scope: 'daemon/actor-a/project/page' });
    expect(result.current.view).toEqual({ x: 80, y: 40, zoom: 2 });
  });
});
