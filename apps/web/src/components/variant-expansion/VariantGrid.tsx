import { useEffect, useMemo, useRef, useState } from 'react';
import type { VariantAppliedMessage, VariantApplyMessage, VariantPlanResponse, VariantRef, VariantSpecCoverage, WorkspaceCollabContext } from '@open-design/contracts';
import { VARIANT_APPLIED_MESSAGE, VARIANT_APPLY_MESSAGE } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useT } from '../../i18n';
import { RemixIcon } from '../RemixIcon';
import { buildSrcdoc } from '../../runtime/srcdoc';
import { attachVariantSnapshots, checkVariant, expandVariants, promoteVariants } from '../../providers/variant-expansion';
import {
  badgeFromSummary,
  cellKey,
  summarizeVariantGrid,
  variantGridModel,
  variantShimState,
  variantSpecStateId,
  variantsForTab,
  type VariantCellBadge,
  type VariantCellStatus,
} from '../../runtime/variant-expansion/grid';
import styles from './VariantGrid.module.css';

export interface VariantGridProps {
  projectId: string;
  file: string;
  /** The page's current HTML (the same source the single-page preview renders). */
  source: string;
  /** `<base>` the preview uses so the page's relative assets resolve. */
  baseHref: string;
  plan: VariantPlanResponse;
  /** Variants to show; defaults to `plan.variants` (a group's subset when grouped). */
  variants?: VariantRef[];
  /** Which of `plan.groups` is shown, when the plan overflowed into groups. */
  group?: number;
  onGroup?: (index: number) => void;
  hasDesignSystem: boolean;
  workspaceContext: WorkspaceCollabContext | null;
  /** Absolute URL of the page with `?od-state=<state>` for "open this state". */
  openStateHref: (state: string) => string;
  /** Promotion writes the page; absent in read-only viewers. */
  canPromote: boolean;
  onPromoted?: (states: string[]) => void;
  /** Pages in an imported folder are never rewritten: "generate" builds copies instead. */
  importedFolder?: boolean;
  /** The agent run that builds a state has started (V2). */
  onGenerateStarted?: (state: string, runId: string, conversationId: string) => void;
  /** V3: how far the requirement spec's states are covered by this page; drives the bar chip and "screenshot into the spec". */
  specCoverage?: VariantSpecCoverage | null;
  /** Called when a cell's conformance count changes, for the H1 side panel. */
  onBadge?: (state: string, badge: VariantCellBadge) => void;
}

const MAX_MOUNTED = 12;

/**
 * The page rendered once per variant. Each cell is a sandboxed srcDoc frame
 * carrying the dormant variant bridge; after load the host posts the
 * variant's DOM ops, the bridge replies with what changed and the resulting
 * DOM, which goes to `/variants/check` for the H1 badge.
 */
export function VariantGrid({ projectId, file, source, baseHref, plan, variants = plan.variants, group = 0, onGroup, hasDesignSystem, workspaceContext, openStateHref, canPromote, onPromoted, importedFolder = false, onGenerateStarted, specCoverage = null, onBadge }: VariantGridProps) {
  const t = useT();
  const model = useMemo(() => variantGridModel(plan, variants), [plan, variants]);
  const [tab, setTab] = useState<string | null>(model.tabs[0]?.id ?? null);
  useEffect(() => { setTab(model.tabs[0]?.id ?? null); }, [model]);
  const visible = useMemo(() => variantsForTab(model, variants, tab), [model, variants, tab]);
  const [status, setStatus] = useState<Map<string, VariantCellStatus>>(new Map());
  const [badges, setBadges] = useState<Map<string, VariantCellBadge>>(new Map());
  const [promoted, setPromoted] = useState<Set<string>>(new Set());
  const [generating, setGenerating] = useState<Set<string>>(new Set());
  const [attached, setAttached] = useState<Set<string>>(new Set());
  const [messages, setMessages] = useState<Map<string, string>>(new Map());
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const summary = summarizeVariantGrid(variants, status, badges);

  // One listener for every cell: replies are matched by the frame that sent them.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as Partial<VariantAppliedMessage> | null;
      if (!data || data.type !== VARIANT_APPLIED_MESSAGE || typeof data.state !== 'string') return;
      const state = data.state;
      const frame = frames.current.get(state);
      if (!frame || event.source !== frame.contentWindow) return;
      const next: VariantCellStatus = data.changed === false && (data.applied ?? 0) > 0
        ? { kind: 'no-reaction' }
        : { kind: 'applied', changed: data.changed !== false, failed: data.failed?.length ?? 0 };
      setStatus((current) => new Map(current).set(state, next));
      if (hasDesignSystem && typeof data.html === 'string') {
        setBadges((current) => new Map(current).set(state, { kind: 'checking' }));
        void checkVariant(projectId, file, { state, html: data.html }, workspaceContext).then((result) => {
          const badge = badgeFromSummary(result?.report?.summary ?? null);
          setBadges((current) => new Map(current).set(state, badge));
          onBadge?.(state, badge);
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [projectId, file, hasDesignSystem, workspaceContext, onBadge]);

  const pageStateOf = (variant: VariantRef) => variantShimState(plan, variant);
  const srcDocFor = (variant: VariantRef) => {
    const pageState = pageStateOf(variant);
    return buildSrcdoc(source, { baseHref, freezeMotion: true, previewFocusGuard: true, ...(pageState ? { variantState: pageState } : {}) });
  };

  const onFrameLoad = (variant: VariantRef, frame: HTMLIFrameElement) => {
    if (variant.apply === 'agent') { setStatus((current) => new Map(current).set(variant.state, { kind: 'needs-agent' })); return; }
    const message: VariantApplyMessage = { type: VARIANT_APPLY_MESSAGE, state: variant.state, ops: variant.ops ?? [], wantHtml: hasDesignSystem };
    try { frame.contentWindow?.postMessage(message, '*'); } catch { /* frame gone */ }
  };

  const promote = async (variant: VariantRef) => {
    const outcome = await promoteVariants(projectId, file, [{ state: variant.state, label: variant.label, axes: variant.axes, ops: variant.ops ?? [] }], workspaceContext);
    if (outcome.ok) {
      setPromoted((current) => new Set(current).add(variant.state));
      onPromoted?.(outcome.states.map((entry) => entry.state));
      return;
    }
    const key = outcome.code === 'busy' ? 'variants.cell.promoteBusy' : outcome.code === 'imported-folder' ? 'variants.cell.promoteImported' : 'variants.cell.promoteFailed';
    setMessages((current) => new Map(current).set(variant.state, t(key)));
  };

  // The agent path (V2): one run for this one state; a page in an imported
  // folder is never rewritten, so its states are built as copies.
  const generate = async (variant: VariantRef) => {
    setGenerating((current) => new Set(current).add(variant.state));
    const states = [{ state: variant.state, label: variant.label, axes: variant.axes }];
    let outcome = await expandVariants(projectId, file, { states, mode: importedFolder ? 'copy-page' : 'add-state' }, workspaceContext);
    // The daemon knows the project is an imported folder even when the viewer does not: take the copy form it asks for.
    if (!outcome.ok && outcome.code === 'imported-folder' && !importedFolder) outcome = await expandVariants(projectId, file, { states, mode: 'copy-page' }, workspaceContext);
    const key = outcome.ok ? 'variants.cell.generateStarted' : outcome.code === 'busy' ? 'variants.cell.generateBusy' : outcome.code === 'present' ? 'variants.cell.generatePresent' : outcome.code === 'imported-folder' ? 'variants.cell.generateImported' : 'variants.cell.generateFailed';
    setMessages((current) => new Map(current).set(variant.state, t(key)));
    if (!outcome.ok) setGenerating((current) => { const next = new Set(current); next.delete(variant.state); return next; });
    else onGenerateStarted?.(variant.state, outcome.runId, outcome.conversationId);
  };

  // V3: attach this cell's page state to its spec state as a screenshot
  // (the spec's own snapshot pipeline captures it). Only a state the page can
  // show by name is attachable: a page state, or a promoted variant.
  const snapshotIntoSpec = async (variant: VariantRef) => {
    const pageState = promoted.has(variant.state) ? variant.state : pageStateOf(variant);
    if (!pageState) return;
    const specStateId = variantSpecStateId(plan, variant);
    const outcome = await attachVariantSnapshots(projectId, file, [{ state: pageState, ...(specStateId ? { specStateId } : {}) }], null, workspaceContext);
    if (outcome.ok) setAttached((current) => new Set(current).add(variant.state));
    const key = outcome.ok ? 'variants.cell.snapshotAttached' : outcome.code === 'not-addressable' ? 'variants.cell.snapshotNotAddressable' : outcome.code === 'no-spec' ? 'variants.cell.snapshotNoSpec' : 'variants.cell.snapshotFailed';
    setMessages((current) => new Map(current).set(variant.state, t(key)));
  };
  const canSnapshotIntoSpec = (variant: VariantRef) => Boolean(specCoverage) && canPromote && (promoted.has(variant.state) || Boolean(pageStateOf(variant))) && Boolean(variantSpecStateId(plan, variant));

  let mounted = 0;
  const rows = model.rows.length > 0 ? model.rows : [{ id: '', label: '' }];
  const cols = model.cols.length > 0 ? model.cols : [{ id: '', label: '' }];

  return (
    <div className={styles.root} data-testid="variant-grid">
      <div className={styles.bar}>
        <span className={styles.summary} data-testid="variant-grid-summary">{t('variants.summary', { n: summary.total, issues: summary.issues, agent: summary.needsAgent })}</span>
        {specCoverage && specCoverage.total > 0 ? (
          <span className={specCoverage.missing.length > 0 ? `${styles.coverage} ${styles.coverageGap}` : styles.coverage} data-testid="variant-spec-coverage" title={specCoverage.missing.map((m) => m.label).join('、')}>
            <RemixIcon name={specCoverage.missing.length > 0 ? 'error-warning-line' : 'checkbox-circle-line'} size={12} />
            {t('variants.specCoverage', { covered: specCoverage.covered.length, total: specCoverage.total })}
            {specCoverage.missing.length > 0 ? ` · ${t('variants.specMissing', { states: specCoverage.missing.slice(0, 3).map((m) => m.label).join('、') })}` : ''}
          </span>
        ) : null}
        {plan.groups && plan.groups.length > 1 ? (
          <div className={styles.tabs} role="tablist" data-testid="variant-groups">
            {plan.groups.map((entry, index) => (
              <button key={entry.label} type="button" role="tab" aria-selected={index === group} className={index === group ? `${styles.tab} ${styles.tabOn}` : styles.tab} onClick={() => onGroup?.(index)}>{entry.label}</button>
            ))}
          </div>
        ) : null}
        {model.tabs.length > 0 ? (
          <div className={styles.tabs} role="tablist" aria-label={model.tabsAxis?.label}>
            {model.tabs.map((entry) => (
              <button key={entry.id} type="button" role="tab" aria-selected={tab === entry.id} className={tab === entry.id ? `${styles.tab} ${styles.tabOn}` : styles.tab} onClick={() => setTab(entry.id)}>{entry.label}</button>
            ))}
          </div>
        ) : null}
      </div>
      <div className={styles.scroll}>
        <table className={styles.table}>
          {model.cols.length > 0 ? (
            <thead>
              <tr>
                <th className={styles.corner} />
                {cols.map((col) => <th key={col.id} scope="col">{col.label}</th>)}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                {model.rows.length > 0 ? <th scope="row">{row.label}</th> : <th className={styles.corner} />}
                {cols.map((col) => {
                  const variant = visible.get(cellKey(row.id, col.id));
                  if (!variant) return <td key={col.id} className={styles.cell} />;
                  const mount = mounted < MAX_MOUNTED;
                  if (mount) mounted += 1;
                  const cellStatus = status.get(variant.state) ?? { kind: 'pending' as const };
                  const badge = badges.get(variant.state) ?? { kind: 'unknown' as const };
                  const corner = variant.apply === 'agent' || cellStatus.kind === 'needs-agent'
                    ? { text: t('variants.cell.needsAgent'), warn: true }
                    : cellStatus.kind === 'no-reaction'
                      ? { text: t('variants.cell.noReaction'), warn: true }
                      : variant.apply === 'od-state'
                        ? { text: t('variants.cell.pageState'), warn: false }
                        : cellStatus.kind === 'applied' ? { text: t('variants.cell.switched'), warn: false } : null;
                  return (
                    <td key={col.id} className={styles.cell} data-testid="variant-cell" data-state={variant.state} data-status={cellStatus.kind} data-badge={badge.kind}>
                      <div className={cellStatus.kind === 'no-reaction' ? `${styles.frameBox} ${styles.frameDim}` : styles.frameBox}>
                        {/* Keyed by variant: dom-apply variants share one srcDoc, so a reused element would never reload or reply. */}
                        {mount && variant.apply !== 'agent' ? (
                          <iframe
                            key={variant.state}
                            ref={(node) => { if (node) frames.current.set(variant.state, node); else frames.current.delete(variant.state); }}
                            title={variant.label}
                            srcDoc={srcDocFor(variant)}
                            sandbox="allow-scripts"
                            tabIndex={-1}
                            onLoad={(event) => onFrameLoad(variant, event.currentTarget)}
                          />
                        ) : null}
                        <div className={styles.cellHead}>
                          <span className={styles.cellLabel} title={variant.label}>{variant.label}</span>
                          {hasDesignSystem ? (
                            <span className={`${styles.badge} ${badge.kind === 'ok' ? styles.badgeOk : badge.kind === 'issues' ? styles.badgeIssues : styles.badgeUnknown}`} data-testid="variant-cell-badge" data-kind={badge.kind}>
                              <RemixIcon name={badge.kind === 'ok' ? 'checkbox-circle-line' : badge.kind === 'issues' ? 'error-warning-line' : 'question-line'} size={12} />
                              {badge.kind === 'issues' ? t('conformance.badge.issues', { count: badge.count }) : badge.kind === 'ok' ? t('conformance.badge.ok') : badge.kind === 'checking' ? t('variants.cell.checking') : t('conformance.badge.tooltip')}
                            </span>
                          ) : null}
                        </div>
                        {corner ? <span className={corner.warn ? `${styles.corner2} ${styles.cornerWarn}` : styles.corner2}>{corner.text}</span> : null}
                      </div>
                      <div className={styles.actions}>
                        {/* Addressable by URL only as a promoted variant or a bare page state; a DOM-only or mixed state the page never heard of would open as the default. */}
                        {promoted.has(variant.state) ? (
                          <a href={openStateHref(variant.state)} target="_blank" rel="noreferrer" data-testid="variant-cell-open">{t('variants.cell.open')}</a>
                        ) : variant.apply === 'od-state' && !variant.ops?.length && pageStateOf(variant) ? (
                          <a href={openStateHref(pageStateOf(variant)!)} target="_blank" rel="noreferrer" data-testid="variant-cell-open">{t('variants.cell.open')}</a>
                        ) : null}
                        {canPromote && variant.apply === 'dom' && cellStatus.kind !== 'no-reaction' ? (
                          <Button variant="subtle" size="sm" disabled={promoted.has(variant.state)} onClick={() => { void promote(variant); }} data-testid="variant-cell-promote">
                            {promoted.has(variant.state) ? t('variants.cell.promoted') : t('variants.cell.promote')}
                          </Button>
                        ) : null}
                        {canSnapshotIntoSpec(variant) ? (
                          <Button variant="subtle" size="sm" disabled={attached.has(variant.state)} onClick={() => { void snapshotIntoSpec(variant); }} data-testid="variant-cell-snapshot">
                            {attached.has(variant.state) ? t('variants.cell.snapshotAttachedShort') : t('variants.cell.snapshot')}
                          </Button>
                        ) : null}
                        {canPromote && (variant.apply === 'agent' || cellStatus.kind === 'no-reaction') ? (
                          <Button variant="subtle" size="sm" disabled={generating.has(variant.state)} onClick={() => { void generate(variant); }} data-testid="variant-cell-generate">
                            {generating.has(variant.state) ? t('variants.cell.generating') : t('variants.cell.generate')}
                          </Button>
                        ) : null}
                      </div>
                      {messages.get(variant.state) ? <p className={styles.msg} role="status">{messages.get(variant.state)}</p> : null}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
