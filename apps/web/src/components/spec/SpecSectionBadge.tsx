/**
 * H4 — the small status glyph of one spec section row (✓ up to date, ⚠
 * outdated, ◌ updating, ✕ last update rejected), and the count badge the
 * document-mode entry wears when sections are outdated. Wording comes from
 * `runtime/project-spec.ts`; nothing here spells a code word.
 */

import type { OutdatedReason } from '@open-design/contracts';

import { useT } from '../../i18n';
import { describeOutdatedReasons, type SpecRowStatus } from '../../runtime/project-spec';
import { RemixIcon } from '../RemixIcon';
import styles from './SpecSectionBadge.module.css';

const ICONS: Record<SpecRowStatus, string> = {
  fresh: 'checkbox-circle-line',
  outdated: 'error-warning-line',
  generating: 'loader-4-line',
  rejected: 'close-circle-line',
};

export function SpecSectionBadge({ status, reasons }: { status: SpecRowStatus; reasons: readonly OutdatedReason[] }) {
  const t = useT();
  const label = t(`projectSpec.status.${status}`);
  const lines = describeOutdatedReasons(reasons, t);
  const title = lines.length > 0 ? `${label}\n${lines.join('\n')}` : label;
  return (
    <span
      className={`${styles.badge} ${styles[status]}`}
      data-testid="spec-section-badge"
      data-status={status}
      title={title}
      aria-label={title}
      role="img"
    >
      <RemixIcon name={ICONS[status]} size={13} />
    </span>
  );
}

/** "N sections outdated" pill, for the document-mode entry and the viewer toolbar. Draws nothing at zero. */
export function SpecOutdatedCountBadge({ count, className }: { count: number; className?: string }) {
  const t = useT();
  if (count <= 0) return null;
  const title = t('projectSpec.entry.outdated', { count });
  return (
    <span className={`${styles.count}${className ? ` ${className}` : ''}`} data-testid="spec-outdated-count" title={title} aria-label={title}>
      {count}
    </span>
  );
}
