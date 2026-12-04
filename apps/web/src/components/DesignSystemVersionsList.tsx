// F16 — the version list on the Team version card: every version tag of a
// design system in GitLab, including ones created or withdrawn directly in
// GitLab, with its state. Read-only; mirrors `od ds versions`. Vocabulary:
// version / published / withdrawn (never tag or ref).

import { useEffect, useState } from 'react';
import type { DesignSystemVersionEntry, WorkspaceCollabContext } from '@open-design/contracts';

import { useI18n } from '../i18n';
import { fetchDesignSystemVersions } from '../providers/design-system-gitlab';
import styles from './settings/DesignSystemUpgradesSection.module.css';

export interface DesignSystemVersionsListProps {
  designSystemId: string;
  workspaceContext: WorkspaceCollabContext | null;
  /** Bumped by the card after a publish / refresh. */
  reloadKey?: number;
  /** Test seam. */
  loadVersions?: typeof fetchDesignSystemVersions;
}

const STATE_KEY = {
  current: 'dsVersions.state.current',
  retracted: 'dsVersions.state.retracted',
  invalid: 'dsVersions.state.invalid',
} as const;

export function DesignSystemVersionsList({ designSystemId, workspaceContext, reloadKey = 0, loadVersions }: DesignSystemVersionsListProps) {
  const { t } = useI18n();
  const [versions, setVersions] = useState<DesignSystemVersionEntry[] | null>(null);
  const load = loadVersions ?? fetchDesignSystemVersions;

  useEffect(() => {
    let current = true;
    setVersions(null);
    Promise.resolve()
      .then(() => load(designSystemId, workspaceContext))
      .then((response) => { if (current) setVersions(response.versions); })
      .catch(() => { if (current) setVersions(null); });
    return () => { current = false; };
  }, [designSystemId, workspaceContext, reloadKey, load]);

  if (!versions || versions.length === 0) return null;
  return (
    <div className={styles.card} data-testid="ds-versions">
      <h4 className={styles.cardTitle}>{t('dsVersions.title')}</h4>
      <ul className={styles.versionList}>
        {versions.map((v) => (
          <li key={v.tag} data-testid={`ds-version-${v.label}`} data-state={v.state}>
            <span className={styles.version}>{v.label}</span>
            {' · '}
            <span className={v.state === 'current' ? styles.note : styles.warning}>{t(STATE_KEY[v.state])}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
