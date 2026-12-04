import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '@open-design/components';
import {
  buildProjectOutline,
  outlineItemMatches,
  outlineOpsToWrites,
  type AnnotationPageCounts,
  type OutlineEntry,
  type OutlineItem,
  type OutlineOp,
  type OutlineSectionId,
  type RequirementsPageLinkState,
} from '@open-design/contracts';
import { useT } from '../../i18n';
import type { Dict } from '../../i18n/types';
import type { ProjectFile } from '../../types';
import type { ProjectOutlineState } from '../../providers/project-outline';
import { RemixIcon } from '../RemixIcon';
import styles from './ProjectOutlineView.module.css';

/**
 * Design Files → 大纲: the project's files by purpose (requirements, pages,
 * flow, sketches, documents, attachments …), with the curation kept in the
 * project (`.od-outline/`, written through `POST /api/projects/:id/outline`).
 * Rows are the panel's own file rows (open, rename, delete, menu), so the
 * outline adds grouping, order, pin and archive without a second file UI.
 */

const SECTION_LABEL: Record<OutlineSectionId, keyof Dict> = {
  requirements: 'outline.section.requirements',
  pages: 'outline.section.pages',
  flows: 'outline.section.flows',
  sketches: 'outline.section.sketches',
  documents: 'outline.section.documents',
  attachments: 'outline.section.attachments',
  assets: 'outline.section.assets',
  other: 'outline.section.other',
  archive: 'outline.section.archive',
  system: 'outline.section.system',
};

/** Sections that start folded; their header says how many files are inside. */
const COLLAPSED_BY_DEFAULT: ReadonlySet<OutlineSectionId> = new Set(['attachments', 'archive']);
/** Sections whose order a person sets (the others follow file names). */
const ORDERABLE: ReadonlySet<OutlineSectionId> = new Set(['requirements', 'pages', 'flows', 'sketches', 'documents', 'other']);

export interface ProjectOutlineViewProps {
  files: readonly ProjectFile[];
  /** Curation and derived facts; null = no curation here (a teammate's line: grouped by purpose, read-only). */
  outline: ProjectOutlineState | null;
  viewerOnly: boolean;
  /** The panel's own file row (open / rename / menu). */
  renderRow: (file: ProjectFile, label: string) => ReactNode;
  /** The panel's image card (attachments drawer). */
  renderImage: (file: ProjectFile) => ReactNode;
  onShowInFiles: (path: string) => void;
  onOpenFlow?: () => void;
}

function curationOf(items: readonly OutlineItem[]): Map<string, OutlineEntry> {
  const out = new Map<string, OutlineEntry>();
  for (const i of items) {
    if (!i.pinned && !i.archived && i.rank === null && !i.title && !i.group && !i.note && !i.feature) continue;
    out.set(i.path, { path: i.path, pinned: i.pinned, archived: i.archived, rank: i.rank, title: i.title, group: i.group, note: i.note, feature: i.feature });
  }
  return out;
}

type FocusTarget = { path: string; control: 'item' | 'up' | 'down' };

export function ProjectOutlineView({ files, outline, viewerOnly, renderRow, renderImage, onShowInFiles, onOpenFlow }: ProjectOutlineViewProps) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [open, setOpen] = useState<Partial<Record<OutlineSectionId, boolean>>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState<{ section: OutlineSectionId; path: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Curation shown before the daemon answers (ops are queued, never dropped).
  const [optimistic, setOptimistic] = useState<Map<string, OutlineEntry> | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const pendingOps = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusAfter = useRef<FocusTarget | null>(null);

  const served = outline?.outline ?? null;
  const writable = !viewerOnly && outline !== null && served !== null && served.writable;
  const listed = useMemo(() => new Set(files.filter((f) => f.type !== 'dir').map((f) => f.name)), [files]);
  const curation = useMemo(() => optimistic ?? curationOf(served?.items ?? []), [optimistic, served]);
  // Built locally from the live listing so a new file shows up before the next outline read.
  const built = useMemo(() => {
    const pageLinks = new Map<string, RequirementsPageLinkState>();
    const annotations = new Map<string, Omit<AnnotationPageCounts, 'filePath'>>();
    for (const i of served?.items ?? []) {
      if (i.requirementsLink) pageLinks.set(i.path, i.requirementsLink);
      // The served counts already went through the shared aggregate; re-fold them as one bucket each.
      if (i.openAnnotations > 0) annotations.set(i.path, { open: i.openAnnotations - i.annotationsNeedingReview, sent: 0, needsReview: i.annotationsNeedingReview, failed: 0, resolved: 0, verified: 0 });
    }
    return buildProjectOutline(files.filter((f) => f.type !== 'dir'), curation, { pageLinks, annotations });
  }, [files, served, curation]);
  const byPath = useMemo(() => new Map(built.items.map((i) => [i.path, i])), [built]);
  const fileByPath = useMemo(() => new Map(files.map((f) => [f.name, f])), [files]);

  // Keyboard and button moves keep focus on the moved row's control.
  useEffect(() => {
    const target = focusAfter.current;
    if (!target || !rootRef.current) return;
    focusAfter.current = null;
    const find = (id: string) => Array.from(rootRef.current!.querySelectorAll<HTMLElement>('[data-testid]')).find((node) => node.dataset.testid === id);
    const el = find(target.control === 'item' ? `outline-item-${target.path}` : `outline-${target.control}-${target.path}`);
    // A move button that became disabled (the row reached an end) hands focus to the row.
    if (el && !(el as HTMLButtonElement).disabled) el.focus();
    else find(`outline-item-${target.path}`)?.focus();
  });

  const apply = (ops: OutlineOp[]) => {
    if (!outline || !writable) return;
    try {
      const { next } = outlineOpsToWrites(curation, ops, { listed, t: Date.now(), i: 'pending0' });
      setOptimistic(next);
    } catch { /* the daemon decides; its answer replaces this */ }
    pendingOps.current += 1;
    queue.current = queue.current.then(async () => {
      try {
        await outline.apply(ops);
        setFailure(null);
      } catch (err) {
        setFailure(t('outline.saveFailed', { message: err instanceof Error ? err.message : String(err) }));
      } finally {
        pendingOps.current -= 1;
        if (pendingOps.current === 0) setOptimistic(null);
      }
    });
  };

  /** Pinned items always lead a section: a move across that boundary is refused with a hint. */
  const crossesPinned = (order: string[], from: number, to: number): boolean => {
    const moving = byPath.get(order[from]!);
    const neighbour = byPath.get(order[to]!);
    return Boolean(moving && neighbour && moving.pinned !== neighbour.pinned);
  };

  const reorder = (section: OutlineSectionId, order: string[], path: string, to: number, focus: FocusTarget['control']) => {
    const from = order.indexOf(path);
    if (from < 0 || to < 0 || to >= order.length || from === to) return;
    if (crossesPinned(order, from, to)) { setFailure(t('outline.pinnedFirst')); return; }
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, path);
    focusAfter.current = { path, control: focus };
    apply([{ op: 'reorder', section, paths: next }]);
  };

  const q = query.trim();
  const matches = (item: OutlineItem): boolean => outlineItemMatches(item, q) || item.children.some((c) => { const child = byPath.get(c); return child ? outlineItemMatches(child, q) : false; });

  const requirementsChip = (() => {
    const r = served?.requirements;
    if (!r) return null;
    const label = r.status === 'none' ? t('outline.reqNone') : r.status === 'draft' ? t('outline.reqDraft')
      : r.status === 'in-review' ? t('outline.reqInReview') : t('outline.reqConfirmed', { version: r.current ?? 0 });
    return <span className={styles.chip} data-tone={r.status === 'confirmed' ? 'ok' : r.status === 'none' ? 'muted' : 'warn'} data-testid="outline-requirements-status">
      {label}{r.pending !== null && r.status !== 'none' ? ` · ${t('outline.reqPending', { version: r.pending })}` : ''}
    </span>;
  })();

  const renderItem = (item: OutlineItem, section: OutlineSectionId, order: string[], depth: number): ReactNode => {
    const file = fileByPath.get(item.path);
    if (!file) return null;
    const index = order.indexOf(item.path);
    const orderable = writable && depth === 0 && ORDERABLE.has(section) && !q;
    const childOpen = expanded.has(item.path) || q.length > 0;
    const upBlocked = index > 0 && crossesPinned(order, index, index - 1);
    const downBlocked = index < order.length - 1 && crossesPinned(order, index, index + 1);
    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
      if (!orderable || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      e.stopPropagation();
      reorder(section, order, item.path, index + (e.key === 'ArrowUp' ? -1 : 1), 'item');
    };
    const dragProps = orderable ? {
      draggable: true,
      onDragStart: (e: DragEvent<HTMLDivElement>) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-od-outline', item.path); setDragging({ section, path: item.path }); },
      onDragEnd: () => setDragging(null),
      onDragOver: (e: DragEvent<HTMLDivElement>) => { if (dragging?.section === section) e.preventDefault(); },
      onDrop: (e: DragEvent<HTMLDivElement>) => {
        if (!dragging || dragging.section !== section) return;
        e.preventDefault();
        reorder(section, order, dragging.path, index, 'item');
        setDragging(null);
      },
    } : {};
    return <div key={item.path} className={styles.item} data-depth={depth} data-testid={`outline-item-${item.path}`} tabIndex={orderable ? 0 : undefined}
      aria-keyshortcuts={orderable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      data-dragging={dragging?.path === item.path ? 'true' : undefined} onKeyDown={onKeyDown} {...dragProps}>
      <div className={styles.itemRow}>
        {orderable ? <span className={styles.handle} title={t('outline.dragHandle')} aria-hidden><RemixIcon name="draggable" size={14} /></span> : null}
        <div className={styles.rowBody}>{renderRow(file, item.title ?? item.name)}</div>
        <div className={styles.chips}>
          {item.pinned ? <span className={styles.chip} data-tone="muted">{t('outline.pinned')}</span> : null}
          {item.requirementsLink === 'stale' ? <span className={styles.chip} data-tone="warn" data-testid={`outline-stale-${item.path}`}>{t('outline.stale')}</span> : null}
          {item.requirementsLink === 'draft-based' ? <span className={styles.chip} data-tone="muted">{t('outline.draftBased')}</span> : null}
          {/* The two chips add up to the unresolved total: open ones, then those waiting for review. */}
          {item.openAnnotations - item.annotationsNeedingReview > 0 ? <span className={styles.chip} data-tone="warn" data-testid={`outline-annotations-${item.path}`}>{t('outline.annotations', { count: item.openAnnotations - item.annotationsNeedingReview })}</span> : null}
          {item.annotationsNeedingReview > 0 ? <span className={styles.chip} data-tone="warn" data-testid={`outline-needs-review-${item.path}`}>{t('outline.needsReview', { count: item.annotationsNeedingReview })}</span> : null}
          {item.group ? <span className={styles.chip} data-tone="muted">{item.group}</span> : null}
        </div>
        <div className={styles.actions}>
          {writable && depth === 0 && section !== 'system' ? <>
            <Button variant="ghost" size="icon" aria-label={t(item.pinned ? 'outline.unpin' : 'outline.pin')} title={t(item.pinned ? 'outline.unpin' : 'outline.pin')}
              aria-pressed={item.pinned} data-testid={`outline-pin-${item.path}`}
              onClick={() => apply([{ op: 'pin', path: item.path, value: !item.pinned }])}><RemixIcon name={item.pinned ? 'pushpin-fill' : 'pushpin-line'} size={14} /></Button>
            <Button variant="ghost" size="icon" aria-label={t(item.archived ? 'outline.unarchive' : 'outline.archive')} title={t(item.archived ? 'outline.unarchive' : 'outline.archive')}
              data-testid={`outline-archive-${item.path}`}
              onClick={() => apply([{ op: 'archive', path: item.path, value: !item.archived }])}><RemixIcon name={item.archived ? 'inbox-unarchive-line' : 'inbox-archive-line'} size={14} /></Button>
          </> : null}
          {orderable ? <>
            <Button variant="ghost" size="icon" aria-label={t('outline.moveUp')} title={upBlocked ? t('outline.pinnedFirst') : t('outline.moveUp')} data-testid={`outline-up-${item.path}`}
              disabled={index <= 0 || upBlocked} onClick={() => reorder(section, order, item.path, index - 1, 'up')}><RemixIcon name="arrow-up-line" size={14} /></Button>
            <Button variant="ghost" size="icon" aria-label={t('outline.moveDown')} title={downBlocked ? t('outline.pinnedFirst') : t('outline.moveDown')} data-testid={`outline-down-${item.path}`}
              disabled={index >= order.length - 1 || downBlocked} onClick={() => reorder(section, order, item.path, index + 1, 'down')}><RemixIcon name="arrow-down-line" size={14} /></Button>
          </> : null}
          <Button variant="ghost" size="icon" aria-label={t('outline.showInFiles')} title={t('outline.showInFiles')} data-testid={`outline-reveal-${item.path}`}
            onClick={() => onShowInFiles(item.path)}><RemixIcon name="folder-open-line" size={14} /></Button>
        </div>
      </div>
      {item.children.length > 0 ? <div className={styles.children}>
        <button type="button" className={styles.childToggle} aria-expanded={childOpen} data-testid={`outline-children-${item.path}`}
          onClick={() => setExpanded((prev) => { const next = new Set(prev); if (next.has(item.path)) next.delete(item.path); else next.add(item.path); return next; })}>
          <RemixIcon name={childOpen ? 'arrow-down-s-line' : 'arrow-right-s-line'} size={14} />
          {t('outline.children', { count: item.children.length })}
        </button>
        {childOpen ? item.children.map((c) => { const child = byPath.get(c); return child ? renderItem(child, section, item.children, depth + 1) : null; }) : null}
      </div> : null}
    </div>;
  };

  const sections = built.sections.filter((s) => s.items.length > 0 && (s.id !== 'system' || showSystem));
  const systemCount = built.sections.find((s) => s.id === 'system')?.items.length ?? 0;
  let shown = 0;
  return <div className={styles.outline} data-testid="project-outline" ref={rootRef}>
    <div className={styles.toolbar}>
      <input type="search" className={styles.search} value={query} placeholder={t('outline.search')} aria-label={t('outline.search')}
        data-testid="outline-search" onChange={(e) => setQuery(e.target.value)} />
      {systemCount > 0 ? <Button variant="ghost" size="sm" aria-pressed={showSystem} data-testid="outline-toggle-system" onClick={() => setShowSystem((v) => !v)}>
        {t(showSystem ? 'outline.hideSystem' : 'outline.showSystem')} · {systemCount}
      </Button> : null}
    </div>
    {outline === null ? <p className={styles.note} data-testid="outline-line-view">{t('outline.lineView')}</p> : null}
    {outline && outline.status === 'loading' && !served ? <p className={styles.note} role="status" data-testid="outline-loading">{t('outline.loading')}</p> : null}
    {outline && outline.status === 'error' ? <div className={styles.error} role="alert" data-testid="outline-load-failed">
      <span>{t('outline.loadFailed')}</span>
      <Button variant="ghost" size="sm" data-testid="outline-retry" onClick={() => outline.retry()}>{t('outline.retry')}</Button>
    </div> : null}
    {served && !served.writable && !viewerOnly ? <p className={styles.note}>{t('outline.readOnly')}</p> : null}
    {failure ? <p className={styles.error} role="alert" data-testid="outline-save-failed">{failure}</p> : null}
    {sections.map((section) => {
      const visible = section.items.filter((p) => { const i = byPath.get(p); return i ? matches(i) : false; });
      if (visible.length === 0 && section.id !== 'flows') return null;
      shown += visible.length;
      const collapsible = COLLAPSED_BY_DEFAULT.has(section.id);
      const isOpen = q ? true : open[section.id] ?? !collapsible;
      const headingId = `outline-section-${section.id}`;
      return <section key={section.id} className={styles.section} aria-labelledby={headingId} data-testid={headingId}>
        <h3 className={styles.sectionTitle} id={headingId}>
          {collapsible ? <button type="button" className={styles.sectionToggle} aria-expanded={isOpen}
            onClick={() => setOpen((prev) => ({ ...prev, [section.id]: !isOpen }))}>
            <RemixIcon name={isOpen ? 'arrow-down-s-line' : 'arrow-right-s-line'} size={14} />
            {t(SECTION_LABEL[section.id])}
          </button> : t(SECTION_LABEL[section.id])}
          <span className={styles.count}>{section.items.length}</span>
          {section.id === 'requirements' ? requirementsChip : null}
        </h3>
        {section.id === 'archive' && isOpen ? <p className={styles.note}>{t('outline.archiveHint')}</p> : null}
        {section.id === 'flows' && onOpenFlow ? <Button variant="ghost" size="sm" data-testid="outline-open-flow" onClick={onOpenFlow}>{t('outline.openFlow')}</Button> : null}
        {isOpen && section.id === 'attachments' ? <div className={styles.thumbs}>
          {visible.map((p) => {
            const file = fileByPath.get(p);
            if (!file) return null;
            return <div key={p} className={styles.thumb} data-testid={`outline-item-${p}`}>{file.kind === 'image' ? renderImage(file) : renderRow(file, file.name)}</div>;
          })}
        </div> : null}
        {isOpen && section.id !== 'attachments' ? <div className={styles.items} role="list">
          {visible.map((p) => { const i = byPath.get(p); return i ? <div role="listitem" key={p}>{renderItem(i, section.id, section.items, 0)}</div> : null; })}
        </div> : null}
      </section>;
    })}
    {q && shown === 0 ? <p className={styles.note} data-testid="outline-empty">{t('outline.empty')}</p> : null}
  </div>;
}
