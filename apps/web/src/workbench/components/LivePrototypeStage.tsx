import { useEffect, useState, type MouseEvent } from 'react';
import { fetchProjectPreviewBaseHref } from '../../providers/registry';
import type { LayerPinAnnotation, PrototypeScreen, WorkbenchLocale } from '../types';

interface LivePrototypeStageProps {
  screen: PrototypeScreen | null;
  locale: WorkbenchLocale;
  pins: LayerPinAnnotation[];
  placing: boolean;
  activePinId: string | null;
  onTogglePinPlacement: () => void;
  onPlacePin: (xPct: number, yPct: number) => void;
  onSelectPin: (pin: LayerPinAnnotation) => void;
}

export function LivePrototypeStage({
  screen, locale, pins, placing, activePinId, onTogglePinPlacement, onPlacePin, onSelectPin,
}: LivePrototypeStageProps) {
  const [result, setResult] = useState<{ projectId: string; file: string; url: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const file = screen?.id;
  const projectId = screen?.projectId;
  const current = result?.projectId === projectId && result?.file === file ? result : null;
  const isZh = locale === 'zh';

  useEffect(() => {
    if (!file || !projectId) return;
    let currentRequest = true;
    void fetchProjectPreviewBaseHref(projectId, file).then((scope) => {
      if (!currentRequest) return;
      const filename = file.split('/').at(-1)!;
      setResult({ projectId, file, url: scope ? new URL(encodeURIComponent(filename), scope.href).href : null });
    });
    return () => { currentRequest = false; };
  }, [attempt, file, projectId]);

  function place(event: MouseEvent<HTMLButtonElement>) {
    if (event.detail === 0) {
      onPlacePin(50, 50);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    onPlacePin(((event.clientX - rect.left) / rect.width) * 100, ((event.clientY - rect.top) / rect.height) * 100);
  }

  if (!screen) {
    return <p role="status" className="wb-live-prototype-status">{isZh ? '项目中没有可预览的 HTML 页面。' : 'This project has no HTML pages to preview.'}</p>;
  }

  return (
    <section className="wb-live-prototype">
      <div className="wb-live-prototype-toolbar">
        <strong>{screen.name[locale]}</strong>
        <button type="button" className="wb-btn wb-btn-sm" disabled={!current?.url} aria-pressed={placing}
          onClick={onTogglePinPlacement}>
          {placing ? (isZh ? '取消放置' : 'Cancel placement') : (isZh ? '放置图钉' : 'Place a pin')}
        </button>
      </div>
      {!current?.url ? (
        <div className="wb-live-prototype-status" aria-live="polite">
          {current ? (isZh ? '无法打开项目预览。' : 'The preview could not be opened.') : (isZh ? '正在加载项目预览…' : 'Loading preview…')}
          {current ? <button type="button" className="wb-btn wb-btn-sm" onClick={() => setAttempt((value) => value + 1)}>{isZh ? '重试' : 'Retry'}</button> : null}
        </div>
      ) : (
        <div className="wb-live-prototype-canvas">
          <iframe title={screen.name[locale]} src={current.url} sandbox="allow-scripts" referrerPolicy="no-referrer" />
          {placing ? <button className="wb-live-prototype-placement" type="button" onClick={place}
            aria-label={isZh ? '在此处放置图钉' : 'Place the pin here'} /> : null}
          {pins.filter((pin) => pin.screenId === screen.id).map((pin) => (
            <button
              key={pin.id}
              type="button"
              className="wb-live-prototype-pin"
              aria-label={`${isZh ? '图钉' : 'Pin'} #${pin.pinNumber}`}
              aria-pressed={activePinId === pin.id}
              title={pin.body}
              onClick={() => onSelectPin(pin)}
              style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}>
              {pin.pinNumber}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
