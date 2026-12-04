// F13e §6.4 — before/after compare of one page between two versions (or a
// version and the current files). Both sides load through srcDoc with the
// read-only compare bridge; the host classifies `[data-od-id]` blocks and
// draws the overlays itself, above the iframes, where artifact CSS cannot
// hide them. Block-level only, no pixel diff. B17: a renamed page loads its
// old name on the before side; a file that is not a page (stylesheet, script,
// data) is never fed to the HTML renderer — it opens a unified text diff, and
// the picker lists the pages it changes ("Changed (via styles.css)"); a page
// compare carries the same text diff collapsed underneath (F14f D-h).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectHistoryCompareResponse, ProjectVersionFileChange, WorkspaceCollabContext } from '@open-design/contracts';
import { Button, VisuallyHidden } from '@open-design/components';

import { useI18n } from '../i18n';
import { COMPARE_SCROLL_MESSAGE, injectCompareBridge, isCompareBridgeMessage, type CompareBridgeMessage } from '../lib/preview/compare-bridge';
import { compareProjectVersions, fetchProjectVersionFile } from '../providers/project-history';
import { fetchProjectPreviewBaseHref, projectRawUrl } from '../providers/registry';
import { historyFrameBaseHref, mintHistoryPreviewScopeRoot } from '../runtime/history/version-preview-base';
import { diffOutlines, type OutlineChange, type OutlineDiffState, type OutlineNode } from '../runtime/history/dom-outline-diff';
import { buildSrcdoc } from '../runtime/srcdoc';
import { Icon } from './Icon';
import { formatVersionWhen } from './ProjectHistoryPanel';
import { TextDiffView } from './TextDiffView';
import styles from './VersionCompareView.module.css';

export interface VersionCompareViewProps {
  projectId: string;
  from: string;
  to: string;
  initialPath?: string | null;
  /** B17: the name `initialPath` had on the `from` side (a renamed page); the compare's own rename entry is used otherwise. */
  beforePath?: string | null;
  workspaceContext?: WorkspaceCollabContext | null;
  onClose?: () => void;
  /** F14g: hosted inside a ClashResolver row — hides the title/page select; the host owns the path. */
  embedded?: boolean;
  /** F14g S3: a third pane rendered from `ref` (the staging version) on the same scroll bus; overlays before→extra. */
  extraPane?: { ref: string; label: string } | null;
  /** B18: the host's list selects the page (the review page) — hide the page select, keep the rest of the toolbar. */
  hidePathPicker?: boolean;
  /** F14g: side labels for embedded use (Team version / Your work). */
  sideLabels?: { before: string; after: string } | null;
  /** Test seams. */
  compare?: typeof compareProjectVersions;
  fetchVersionFile?: typeof fetchProjectVersionFile;
  fetchWorkingFile?: (projectId: string, path: string) => Promise<string>;
  /** Test seam: mints the scoped preview base the frames load subresources through. */
  mintPreviewScope?: typeof fetchProjectPreviewBaseHref;
}

type Side = 'before' | 'after' | 'extra';

const PAGE_RE = /\.html?$/iu;
const TEXT_KINDS: ReadonlySet<string> = new Set(['html', 'text', 'code']);
const TEXT_EXT_RE = /\.(?:html?|css|m?js|cjs|jsx|tsx?|json|md|markdown|txt|svg|xml|ya?ml|csv|toml)$/iu;

export function isPagePath(p: string): boolean {
  return PAGE_RE.test(p);
}

/** Whether a changed file can be shown as a text diff: by its compare kind, else by extension (svg is text either way). */
export function isTextFile(p: string, kind?: string): boolean {
  if (/\.svg$/iu.test(p)) return true;
  if (kind) return TEXT_KINDS.has(kind);
  return TEXT_EXT_RE.test(p);
}

async function defaultFetchWorkingFile(projectId: string, path: string): Promise<string> {
  const resp = await fetch(projectRawUrl(projectId, path), { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.text();
}

export function VersionCompareView(props: VersionCompareViewProps) {
  const { projectId, from, to, initialPath = null, beforePath: initialBeforePath = null, workspaceContext, onClose, embedded = false, hidePathPicker = false, extraPane = null, sideLabels = null } = props;
  const compare = props.compare ?? compareProjectVersions;
  const fetchVersionFile = props.fetchVersionFile ?? fetchProjectVersionFile;
  const fetchWorkingFile = props.fetchWorkingFile ?? defaultFetchWorkingFile;
  const mintScope = props.mintPreviewScope ?? fetchProjectPreviewBaseHref;
  const { t } = useI18n();
  const [result, setResult] = useState<ProjectHistoryCompareResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState<string | null>(initialPath);
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [highlight, setHighlight] = useState(true);
  const [docs, setDocs] = useState<Record<Side, string | null>>({ before: null, after: null, extra: null });
  // Raw contents for the text diff; `undefined` while loading, `null` when the side has no such file.
  const [texts, setTexts] = useState<{ before: string | null | undefined; after: string | null | undefined }>({ before: undefined, after: undefined });
  const [outlines, setOutlines] = useState<Record<Side, OutlineNode[] | null>>({ before: null, after: null, extra: null });
  const [scroll, setScroll] = useState<Record<Side, number>>({ before: 0, after: 0, extra: 0 });
  const [focusIdx, setFocusIdx] = useState(0);
  const beforeRef = useRef<HTMLIFrameElement | null>(null);
  const afterRef = useRef<HTMLIFrameElement | null>(null);
  const extraRef = useRef<HTMLIFrameElement | null>(null);
  const extraRefId = extraPane?.ref ?? null;

  useEffect(() => {
    let cancelled = false;
    compare(projectId, from, to, workspaceContext)
      .then((r) => {
        if (cancelled) return;
        setResult(r);
        const pages = r.files.filter((f) => f.kind === 'html');
        if (!path) setPath(pages.find((f) => f.status !== 'deleted')?.path ?? pages[0]?.path ?? r.files.find((f) => f.status !== 'deleted')?.path ?? null);
      })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
  }, [compare, projectId, from, to, workspaceContext]); // eslint-disable-line react-hooks/exhaustive-deps

  const readSide = useCallback(async (ref: string, filePath: string): Promise<string | null> => {
    try {
      return ref === 'working' ? await fetchWorkingFile(projectId, filePath) : await fetchVersionFile(projectId, ref, filePath, workspaceContext);
    } catch {
      return null;
    }
  }, [fetchVersionFile, fetchWorkingFile, projectId, workspaceContext]);

  const renderSide = useCallback((side: Side, ref: string, filePath: string, source: string | null, scopeBase: string | null): string | null => {
    if (source === null) return null;
    const baseHref = historyFrameBaseHref(projectId, ref, filePath, scopeBase);
    return injectCompareBridge(buildSrcdoc(source, { baseHref, previewFocusGuard: true }), side);
  }, [projectId]);

  const changeFor = useCallback((p: string): ProjectVersionFileChange | undefined => result?.files.find((f) => f.path === p), [result]);
  /** The name `p` had on the `from` side: the caller's hint for its initial path, else the compare's rename entry. */
  const beforeNameOf = useCallback((p: string): string => {
    if (p === initialPath && initialBeforePath) return initialBeforePath;
    const c = changeFor(p);
    return c?.status === 'renamed' && c.from ? c.from : p;
  }, [changeFor, initialPath, initialBeforePath]);
  const ready = result !== null || error !== null;
  const pathIsPage = path ? isPagePath(path) : false;
  const pathIsText = path ? isTextFile(path, changeFor(path)?.kind) : false;

  useEffect(() => {
    if (!path || !ready) return;
    let cancelled = false;
    setOutlines({ before: null, after: null, extra: null });
    setDocs({ before: null, after: null, extra: null });
    setTexts({ before: undefined, after: undefined });
    setFocusIdx(0);
    const beforeName = beforeNameOf(path);
    void (async () => {
      if (!isPagePath(path)) {
        // Never rendered: a stylesheet or script fed to the HTML renderer shows its source as a page.
        if (!isTextFile(path, changeFor(path)?.kind)) { if (!cancelled) setTexts({ before: null, after: null }); return; }
        const [before, after] = await Promise.all([readSide(from, beforeName), readSide(to, path)]);
        if (!cancelled) setTexts({ before, after });
        return;
      }
      // Minting needs a file that exists now; a page deleted since falls back to the project entry.
      // The scope reads exactly the versions shown here; `working` is the
      // project's current files, which every scope already covers.
      const refs = [from, to, extraRefId].filter((ref): ref is string => typeof ref === 'string');
      const scopeBase = await mintHistoryPreviewScopeRoot(mintScope, projectId, path, workspaceContext, refs);
      const [beforeSrc, afterSrc, extraSrc] = await Promise.all([
        readSide(from, beforeName),
        readSide(to, path),
        extraRefId ? readSide(extraRefId, path) : Promise.resolve(null),
      ]);
      if (cancelled) return;
      setTexts({ before: beforeSrc, after: afterSrc });
      setDocs({
        before: renderSide('before', from, beforeName, beforeSrc, scopeBase),
        after: renderSide('after', to, path, afterSrc, scopeBase),
        extra: extraRefId ? renderSide('extra', extraRefId, path, extraSrc, scopeBase) : null,
      });
    })();
    return () => { cancelled = true; };
  }, [readSide, renderSide, beforeNameOf, changeFor, ready, mintScope, projectId, workspaceContext, from, to, path, extraRefId]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const data: unknown = ev.data;
      if (!isCompareBridgeMessage(data)) return;
      const msg = data as CompareBridgeMessage;
      const side: Side | null = ev.source === beforeRef.current?.contentWindow ? 'before' : ev.source === afterRef.current?.contentWindow ? 'after' : ev.source === extraRef.current?.contentWindow ? 'extra' : null;
      if (!side) return;
      setOutlines((prev) => ({ ...prev, [side]: msg.nodes }));
      setScroll((prev) => ({ ...prev, [side]: msg.scrollY }));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // F14g S3: with a third pane the overlays compare team → combined (before → extra).
  const diffTarget: Side = extraRefId ? 'extra' : 'after';
  const diff: OutlineDiffState | null = useMemo(() => {
    const target = outlines[diffTarget];
    if (!outlines.before || !target) return null;
    return diffOutlines(outlines.before, target);
  }, [outlines, diffTarget]);
  const changes: OutlineChange[] = diff && diff.state !== 'degraded' ? diff.changes : [];
  const degraded = diff?.state === 'degraded';
  const mostChanged = diff?.state === 'mostChanged';

  const scrollBoth = (y: number) => {
    for (const ref of [beforeRef, afterRef, extraRef]) ref.current?.contentWindow?.postMessage({ type: COMPARE_SCROLL_MESSAGE, scrollY: Math.max(0, y) }, '*');
  };
  const focusChange = (idx: number) => {
    setFocusIdx(idx);
    const c = changes[idx]!;
    const rect = (c.after ?? c.before)!.rect;
    scrollBoth(rect.y - 40);
  };
  const step = (delta: number) => {
    if (changes.length === 0) return;
    focusChange((focusIdx + delta + changes.length) % changes.length);
  };
  // #87: the style chip walks the style changes only, from the one after the focused change.
  const styleCount = changes.filter((c) => c.kind === 'style').length;
  const stepStyle = () => {
    for (let i = 1; i <= changes.length; i += 1) {
      const idx = (focusIdx + i) % changes.length;
      if (changes[idx]!.kind === 'style') { focusChange(idx); return; }
    }
  };

  const loaded = docs.before !== null || docs.after !== null;
  // Once either side loaded, a side still without a document is a page that
  // did not exist in that version (added later, or deleted since).
  const missingSide = (side: Side): boolean => docs[side] === null;
  const files: ProjectVersionFileChange[] = result?.files ?? [];
  const pages: ProjectVersionFileChange[] = files.filter((f) => f.kind === 'html');
  // B17: pages a changed stylesheet/script/image affects, under that file; each page listed once.
  const picker = useMemo(() => {
    const listed = new Set(pages.map((f) => f.path));
    const via: Array<{ file: string; pages: string[] }> = [];
    for (const f of files) {
      if (f.kind === 'html' || !f.affectsPages?.length) continue;
      const fresh = f.affectsPages.filter((p) => !listed.has(p));
      for (const p of fresh) listed.add(p);
      if (fresh.length > 0) via.push({ file: f.path, pages: fresh });
    }
    const others = files.filter((f) => f.kind !== 'html' && f.status !== 'deleted').map((f) => f.path);
    for (const o of others) listed.add(o);
    return { via, others, extra: path && !listed.has(path) ? path : null };
  }, [files, pages, path]);
  const hasPicker = pages.length > 0 || picker.via.length > 0 || picker.others.length > 0;
  const sideLabel = (s: ProjectHistoryCompareResponse['from']) => ('working' in s ? t('projectHistory.current') : `${formatVersionWhen(s.createdAt)} · ${s.title}`);

  const renderOverlays = (side: Side) => {
    if (!highlight || degraded || mostChanged) return null;
    if (side !== 'before' && side !== diffTarget) return null;
    const offset = scroll[side];
    return (
      <div className={styles.overlays} aria-hidden="true">
        {changes.map((c, i) => {
          const node = side === 'before' ? c.before : c.after;
          if (!node) return null;
          const r = node.rect;
          return <div key={`${c.odId}-${side}`} className={`${styles.overlay}${i === focusIdx ? ` ${styles.focused}` : ''}`} data-kind={c.kind} style={{ left: r.x, top: r.y - offset, width: r.width, height: r.height }} />;
        })}
      </div>
    );
  };

  const paneLabel = (side: Side): string =>
    side === 'extra' ? extraPane?.label ?? '' : side === 'before' ? sideLabels?.before ?? t('projectHistory.before') : sideLabels?.after ?? t('projectHistory.after');

  return (
    <section className={styles.view} aria-label={t('projectHistory.compareTitle')} data-testid="version-compare-view" data-embedded={embedded ? 'true' : 'false'}>
      <div className={styles.toolbar}>
        {embedded ? null : <h3>{t('projectHistory.compareTitle')}{result ? ` · ${sideLabel(result.from)} → ${sideLabel(result.to)}` : ''}</h3>}
        {!embedded && !hidePathPicker && hasPicker ? (
          <select className={styles.select} aria-label={t('projectHistory.changedPages')} value={path ?? ''} onChange={(ev) => setPath(ev.target.value)}>
            {picker.extra ? <option value={picker.extra}>{picker.extra}</option> : null}
            {pages.map((f) => <option key={f.path} value={f.path}>{f.path}</option>)}
            {picker.via.map((g) => (
              <optgroup key={`via:${g.file}`} label={t('projectHistory.changedVia', { file: g.file })}>
                {g.pages.map((p) => <option key={`via:${g.file}:${p}`} value={p}>{p}</option>)}
              </optgroup>
            ))}
            {picker.others.length > 0 ? (
              <optgroup label={t('projectHistory.otherFiles')}>
                {picker.others.map((p) => <option key={`file:${p}`} value={p}>{p}</option>)}
              </optgroup>
            ) : null}
          </select>
        ) : null}
        {pathIsPage || !path ? (<>
        <span className={styles.segment} role="group" aria-label={t('projectHistory.viewport')}>
          <Button variant="ghost" size="sm" aria-pressed={device === 'desktop'} onClick={() => setDevice('desktop')}>{t('projectHistory.desktop')}</Button>
          <Button variant="ghost" size="sm" aria-pressed={device === 'mobile'} onClick={() => setDevice('mobile')}>{t('projectHistory.mobile')}</Button>
        </span>
        <Button variant="ghost" size="sm" aria-pressed={highlight} disabled={degraded} title={degraded ? t('projectHistory.sideBySideOnly') : undefined} onClick={() => setHighlight((h) => !h)}>
          {degraded ? t('projectHistory.sideBySideOnly') : t('projectHistory.highlightChanges')}
        </Button>
        </>) : null}
        <span className={styles.count} data-testid="version-compare-count" aria-live="polite">
          {mostChanged ? t('projectHistory.mostChanged') : diff && !degraded ? t('projectHistory.regionsChanged', { count: changes.length }) : ''}
          {changes.length > 0 && !mostChanged ? (
            <>
              <Button variant="ghost" size="icon" aria-label={t('projectHistory.previousChange')} onClick={() => step(-1)}><Icon name="chevron-left" size={14} /></Button>
              <Button variant="ghost" size="icon" aria-label={t('projectHistory.nextChange')} onClick={() => step(1)}><Icon name="chevron-right" size={14} /></Button>
            </>
          ) : null}
        </span>
        {onClose ? <Button variant="ghost" size="icon" aria-label={t('projectHistory.close')} onClick={onClose}><Icon name="close" size={16} /></Button> : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {path && !pathIsPage ? (
        <div className={styles.textOnly}>
          <TextDiffView before={texts.before} after={texts.after} defaultOpen notText={!pathIsText} />
        </div>
      ) : (<>
      <div className={styles.panes} data-device={device} data-panes={extraRefId ? 3 : 2}>
        {([...(['before', 'after'] as const), ...(extraRefId ? (['extra'] as const) : [])] as Side[]).map((side) => (
          <div key={side} className={styles.pane}>
            <span className={styles.paneLabel}>{paneLabel(side)}</span>
            <div className={styles.frameWrap}>
              {docs[side] !== null ? (
                <iframe
                  ref={side === 'before' ? beforeRef : side === 'after' ? afterRef : extraRef}
                  className={styles.frame}
                  title={paneLabel(side) || t('projectHistory.compareTitle')}
                  sandbox="allow-scripts allow-downloads"
                  srcDoc={docs[side] ?? ''}
                  data-testid={`version-compare-${side}`}
                />
              ) : loaded && missingSide(side) ? (
                <p className={styles.missing} data-testid={`version-compare-${side}-missing`}>
                  {t(side === 'before' ? 'projectHistory.pageAddedLater' : 'projectHistory.pageNotInVersion')}
                </p>
              ) : <VisuallyHidden>{t('common.loading')}</VisuallyHidden>}
              {renderOverlays(side)}
            </div>
          </div>
        ))}
      </div>
      {embedded ? null : (
        <div className={styles.footer}>
          <p className={styles.footerNote}>{t('projectHistory.highlightLimits')}</p>
          {styleCount > 0 && highlight && !mostChanged ? (
            <div className={styles.legend}>
              <Button variant="ghost" size="sm" data-testid="version-compare-style-count" onClick={stepStyle}>
                <span className={styles.swatch} data-kind="style" aria-hidden="true" />
                {t('projectHistory.styleChanges', { count: styleCount })}
              </Button>
            </div>
          ) : null}
          {path ? <TextDiffView before={texts.before} after={texts.after} /> : null}
        </div>
      )}
      </>)}
    </section>
  );
}
