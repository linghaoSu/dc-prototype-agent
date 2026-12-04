// F14h one approval — the Publish sheet's design-system-only option:
// "publish as version <next> once merged". The same review carries the
// version, so merging it publishes the version (no second, content-free
// review). The default is the next version under the F16 rule (semver minor
// bump, or the next whole number for a `v<n>` design system); it stays
// editable, with optional release notes.

import { useEffect, useMemo, useState } from 'react';
import { designSystemVersionLabel, parseDesignSystemVersionTag, type DesignSystemVersionScheme } from '@open-design/contracts';
import { Input, Textarea } from '@open-design/components';

import { useI18n } from '../i18n';
import { suggestNextVersion, versionProblem } from './DesignSystemProposeVersionSheet';
import styles from './PublishSheet.module.css';

export interface DesignSystemVersionOptionState {
  enabled: boolean;
  version: string;
  notes: string;
  problem: 'invalid' | 'not-increasing' | null;
}

/** The request field the option contributes; null when it is off. */
export function designSystemVersionRequest(state: DesignSystemVersionOptionState | null): { version: string; notes?: string } | null {
  if (!state?.enabled || state.problem) return null;
  const notes = state.notes.trim();
  return { version: state.version.trim(), ...(notes ? { notes } : {}) };
}

export function DesignSystemVersionOption({ latestVersion, latestTag, onChange }: {
  latestVersion: string | null;
  latestTag: string | null;
  onChange: (state: DesignSystemVersionOptionState) => void;
}) {
  const { t } = useI18n();
  const scheme: DesignSystemVersionScheme = (latestTag ? parseDesignSystemVersionTag(latestTag)?.scheme : null) ?? 'semver';
  const latestLabel = latestTag ? designSystemVersionLabel(latestTag) : latestVersion;
  const [enabled, setEnabled] = useState(true);
  const [version, setVersion] = useState(() => suggestNextVersion(latestVersion, scheme));
  const [notes, setNotes] = useState('');
  const problem = useMemo(() => versionProblem(version.trim(), latestVersion, scheme), [version, latestVersion, scheme]);

  useEffect(() => { onChange({ enabled, version, notes, problem }); }, [enabled, version, notes, problem, onChange]);

  return (
    <div className={styles.field} data-testid="publish-ds-version">
      <label>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          data-testid="publish-ds-version-toggle"
        />{' '}
        {t('publish.dsVersion.option', { version: version.trim() || '…' })}
      </label>
      {enabled ? (
        <>
          <label className={styles.field}>
            <span>{t('dsPublish.versionLabel')} <em className={styles.muted}>{latestLabel ? t('dsPublish.latestIs', { version: latestLabel }) : t('dsPublish.noVersionYet')}</em></span>
            <Input value={version} onChange={(e) => setVersion(e.target.value)} data-testid="publish-ds-version-input" aria-invalid={problem ? true : undefined} />
            {problem ? <span className={styles.muted} role="alert" data-testid="publish-ds-version-problem">{problem === 'invalid' ? t(scheme === 'integer' ? 'dsPublish.versionInvalidWhole' : 'dsPublish.versionInvalid') : t('dsPublish.versionNotIncreasing', { version: latestLabel ?? '' })}</span> : null}
          </label>
          <label className={styles.field}>
            <span>{t('dsPublish.notesLabel')} <em className={styles.muted}>({t('publish.optional')})</em></span>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} data-testid="publish-ds-version-notes" />
          </label>
        </>
      ) : null}
    </div>
  );
}
