/**
 * H4 — the document viewer's read of the requirement spec and its outdated
 * report. One hook, one abortable fetch pair; `refresh()` re-reads both. The
 * spec is read first (404 → "missing", with the legacy-document hint), then
 * the report, whose failure degrades the panel to "no status" rather than
 * hiding the tree.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpecOutdatedReport, WorkspaceCollabContext } from '@open-design/contracts';

import type { SpecSectionsPanelState } from '../components/spec/SpecSectionsPanel';
import { fetchProjectSpec, fetchSpecOutdated } from '../providers/project-spec';
import { outdatedCountFromReport } from './project-spec';

const REPORT_ATTEMPTS = 3;
const REPORT_RETRY_MS = 350;

export interface UseProjectSpecOptions {
  enabled: boolean;
  /** Bump to re-read (file list changes, `history-changed`, `spec-outdated-changed`). */
  refreshKey?: number | string;
  workspaceContext?: WorkspaceCollabContext | null;
}

export function useProjectSpec(projectId: string, options: UseProjectSpecOptions): { state: SpecSectionsPanelState; refresh: () => void; outdatedCount: number } {
  const { enabled, refreshKey, workspaceContext } = options;
  const [state, setState] = useState<SpecSectionsPanelState>({ status: 'loading' });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const latest = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const run = ++latest.current;
    const current = () => run === latest.current && !controller.signal.aborted;
    setState((previous) => (previous.status === 'ready' ? previous : { status: 'loading' }));
    void (async () => {
      try {
        const read = await fetchProjectSpec(projectId, { signal: controller.signal, workspaceContext });
        if (!current()) return;
        if (read.kind === 'missing') {
          setState({ status: 'missing', legacyHtml: read.legacyHtml });
          return;
        }
        // The report is recomputed on demand and shared with the entry badge's
        // read; a transient failure (two recomputations landing together) is
        // retried briefly, and a stale report for the same document is kept
        // over no report at all.
        let report: SpecOutdatedReport | null = null;
        let failed = false;
        for (let attempt = 0; attempt < REPORT_ATTEMPTS; attempt += 1) {
          try {
            report = await fetchSpecOutdated(projectId, { signal: controller.signal, workspaceContext });
            failed = false;
            break;
          } catch {
            failed = true;
            if (!current()) return;
            if (attempt + 1 < REPORT_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, REPORT_RETRY_MS * (attempt + 1)));
          }
        }
        if (!current()) return;
        const spec = read.spec;
        setState((previous) => {
          if (!failed) return { status: 'ready', spec, report };
          const kept = previous.status === 'ready' && previous.report?.specFingerprint === spec.fingerprint ? previous.report : null;
          return { status: 'ready', spec, report: kept, reportError: true };
        });
      } catch {
        if (!current()) return;
        setState({ status: 'error' });
      }
    })();
    return () => controller.abort();
  }, [enabled, projectId, refreshKey, tick, workspaceContext]);

  return { state, refresh, outdatedCount: state.status === 'ready' ? outdatedCountFromReport(state.report) : 0 };
}

/**
 * The document-mode entry's "N sections outdated" badge: one cheap report read
 * (the daemon caches it) whenever the spec exists or a run just ended.
 * `live` is the last `spec-outdated-changed` event, which wins until the next read.
 */
export function useSpecOutdatedCount(projectId: string, options: UseProjectSpecOptions & { live?: { count: number; at: number } | null }): number {
  const { enabled, refreshKey, workspaceContext, live } = options;
  const [fetched, setFetched] = useState<{ count: number; at: number } | null>(null);
  useEffect(() => {
    if (!enabled) { setFetched(null); return; }
    const controller = new AbortController();
    void fetchSpecOutdated(projectId, { signal: controller.signal, workspaceContext })
      .then((report) => { if (!controller.signal.aborted) setFetched({ count: outdatedCountFromReport(report), at: Date.now() }); })
      .catch(() => { if (!controller.signal.aborted) setFetched(null); });
    return () => controller.abort();
  }, [enabled, projectId, refreshKey, workspaceContext, live?.at]);
  if (!enabled) return 0;
  if (live && (!fetched || live.at >= fetched.at)) return live.count;
  return fetched?.count ?? 0;
}
