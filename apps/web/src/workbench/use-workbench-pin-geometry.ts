import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readWorkbenchPinAnchor, type FigChange, type FigScreen, type WorkbenchPinAnchorDto } from '@open-design/contracts';

interface PinGeometry {
  id: string;
  xPct: number;
  yPct: number;
  uiState: { anchor?: unknown } | string;
}

interface Point {
  x: number;
  y: number;
}

function workbenchPinPreviewUrl(url: string, nonce: string): string {
  const index = url.indexOf('#');
  const source = index < 0 ? url : url.slice(0, index);
  const hash = index < 0 ? '' : url.slice(index);
  return `${source}${source.includes('?') ? '&' : '?'}odWorkbenchPins=${nonce}${hash}`;
}

function anchorFor(pin: PinGeometry) {
  return typeof pin.uiState === 'string' ? undefined : readWorkbenchPinAnchor(pin.uiState.anchor);
}

function validCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

export interface PrototypeSectionHighlightTarget {
  sectionId: string;
  title: string;
  keywords: string[];
}

export interface PrototypeDomClickInfo {
  sectionId: string;
  heading: string;
  text: string;
}

export function useWorkbenchPinGeometry(
  sourceUrl: string | null,
  pins: readonly PinGeometry[],
  scope: string | null,
  options?: {
    highlightTarget?: PrototypeSectionHighlightTarget | null;
    onDomClick?: (info: PrototypeDomClickInfo) => void;
  },
) {
  const nonce = useMemo(() => {
    if (!sourceUrl || scope === null) return null;
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }, [scope, sourceUrl]);
  const frameKey = sourceUrl && nonce ? workbenchPinPreviewUrl(sourceUrl, nonce) : sourceUrl;
  const frame = useRef<HTMLIFrameElement>(null);
  const [positions, setPositions] = useState<{ frameKey: string | null; values: Map<string, Point> } | null>(null);
  const serial = useRef(0);
  const channel = useRef<MessagePort | null>(null);
  type Snapshot = { file: string; screen: FigScreen };
  const snapshot = useRef<{ request: number; finish: (value: Snapshot) => void } | null>(null);
  const [connection, setConnection] = useState(0);
  const capture = useCallback(() => new Promise<Snapshot>((resolve, reject) => {
    const request = ++serial.current;
    const timer = window.setTimeout(() => {
      if (snapshot.current?.request === request) snapshot.current = null;
      reject(Error('读取页面超时，请重新加载预览'));
    }, 8000);
    snapshot.current = { request, finish: (value) => { window.clearTimeout(timer); resolve(value); } };
    channel.current?.postMessage({ type: 'od:fig-capture', nonce, request });
  }), [nonce]);
  const project = useCallback((changes: FigChange[]) => {
    if (changes.length) channel.current?.postMessage({ type: 'od:fig-project', nonce, changes });
  }, [nonce]);
  const [readyFrame, setReadyFrame] = useState<string | null>(null);
  const placement = useRef<{
    request: number;
    timer: number;
    finish: (anchor?: WorkbenchPinAnchorDto) => void;
  } | null>(null);

  const wireAnchors = JSON.stringify(pins.flatMap((pin) => {
    const anchor = anchorFor(pin);
    return anchor ? [{ id: pin.id, anchor }] : [];
  }));
  const currentAnchors = useRef(wireAnchors);
  const highlightTarget = options?.highlightTarget ?? null;
  const currentHighlight = useRef<PrototypeSectionHighlightTarget | null>(highlightTarget);
  const onDomClickRef = useRef(options?.onDomClick);
  onDomClickRef.current = options?.onDomClick;

  const sync = useCallback(() => {
    if (!nonce) return;
    channel.current?.postMessage({
      type: 'od:workbench-pin-track', nonce, anchors: JSON.parse(currentAnchors.current),
    });
    const hl = currentHighlight.current;
    channel.current?.postMessage({
      type: 'od:workbench-section-highlight',
      nonce,
      sectionId: hl?.sectionId ?? '',
      title: hl?.title ?? '',
      keywords: hl?.keywords ?? [],
    });
  }, [nonce]);

  useEffect(() => {
    currentAnchors.current = wireAnchors;
    sync();
  }, [sync, wireAnchors]);

  useEffect(() => {
    currentHighlight.current = highlightTarget;
    if (!nonce || !channel.current) return;
    channel.current.postMessage({
      type: 'od:workbench-section-highlight',
      nonce,
      sectionId: highlightTarget?.sectionId ?? '',
      title: highlightTarget?.title ?? '',
      keywords: highlightTarget?.keywords ?? [],
    });
  }, [nonce, highlightTarget]);

  const cancelPendingPlacement = useCallback(() => {
    if (placement.current) window.clearTimeout(placement.current.timer);
    placement.current = null;
  }, []);

  const load = useCallback(() => {
    channel.current?.close();
    channel.current = null;
    setReadyFrame(null);
    setPositions(null);
    cancelPendingPlacement();
    if (nonce) frame.current?.contentWindow?.postMessage({ type: 'od:workbench-pin-probe' }, '*');
  }, [cancelPendingPlacement, nonce]);

  useEffect(() => {
    function receiveGeometry(event: MessageEvent) {
      const data = event.data;
      if (data?.nonce !== nonce) return;
      if (data.type === 'od:fig-page' && snapshot.current && snapshot.current.request===data.request) {
        snapshot.current.finish(data);
        snapshot.current = null;
        return;
      }
      if (data?.type === 'od:workbench-pin-point' && placement.current?.request === data.request) {
        const current = placement.current;
        if (!current) return;
        window.clearTimeout(current.timer);
        placement.current = null;
        current.finish(readWorkbenchPinAnchor(data.anchor));
      }
      if (data?.type === 'od:workbench-dom-click') {
        onDomClickRef.current?.({
          sectionId: typeof data.sectionId === 'string' ? data.sectionId : '',
          heading: typeof data.heading === 'string' ? data.heading : '',
          text: typeof data.text === 'string' ? data.text : '',
        });
        return;
      }
      if (data?.type !== 'od:workbench-pin-positions' || !Array.isArray(data.positions)) return;
      const values = new Map<string, Point>();
      for (const point of data.positions.slice(0, 500)) {
        if (typeof point?.id === 'string' && validCoordinate(point.x) && validCoordinate(point.y)) {
          values.set(point.id, { x: point.x, y: point.y });
        }
      }
      setPositions({ frameKey, values });
    }
    function connect(event: MessageEvent) {
      if (!nonce || event.source !== frame.current?.contentWindow || event.origin !== 'null'
        || event.data?.type !== 'od:workbench-pin-ready' || event.data.nonce !== nonce || event.ports.length !== 1) return;
      const requested = event.ports[0]!;
      channel.current?.close();
      requested.onmessage = (message) => {
        if (channel.current === requested) receiveGeometry(message);
      };
      channel.current = requested;
      setReadyFrame(nonce);
      setConnection((value) => value + 1);
      sync();
    }
    window.addEventListener('message', connect);
    load();
    return () => {
      window.removeEventListener('message', connect);
      cancelPendingPlacement();
      channel.current?.close();
      channel.current = null;
    };
  }, [cancelPendingPlacement, frameKey, load, nonce, sync]);

  function place(point: Point, finish: (anchor?: WorkbenchPinAnchorDto) => void) {
    const target = channel.current;
    if (!target || !nonce) {
      finish();
      return;
    }
    if (placement.current) return;
    const request = ++serial.current;
    const timer = window.setTimeout(() => {
      placement.current = null;
      finish();
    }, 1800);
    placement.current = { request, finish, timer };
    target.postMessage({ type: 'od:workbench-pin-place', nonce, request, ...point });
  }

  function pointFor(pin: PinGeometry): Point | undefined {
    if (nonce && readyFrame !== nonce) return undefined;
    if (!anchorFor(pin)) return { x: pin.xPct, y: pin.yPct };
    return positions && positions.frameKey === frameKey ? positions.values.get(pin.id) : undefined;
  }

  return { capture, project, connection, frame, frameUrl: frameKey, load, place, pointFor, cancelPendingPlacement, ready: nonce !== null && readyFrame === nonce };
}
