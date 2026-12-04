import { useLayoutEffect, useRef, type MutableRefObject } from 'react';

/**
 * A ref that always holds the latest committed `value`, for event handlers,
 * child callbacks and iframe/message listeners that must read the state the
 * user is looking at without being recreated on every change.
 *
 * The mirror is assigned in a layout effect, inside the commit. A passive
 * `useEffect` mirror leaves a window after commit — whenever the scheduler
 * yields before flushing passive effects — in which the new UI is on screen
 * but the ref still holds the previous value; a click in that window read a
 * stale transcript (ProjectView `messagesRef`, the intermittent
 * "durably queues one retry" failure). Reading the ref during render is still
 * not supported: render reads the value itself.
 */
export function useLatestRef<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}
