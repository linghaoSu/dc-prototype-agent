/**
 * H1 — the viewer's "spec check" side panel: the design-conformance report
 * for the open page, grouped by kind, each row revealing its element on the
 * preview. Wording comes from `runtime/design-conformance.ts` so nothing
 * here spells selectors or code words to designers.
 */

import { useMemo } from 'react';
import { Button } from '@open-design/components';
import type { ProjectFileConformanceResponse } from '@open-design/contracts';

import { useT } from '../i18n';
import {
  conformanceGroupLabel,
  conformanceRevealTarget,
  describeConformanceIssue,
  groupConformanceIssues,
  type ConformanceRevealTarget,
} from '../runtime/design-conformance';
import { RemixIcon } from './RemixIcon';
import styles from './DesignConformancePanel.module.css';

export type DesignConformancePanelState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; response: ProjectFileConformanceResponse };

export interface DesignConformancePanelProps {
  state: DesignConformancePanelState;
  /** Issue currently highlighted on the preview. */
  activeIssueId: string | null;
  /** The last reveal could not find its element on the page. */
  revealMissing: boolean;
  onReveal: (target: ConformanceRevealTarget | null) => void;
  onRetry: () => void;
  onClose: () => void;
  /** Opens a design-system preview page (component suggestions); absent → no link. */
  onOpenDesignSystemPage?: (path: string) => void;
}

export function DesignConformancePanel({
  state,
  activeIssueId,
  revealMissing,
  onReveal,
  onRetry,
  onClose,
  onOpenDesignSystemPage,
}: DesignConformancePanelProps) {
  const t = useT();
  const report = state.status === 'ready' ? state.response.report : null;
  const groups = useMemo(() => (report ? groupConformanceIssues(report.issues) : []), [report]);

  let body: JSX.Element;
  if (state.status === 'loading') {
    body = <p className={styles.note} role="status" aria-busy="true">{t('conformance.panel.loading')}</p>;
  } else if (state.status === 'error') {
    body = (
      <div className={styles.note} role="alert">
        <p>{t('conformance.panel.error')}</p>
        <Button size="sm" variant="secondary" onClick={onRetry}>{t('conformance.panel.retry')}</Button>
      </div>
    );
  } else if (!report) {
    const reason = state.response.reason;
    body = (
      <p className={styles.note}>
        {reason === 'no-design-system'
          ? t('conformance.panel.noDesignSystem')
          : reason === 'not-html'
            ? t('conformance.panel.notHtml')
            : t('conformance.panel.designSystemUnavailable')}
      </p>
    );
  } else {
    const { summary } = report;
    const libs = Object.entries(summary.coverage.components.byLib);
    body = (
      <>
        <div className={styles.summary} data-testid="conformance-summary">
          <p className={summary.issueCount === 0 ? styles.clean : styles.headline}>
            <RemixIcon name={summary.issueCount === 0 ? 'checkbox-circle-line' : 'error-warning-line'} size={14} />
            <span>
              {summary.issueCount === 0
                ? t('conformance.panel.clean')
                : t('conformance.panel.summary', { count: summary.issueCount, errors: summary.bySeverity.error })}
            </span>
          </p>
          <p className={styles.meta}>
            {t('conformance.panel.coverage', {
              tokenized: summary.coverage.declarations.tokenized,
              checked: summary.coverage.declarations.checked,
            })}
          </p>
          {summary.coverage.components.recognized > 0 ? (
            <p className={styles.meta}>
              {t('conformance.panel.components', { count: summary.coverage.components.recognized })}
              {libs.length > 0 ? ` · ${libs.map(([lib, count]) => t('conformance.panel.componentsByLib', { lib, count })).join(' · ')}` : ''}
            </p>
          ) : null}
        </div>
        {groups.map((group) => (
          <section key={group.kind} className={styles.group} aria-label={conformanceGroupLabel(group.kind, t)}>
            <h4 className={styles.groupTitle}>
              <span>{conformanceGroupLabel(group.kind, t)}</span>
              <span className={styles.groupCount}>{group.issues.length}</span>
            </h4>
            <ul className={styles.list}>
              {group.issues.map((issue) => {
                const text = describeConformanceIssue(issue, t);
                const target = conformanceRevealTarget(issue);
                const active = issue.id === activeIssueId;
                const page = issue.suggestion?.component?.page;
                return (
                  <li key={issue.id}>
                    <button
                      type="button"
                      className={`${styles.issue}${active ? ` ${styles.issueActive}` : ''}`}
                      data-testid="conformance-issue"
                      data-severity={issue.severity}
                      data-issue-id={issue.id}
                      aria-pressed={active}
                      disabled={!target}
                      title={target ? t('conformance.panel.reveal') : undefined}
                      onClick={() => onReveal(active ? null : target)}
                    >
                      <span className={`${styles.mark} ${issue.severity === 'error' ? styles.markError : styles.markWarning}`} aria-hidden />
                      <span className={styles.issueBody}>
                        <span className={styles.issueTitle}>{text.title}</span>
                        {text.hint ? <span className={styles.issueHint}>{text.hint}</span> : null}
                        {issue.location.elementCount > 1 ? (
                          <span className={styles.issueMeta}>{t('conformance.panel.elementCount', { count: issue.location.elementCount })}</span>
                        ) : null}
                        {active && revealMissing ? (
                          <span className={styles.issueMissing} role="status">{t('conformance.panel.revealMissing')}</span>
                        ) : null}
                      </span>
                    </button>
                    {page && onOpenDesignSystemPage ? (
                      <Button size="sm" variant="ghost" className={styles.previewLink} onClick={() => onOpenDesignSystemPage(page)}>
                        {t('conformance.suggest.openPreview')}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {report.truncated ? (
          <p className={styles.meta}>{t('conformance.panel.truncated', { shown: report.issues.length, total: summary.issueCount })}</p>
        ) : null}
      </>
    );
  }

  return (
    <aside className={styles.panel} data-testid="conformance-panel" aria-label={t('conformance.panel.title')}>
      <header className={styles.head}>
        <div className={styles.title}>
          <strong>{t('conformance.panel.title')}</strong>
          {report ? (
            <span className={styles.subtitle}>
              {t('conformance.panel.designSystem', { name: report.designSystem.title ?? report.designSystem.id })}
            </span>
          ) : null}
        </div>
        <Button size="icon" variant="ghost" aria-label={t('conformance.panel.close')} onClick={onClose}>
          <RemixIcon name="close-line" size={14} />
        </Button>
      </header>
      {body}
    </aside>
  );
}
