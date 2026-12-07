import { useEffect, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { Button } from '@open-design/components';
import { fetchProjectPreviewBaseHref } from '../../providers/registry';
import type { LayerPinAnnotation, PrototypeScreen, WorkbenchLocale } from '../types';

interface PrototypeAnnotations {
  scopeKey: string;
  pins: LayerPinAnnotation[];
  placing: boolean;
  activePinId: string | null;
  onTogglePinPlacement: () => void;
  onPlacePin: (xPct: number, yPct: number) => void;
  onSelectPin: (pin: LayerPinAnnotation) => void;
  onClosePin: () => void;
  onReplyPin: (pinId: string, message: string) => Promise<boolean>;
  onToggleResolvePin: (pinId: string) => void | Promise<boolean>;
}

interface LivePrototypeStageProps {
  screen: PrototypeScreen | null;
  locale: WorkbenchLocale;
  pagePicker?: ReactNode;
  annotations?: PrototypeAnnotations;
  aligning?: boolean;
  onAlign?: () => void;
}

interface LivePinThreadProps {
  pin: LayerPinAnnotation;
  locale: WorkbenchLocale;
  onClose: PrototypeAnnotations['onClosePin'];
  onReply: PrototypeAnnotations['onReplyPin'];
  onToggleResolve: PrototypeAnnotations['onToggleResolvePin'];
}

function LivePinThread({ pin, locale, onClose, onReply, onToggleResolve }: LivePinThreadProps) {
  const isZh = locale === 'zh';
  const [reply, setReply] = useState('');
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reply.trim() || pending) return;
    setPending(true);
    try {
      if (await onReply(pin.id, reply.trim())) setReply('');
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      data-testid="wb-pin-thread-popover"
      role="dialog"
      aria-label={`#${pin.pinNumber} ${pin.layerLabel[locale]}`}
      className={[
        'wb-pin-popover', 'wb-pin-popover--thread',
        pin.xPct > 50 ? 'wb-pin-popover--flip-x' : '',
        pin.yPct > 50 ? 'wb-pin-popover--flip-y' : '',
      ].filter(Boolean).join(' ')}
      style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
      onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}
    >
      <div className="wb-pin-popover-head">
        <strong className="wb-pin-popover-layer">#{pin.pinNumber} · {pin.layerLabel[locale]}</strong>
        <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" onClick={onClose}>
          {isZh ? '关闭' : 'Close'}
        </button>
      </div>
      <span className="wb-pin-popover-meta">{pin.author} · {pin.createdAt}</span>
      <p className="wb-pin-popover-body">{pin.body}</p>
      {(pin.replies ?? []).length > 0 && (
        <ul className="wb-live-pin-replies">
          {pin.replies?.map((item) => (
            <li key={item.id}>
              <span className="wb-pin-popover-meta">{item.author} · {item.createdAt}</span>
              <p className="wb-pin-popover-body">{item.body}</p>
            </li>
          ))}
        </ul>
      )}
      <form className="wb-live-pin-form" onSubmit={(event) => void submit(event)}>
        <textarea
          className="wb-pin-popover-input"
          aria-label={isZh ? '图钉回复' : 'Pin reply'}
          rows={2}
          disabled={pending}
          value={reply}
          onChange={(event) => setReply(event.target.value)}
        />
        <div className="wb-pin-popover-actions">
          <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" disabled={pending}
            onClick={() => void onToggleResolve(pin.id)}>
            {pin.resolved ? (isZh ? '重新打开' : 'Reopen') : (isZh ? '标记已解决' : 'Resolve')}
          </button>
          <button type="submit" className="wb-btn-primary wb-btn-sm" disabled={pending || !reply.trim()}>
            {isZh ? '发送回复' : 'Send reply'}
          </button>
        </div>
      </form>
    </div>
  );
}

export function LivePrototypeStage({ screen, locale, pagePicker, annotations, aligning = false, onAlign }: LivePrototypeStageProps) {
  const [result, setResult] = useState<{ projectId: string; file: string; mtime: number | undefined; url: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const file = screen?.id;
  const projectId = screen?.projectId;
  const mtime = screen?.previewMtime;
  const current = result?.projectId === projectId && result?.file === file && result?.mtime === mtime ? result : null;
  const placing = annotations?.placing ?? false;
  const screenPins = annotations?.pins.filter((pin) => pin.screenId === file) ?? [];
  const activePin = placing ? null : screenPins.find((pin) => pin.id === annotations?.activePinId);
  const isZh = locale === 'zh';

  useEffect(() => {
    if (!file || !projectId) return;
    let currentRequest = true;
    void fetchProjectPreviewBaseHref(projectId, file).then((scope) => {
      if (!currentRequest) return;
      const filename = file.split('/').at(-1)!;
      const url = scope ? new URL(encodeURIComponent(filename), scope.href) : null;
      if (url && mtime !== undefined) url.searchParams.set('v', String(mtime));
      setResult({ projectId, file, mtime, url: url?.href ?? null });
    });
    return () => { currentRequest = false; };
  }, [attempt, file, mtime, projectId]);

  function place(event: MouseEvent<HTMLButtonElement>) {
    if (!annotations) return;
    if (event.detail === 0) {
      annotations.onPlacePin(50, 50);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    annotations.onPlacePin(((event.clientX - rect.left) / rect.width) * 100, ((event.clientY - rect.top) / rect.height) * 100);
  }

  if (!screen) {
    return <p role="status" className="wb-live-prototype-status">{isZh ? '项目中没有可预览的 HTML 页面。' : 'This project has no HTML pages to preview.'}</p>;
  }

  return (
    <section className="wb-live-prototype">
      <div className="wb-live-prototype-toolbar">
        {pagePicker ?? <strong>{screen.name[locale]}</strong>}
        {(annotations || onAlign) && (
          <div className="wb-header-actions">
            {onAlign && <Button size="sm" variant="secondary" disabled={aligning || !current?.url} onClick={onAlign}>
              {aligning ? (isZh ? '正在对齐…' : 'Aligning…') : (isZh ? '对齐需求' : 'Align')}
            </Button>}
            {annotations && (
              <button type="button" className="wb-btn wb-btn-sm" disabled={!current?.url} aria-pressed={placing}
                onClick={annotations.onTogglePinPlacement}>
                {placing ? (isZh ? '取消放置' : 'Cancel placement') : (isZh ? '放置图钉' : 'Place a pin')}
              </button>
            )}
          </div>
        )}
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
          {screenPins.map((pin) => (
            <button
              key={pin.id}
              type="button"
              className={`wb-live-prototype-pin${pin.resolved ? ' wb-pin--resolved' : ''}`}
              aria-label={`${isZh ? '图钉' : 'Pin'} #${pin.pinNumber}`}
              aria-expanded={activePin?.id === pin.id}
              title={pin.body}
              onClick={() => annotations?.onSelectPin(pin)}
              style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}>
              {pin.pinNumber}
            </button>
          ))}
          {activePin && annotations ? (
            <LivePinThread key={`${annotations.scopeKey}/${activePin.id}`} pin={activePin} locale={locale} onClose={annotations.onClosePin}
              onReply={annotations.onReplyPin} onToggleResolve={annotations.onToggleResolvePin} />
          ) : null}
        </div>
      )}
    </section>
  );
}
