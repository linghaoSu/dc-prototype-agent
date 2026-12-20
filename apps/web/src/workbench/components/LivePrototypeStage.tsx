import { useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { Button } from '@open-design/components';
import type { WorkbenchPinAnchorDto } from '@open-design/contracts';
import { fetchProjectPreviewBaseHref } from '../../providers/registry';
import type { LayerPinAnnotation, PrototypeScreen, WorkbenchLocale } from '../types';
import {
  useWorkbenchPinGeometry,
  type PrototypeDomClickInfo,
  type PrototypeSectionHighlightTarget,
} from '../use-workbench-pin-geometry';
import { PageDesign, type PageDesignOptions } from './PageDesign';
import { WorkbenchDropdown } from './WorkbenchDropdown';

interface PendingPinOverlay {
  screenId: string;
  layerLabel: { zh: string; en: string };
  xPct: number;
  yPct: number;
}

interface PrototypeAnnotations {
  scopeKey: string;
  pins: LayerPinAnnotation[];
  placing: boolean;
  activePinId: string | null;
  pendingPin?: PendingPinOverlay | null;
  onSavePendingPin?: (body: string) => void | Promise<boolean>;
  onCancelPendingPin?: () => void;
  onTogglePinPlacement: () => void;
  onPlacePin: (xPct: number, yPct: number, anchor: WorkbenchPinAnchorDto) => void;
  onSelectPin: (pin: LayerPinAnnotation) => void;
  onClosePin: () => void;
  onReplyPin: (pinId: string, message: string) => Promise<boolean>;
  onToggleResolvePin: (pinId: string) => void | Promise<boolean>;
  onDeletePin?: (pinId: string) => void | Promise<boolean>;
  onFixPinWithAi?: (pin: LayerPinAnnotation) => void;
}

interface LivePrototypeStageProps {
  design?: PageDesignOptions;

  screen: PrototypeScreen | null;
  locale: WorkbenchLocale;
  pagePicker?: ReactNode;
  annotations?: PrototypeAnnotations;
  highlightTarget?: PrototypeSectionHighlightTarget | null;
  onSelectPrototypeRegion?: (info: PrototypeDomClickInfo) => void;
  aligning?: boolean;
  onAlign?: () => void;
  onShare?: () => void;
}

const PIN_KEY_STEPS: Record<string, [number, number]> = {
  ArrowUp: [0, -5], ArrowDown: [0, 5], ArrowLeft: [-5, 0], ArrowRight: [5, 0],
};

const PREVIEW_DIMENSIONS = {
  desktop: { width: 1280, height: 800 },
  wide1440: { width: 1440, height: 900 },
  wide1920: { width: 1920, height: 1080 },
  mobile: { width: 390, height: 844 },
};
type PreviewViewport = 'fit' | keyof typeof PREVIEW_DIMENSIONS;

interface LivePendingPinPopoverProps {
  pendingPin: PendingPinOverlay;
  locale: WorkbenchLocale;
  onSave: (body: string) => void | Promise<boolean>;
  onCancel: () => void;
}

export function LivePendingPinPopover({ pendingPin, locale, onSave, onCancel }: LivePendingPinPopoverProps) {
  const isZh = locale === 'zh';
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = body.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const ok = await onSave(trimmed);
      if (ok !== false) setBody('');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      data-testid="wb-pending-pin-popover"
      role="dialog"
      aria-label={isZh ? '添加画布批注' : 'Add canvas pin note'}
      className={[
        'wb-pin-popover',
        'wb-pin-popover--pending',
        pendingPin.xPct > 58 ? 'wb-pin-popover--flip-x' : '',
        pendingPin.yPct > 64 ? 'wb-pin-popover--flip-y' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ left: `${pendingPin.xPct}%`, top: `${pendingPin.yPct}%` }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <div className="wb-pin-popover-head">
        <strong className="wb-pin-popover-layer">
          {pendingPin.layerLabel[locale]} ({Math.round(pendingPin.xPct)}%, {Math.round(pendingPin.yPct)}%)
        </strong>
        <button type="button" className="wb-btn wb-btn-sm" onClick={onCancel} aria-label={isZh ? '关闭' : 'Close'}>
          ×
        </button>
      </div>
      <form className="wb-pin-popover-form" onSubmit={(e) => void submit(e)}>
        <textarea
          className="wb-input wb-pin-popover-textarea"
          rows={3}
          autoFocus
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={isZh ? '输入针对该原型层级的修改批注…' : 'Write feedback for this prototype layer...'}
        />
        <div className="wb-pin-popover-actions">
          <button type="button" className="wb-btn wb-btn-sm" onClick={onCancel} disabled={saving}>
            {isZh ? '取消' : 'Cancel'}
          </button>
          <button type="submit" className="wb-btn wb-btn-sm wb-btn-primary" disabled={saving || !body.trim()}>
            {saving ? (isZh ? '保存中…' : 'Saving…') : isZh ? '保存标点' : 'Save Pin'}
          </button>
        </div>
      </form>
    </div>
  );
}

interface LivePinThreadProps {
  pin: LayerPinAnnotation;
  locale: WorkbenchLocale;
  onClose: PrototypeAnnotations['onClosePin'];
  onReply: PrototypeAnnotations['onReplyPin'];
  onToggleResolve: PrototypeAnnotations['onToggleResolvePin'];
  onDelete?: PrototypeAnnotations['onDeletePin'];
  onFixWithAi?: PrototypeAnnotations['onFixPinWithAi'];
}

function LivePinThread({ pin, locale, onClose, onReply, onToggleResolve, onDelete, onFixWithAi }: LivePinThreadProps) {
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
          {onFixWithAi && (
            <button
              type="button"
              className="wb-btn wb-btn--xs wb-btn-brand"
              disabled={pending}
              onClick={() => {
                onFixWithAi(pin);
                onClose();
              }}
            >
              {isZh ? '✨ 让 AI 按此修改' : '✨ Fix with AI'}
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className="wb-btn wb-btn--ghost wb-btn--xs"
              disabled={pending}
              onClick={() => void onDelete(pin.id)}
            >
              {isZh ? '删除' : 'Delete'}
            </button>
          )}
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

export function LivePrototypeStage({
  design,
  screen,
  locale,
  pagePicker,
  annotations,
  highlightTarget = null,
  onSelectPrototypeRegion,
  aligning = false,
  onAlign,
  onShare,
}: LivePrototypeStageProps) {
  const [result, setResult] = useState<{ projectId: string; file: string; mtime: number | undefined; attempt: number; url: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [viewport, setViewport] = useState<PreviewViewport>('fit');
  const [previewWidth, setPreviewWidth] = useState(0);
  const [keyboardPoint, setKeyboardPoint] = useState({ x: 50, y: 50 });
  const [placementError, setPlacementError] = useState(false);
  const previewArea = useRef<HTMLDivElement>(null);
  const placementControl = useRef<HTMLButtonElement>(null);
  const placementToggle = useRef<HTMLButtonElement>(null);
  const file = screen?.id;
  const projectId = screen?.projectId;
  const mtime = screen?.previewMtime;
  const current = result?.projectId === projectId && result?.file === file
    && result?.mtime === mtime && result?.attempt === attempt ? result : null;
  const hasPreview = Boolean(current?.url);
  const dimensions = viewport === 'fit' ? null : PREVIEW_DIMENSIONS[viewport];
  const scale = dimensions && previewWidth > 0 ? Math.min(1, previewWidth / dimensions.width) : 1;
  const placing = annotations?.placing ?? false;
  const screenPins = annotations?.pins.filter((pin) => pin.screenId === file) ?? [];
  const geometry = useWorkbenchPinGeometry(current?.url ?? null, screenPins, annotations?.scopeKey ?? null, {
    highlightTarget,
    ...(onSelectPrototypeRegion ? { onDomClick: onSelectPrototypeRegion } : {}),
  });
  const cancelPendingPlacement = geometry.cancelPendingPlacement;
  const selectedPin = placing ? null : screenPins.find((pin) => pin.id === annotations?.activePinId);
  const activePoint = selectedPin ? geometry.pointFor(selectedPin) : undefined;
  const activePin = selectedPin && activePoint ? { ...selectedPin, xPct: activePoint.x, yPct: activePoint.y } : null;
  const isZh = locale === 'zh';

  useEffect(() => {
    const area = previewArea.current;
    if (!hasPreview || !area) return;
    const measure = () => setPreviewWidth(area.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setPreviewWidth(entry.contentRect.width);
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [hasPreview]);

  useEffect(() => {
    if (!placing) {
      cancelPendingPlacement();
      return;
    }
    if (geometry.ready) placementControl.current?.focus({ preventScroll: true });
  }, [cancelPendingPlacement, geometry.ready, placing]);

  useEffect(() => {
    if (!file || !projectId) return;
    let currentRequest = true;
    void fetchProjectPreviewBaseHref(projectId, file).then((scope) => {
      if (!currentRequest) return;
      const filename = file.split('/').at(-1)!;
      const url = scope ? new URL(encodeURIComponent(filename), scope.href) : null;
      if (url && mtime !== undefined) url.searchParams.set('v', String(mtime));
      setResult({ projectId, file, mtime, attempt, url: url?.href ?? null });
    });
    return () => { currentRequest = false; };
  }, [attempt, file, mtime, projectId]);

  function place(event: MouseEvent<HTMLButtonElement>) {
    if (!annotations || !geometry.ready) return;
    let point = keyboardPoint;
    if (event.detail !== 0) {
      const rect = geometry.frame.current?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return;
      point = {
        x: ((event.clientX - rect.left) / rect.width) * 100,
        y: ((event.clientY - rect.top) / rect.height) * 100,
      };
    }
    setPlacementError(false);
    geometry.place(point, (anchor) => {
      if (anchor) annotations.onPlacePin(point.x, point.y, anchor);
      else setPlacementError(true);
    });
  }

  if (!screen) {
    return <p role="status" className="wb-live-prototype-status">{isZh ? '项目中没有可预览的 HTML 页面。' : 'This project has no HTML pages to preview.'}</p>;
  }

  return (
    <section className="wb-live-prototype">
      <div className="wb-live-prototype-toolbar">
        {pagePicker ?? <strong>{screen.name[locale]}</strong>}
        <div className="wb-header-actions wb-live-prototype-actions">
          {design && <PageDesign key={JSON.stringify([screen.projectId,design.requirement,screen.id])}
        isZh={isZh} options={design} file={screen.id} projectId={screen.projectId} geometry={geometry} />}
          <WorkbenchDropdown
            ariaLabel={isZh ? '预览尺寸' : 'Preview size'}
            value={viewport}
            options={[
              { value: 'fit', label: isZh ? '自适应' : 'Fit' },
              { value: 'desktop', label: isZh ? '桌面 1280 × 800' : 'Desktop 1280 × 800' },
              { value: 'wide1440', label: isZh ? '宽屏 1440 × 900' : 'Wide 1440 × 900' },
              { value: 'wide1920', label: isZh ? '超宽 1920 × 1080' : 'Full HD 1920 × 1080' },
              { value: 'mobile', label: isZh ? '手机 390 × 844' : 'Mobile 390 × 844' },
            ]}
            onChange={(value) => {
              if (
                value === 'fit' ||
                value === 'desktop' ||
                value === 'wide1440' ||
                value === 'wide1920' ||
                value === 'mobile'
              ) {
                setViewport(value);
              }
            }}
            size="sm"
            disabled={placing}
          />
          <Button size="sm" variant="secondary" disabled={!hasPreview || placing} onClick={() => setAttempt((value) => value + 1)}>
            {isZh ? '重新加载预览' : 'Reload preview'}
          </Button>
          {onShare && <Button size="sm" variant="secondary" disabled={!current?.url} onClick={onShare}>
            {isZh ? '分享原型' : 'Share prototype'}
          </Button>}
          {onAlign && <Button size="sm" variant="secondary" disabled={aligning || !current?.url} onClick={onAlign}>
            {aligning ? (isZh ? '正在对齐…' : 'Aligning…') : (isZh ? '对齐需求' : 'Align')}
          </Button>}
          {annotations && (
            <button ref={placementToggle} type="button" className="wb-btn wb-btn-sm" disabled={!geometry.ready && !placing} aria-pressed={placing}
              onClick={() => {
                geometry.cancelPendingPlacement();
                setKeyboardPoint({ x: 50, y: 50 });
                setPlacementError(false);
                annotations.onTogglePinPlacement();
              }}>
              {placing ? (isZh ? '取消放置' : 'Cancel placement') : (isZh ? '放置图钉' : 'Place a pin')}
            </button>
          )}
        </div>
      </div>
      {!current?.url ? (
        <div className="wb-live-prototype-status" aria-live="polite">
          {current ? (isZh ? '无法打开项目预览。' : 'The preview could not be opened.') : (isZh ? '正在加载项目预览…' : 'Loading preview…')}
          {current ? <button type="button" className="wb-btn wb-btn-sm" onClick={() => setAttempt((value) => value + 1)}>{isZh ? '重试' : 'Retry'}</button> : null}
        </div>
      ) : (
        <div ref={previewArea} className="wb-live-prototype-viewport">
          <div
            className={dimensions ? 'wb-live-prototype-frame-size is-preset' : 'wb-live-prototype-frame-size'}
            style={dimensions ? { width: dimensions.width * scale, height: dimensions.height * scale } : undefined}
          >
            <div className="wb-live-prototype-canvas"
              style={dimensions ? { ...dimensions, transform: `scale(${scale})` } : undefined}>
              <iframe ref={geometry.frame} onLoad={geometry.load} title={screen.name[locale]}
                src={geometry.frameUrl ?? undefined} sandbox="allow-scripts" referrerPolicy="no-referrer" />
              {placing ? <button ref={placementControl} className="wb-live-prototype-placement" type="button" onClick={place}
                disabled={!geometry.ready}
                onKeyDown={(event) => {
                  const step = PIN_KEY_STEPS[event.key];
                  if (!step && event.key !== 'Escape') return;
                  event.preventDefault();
                  if (event.key === 'Escape') {
                    geometry.cancelPendingPlacement();
                    annotations?.onTogglePinPlacement();
                    placementToggle.current?.focus();
                  } else if (step) {
                    const [dx = 0, dy = 0] = step;
                    const bound = (value: number) => Math.max(5, Math.min(95, value));
                    setKeyboardPoint((point) => ({ x: bound(point.x + dx), y: bound(point.y + dy) }));
                  }
                }}
                aria-label={isZh ? '在此处放置图钉' : 'Place the pin here'}
                aria-describedby="wb-placement-help">
                  <span className="wb-live-prototype-reticle" aria-hidden="true"
                    style={{ left: `${keyboardPoint.x}%`, top: `${keyboardPoint.y}%` }}>+</span>
              </button> : null}
              {screenPins.flatMap((pin) => {
                const point = geometry.pointFor(pin);
                if (!point) return [];
                return [
                <button
                  key={pin.id}
                  type="button"
                  className={`wb-live-prototype-pin${pin.resolved ? ' wb-pin--resolved' : ''}`}
                  aria-label={`${isZh ? '图钉' : 'Pin'} #${pin.pinNumber}`}
                  aria-expanded={activePin?.id === pin.id}
                  title={pin.body}
                  onClick={() => annotations?.onSelectPin(pin)}
                  style={{ left: `${point.x}%`, top: `${point.y}%` }}>
                  {pin.pinNumber}
                </button>];
              })}
              {activePin && annotations ? (
                <LivePinThread key={`${annotations.scopeKey}/${activePin.id}`} pin={activePin} locale={locale} onClose={annotations.onClosePin}
                  onReply={annotations.onReplyPin} onToggleResolve={annotations.onToggleResolvePin} onDelete={annotations.onDeletePin}
                  onFixWithAi={annotations.onFixPinWithAi} />
              ) : null}
              {annotations?.pendingPin &&
              annotations.pendingPin.screenId === screen.id &&
              annotations.onSavePendingPin &&
              annotations.onCancelPendingPin ? (
                <>
                  <span
                    className="wb-live-prototype-pin wb-live-prototype-pin--draft"
                    aria-hidden="true"
                    style={{ left: `${annotations.pendingPin.xPct}%`, top: `${annotations.pendingPin.yPct}%` }}
                  >
                    +
                  </span>
                  <LivePendingPinPopover
                    key={`${annotations.scopeKey}/pending/${annotations.pendingPin.xPct}/${annotations.pendingPin.yPct}`}
                    pendingPin={annotations.pendingPin}
                    locale={locale}
                    onSave={annotations.onSavePendingPin}
                    onCancel={annotations.onCancelPendingPin}
                  />
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}
      {placing && <p id="wb-placement-help" role="status" className="wb-muted">{placementError
        ? (isZh ? '该位置暂不可用，请在预览加载后选择页面内容。' : 'This position is unavailable. Choose page content after the preview loads.')
        : (isZh ? '点击页面，或用方向键移动标记后按 Enter 放置。' : 'Click the page, or move the marker with arrow keys and press Enter.')}</p>}
    </section>
  );
}
