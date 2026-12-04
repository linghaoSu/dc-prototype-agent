import { useEffect, useRef, useState } from 'react';
import type { ProjectFlowResponse } from '@open-design/contracts';
import { flowAutoCaptureDue, flowCaptureIdentity, pendingLiveCaptureIds, readFlowAutoCaptureAttempt, writeFlowAutoCaptureAttempt } from './project-flow-live';

export type FlowCaptureOutcome = 'completed' | 'conflict' | 'failed' | 'skipped';

interface Options {
  data: ProjectFlowResponse | null;
  preferenceKey: string | null;
  enabled: boolean;
  readonly: boolean;
  interactionActive: boolean;
  pending: boolean;
  isCurrent: () => boolean;
  reload: () => Promise<void>;
  capture: (ids: string[]) => Promise<FlowCaptureOutcome>;
}

/** The authority-bearing CRUD hook owns requests; this hook schedules work only
 * while its verified session and canvas are visible and idle. */
export function useProjectFlowLive({ data, preferenceKey, enabled, readonly, interactionActive, pending, isCurrent, reload, capture }: Options) {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  const attempted = useRef(new Set<string>());
  const conflicts = useRef(new Set<string>());
  const lastAttempt = useRef(0);
  useEffect(() => {
    const changed = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);

  useEffect(() => {
    if (!enabled || !visible || pending || interactionActive) return;
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!active || reading || !isCurrent()) return;
      reading = true;
      await reload();
      reading = false;
      if (active && isCurrent()) timer = setTimeout(() => { void tick(); }, 30_000);
    };
    // A metadata scan reads the whole project; file changes and explicit reload
    // already refresh sooner without competing with the initial viewer/images.
    timer = setTimeout(() => { void tick(); }, 30_000);
    const reconnect = () => { if (active && isCurrent()) { clearTimeout(timer); void tick(); } };
    window.addEventListener('online', reconnect);
    return () => { active = false; clearTimeout(timer); window.removeEventListener('online', reconnect); };
  }, [enabled, visible, pending, interactionActive, isCurrent, reload]);

  useEffect(() => {
    if (!data) return;
    for (const node of data.nodes) if (node.capture.status === 'fresh') attempted.current.delete(flowCaptureIdentity(node));
    if (!preferenceKey || !enabled || !visible || readonly || pending || interactionActive || conflicts.current.has(data.revision)) return;
    const due = () => flowAutoCaptureDue(data, Math.max(lastAttempt.current, readFlowAutoCaptureAttempt(preferenceKey)));
    if (!due()) return;
    const ids = pendingLiveCaptureIds(data, attempted.current);
    if (!ids.length) return;
    const selected = new Set(ids);
    const identities = data.nodes.filter(node => selected.has(node.id)).map(flowCaptureIdentity);
    const timer = setTimeout(() => {
      if (!isCurrent() || !due() || !pendingLiveCaptureIds(data, attempted.current).length) return;
      // Reserve before the request: a denial/conflict is an attempt, never a
      // successful snapshot. Manual capture does not use this scheduler.
      lastAttempt.current = Date.now();
      writeFlowAutoCaptureAttempt(preferenceKey, lastAttempt.current);
      for (const identity of identities) attempted.current.add(identity);
      void capture(ids).then(outcome => {
        if (!isCurrent() || outcome !== 'conflict') return;
        // A new scan may give the same content a newer opaque revision. Do not
        // retry an unchanged conflicting revision on every poll.
        for (const identity of identities) attempted.current.delete(identity);
        conflicts.current.add(data.revision);
        void reload();
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [data, preferenceKey, enabled, visible, readonly, pending, interactionActive, isCurrent, reload, capture]);
}
