// F14f D-h / B17 — the unified text diff of one file between two versions,
// collapsible (closed under a rendered compare, open when the file is not a
// page). Draws `runtime/history/text-diff.ts`; never fetches by itself.

import { useMemo } from 'react';

import { useI18n } from '../i18n';
import { diffText } from '../runtime/history/text-diff';
import styles from './TextDiffView.module.css';

export interface TextDiffViewProps {
  /** `undefined` while loading; `null` when the file does not exist on that side. */
  before: string | null | undefined;
  after: string | null | undefined;
  defaultOpen?: boolean;
  /** Not a text file (decided by the caller from the file kind): no fetch, a sentence. */
  notText?: boolean;
}

export function TextDiffView({ before, after, defaultOpen = false, notText = false }: TextDiffViewProps) {
  const { t } = useI18n();
  const loading = !notText && (before === undefined || after === undefined);
  const result = useMemo(() => (notText ? { state: 'binary' as const } : loading ? null : diffText(before ?? null, after ?? null)), [notText, loading, before, after]);
  return (
    <details className={styles.root} open={defaultOpen} data-testid="text-diff" data-state={result?.state ?? 'loading'}>
      <summary className={styles.summary}>
        <span>{t('projectHistory.textChanges')}</span>
        {result?.state === 'diff' ? <span className={styles.counts} data-testid="text-diff-counts">+{result.added} −{result.removed}</span> : null}
      </summary>
      {result === null ? null
        : result.state === 'binary' ? <p className={styles.notice}>{t('projectHistory.textNotText')}</p>
          : result.state === 'too-large' ? <p className={styles.notice}>{t('projectHistory.textTooLarge')}</p>
            : result.state === 'same' ? <p className={styles.notice}>{t('projectHistory.textSame')}</p>
              : (
                <div className={styles.body}>
                  <pre className={styles.code}>
                    {result.hunks.map((h, hi) => (
                      <span key={hi}>
                        <span className={styles.hunk}>{h.header}</span>
                        {h.lines.map((l, li) => (
                          <span key={li} className={styles.line} data-kind={l.kind}><span className={styles.mark} aria-hidden="true">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>{l.text}</span>
                        ))}
                      </span>
                    ))}
                  </pre>
                </div>
              )}
    </details>
  );
}
