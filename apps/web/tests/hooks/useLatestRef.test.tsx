// @vitest-environment jsdom

import { cleanup, render, renderHook } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { useLatestRef } from '../../src/hooks/useLatestRef';

afterEach(() => {
  cleanup();
});

describe('useLatestRef', () => {
  it('holds the initial value and keeps a stable ref identity across updates', () => {
    const { result, rerender } = renderHook(({ value }) => useLatestRef(value), { initialProps: { value: 1 } });
    const first = result.current;
    expect(first.current).toBe(1);
    rerender({ value: 2 });
    expect(result.current).toBe(first);
    expect(result.current.current).toBe(2);
  });

  // The invariant the hook exists for: by the time anything that runs after
  // the commit — a passive effect, a handler for the UI just painted — reads
  // the ref, it already holds the value that UI was rendered from. A passive
  // mirror declared later in the same component is still one step behind
  // when an earlier passive effect reads it; the layout-effect mirror is not.
  function Harness({ value, onRead }: { value: string; onRead: (seen: { latest: string; passive: string }) => void }) {
    const latest = useLatestRef(value);
    const passive = useRef(value);
    useEffect(() => {
      onRead({ latest: latest.current, passive: passive.current });
    });
    useEffect(() => {
      passive.current = value;
    }, [value]);
    return <output>{value}</output>;
  }

  it('is already current when a passive effect of the same commit reads it', () => {
    const reads: Array<{ latest: string; passive: string }> = [];
    const { rerender } = render(<Harness value="a" onRead={(seen) => reads.push(seen)} />);
    rerender(<Harness value="b" onRead={(seen) => reads.push(seen)} />);
    expect(reads).toEqual([
      { latest: 'a', passive: 'a' },
      { latest: 'b', passive: 'a' },
    ]);
  });
});
