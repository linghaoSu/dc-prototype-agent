import { useEffect, useId, useState } from 'react';
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';
import { CREDENTIAL_AUDIT_ACTIONS, type CredentialAuditEntry, type CredentialSummary } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import { getCredentialAudit } from '../../../providers/credentials';
import { Icon } from '../../Icon';
import styles from './Credentials.module.css';

const ACTION_KEYS: Record<(typeof CREDENTIAL_AUDIT_ACTIONS)[number], keyof Dict> = {
  credential_created: 'credentials.audit.created',
  credential_updated: 'credentials.audit.updated',
  credential_rotated: 'credentials.audit.rotated',
  credential_disabled: 'credentials.audit.disabled',
  credential_enabled: 'credentials.audit.enabled',
  credential_deleted: 'credentials.audit.deleted',
  credential_verified: 'credentials.audit.verified',
  credential_bound: 'credentials.audit.bound',
  credential_unbound: 'credentials.audit.unbound',
  credential_used: 'credentials.audit.used',
  credential_denied: 'credentials.audit.denied',
  credential_mapping_set: 'credentials.audit.mappingSet',
  credential_revoked_running: 'credentials.audit.revokedRunning',
};

function actionKey(action: string): keyof Dict | null {
  return (ACTION_KEYS as Record<string, keyof Dict>)[action] ?? null;
}

function formatWhen(at: string, locale: string): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return at;
  return new Date(ms).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'medium' });
}

/** P3 · audit drawer of one credential (`GET /api/credentials/:id/audit`): who used, bound or changed it. */
export function CredentialAuditDrawer({ credential, onClose }: { credential: CredentialSummary; onClose: () => void }) {
  const { t, locale } = useI18n();
  const titleId = useId();
  const [entries, setEntries] = useState<CredentialAuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getCredentialAudit(credential.id).then(
      (res) => { if (!cancelled) setEntries(res.entries); },
      (err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { cancelled = true; };
  }, [credential.id]);

  return (
    <Dialog className={styles.drawer} onClose={onClose} closeOnEscape ariaLabelledBy={titleId} data-testid="credential-audit-drawer">
      <DialogHeader>
        <DialogTitle id={titleId}>{t('credentials.audit.title', { name: credential.name })}</DialogTitle>
        <DialogDescription>{t('credentials.audit.hint')}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        {error ? (
          <div className={styles.notice} role="alert"><Icon name="alert-triangle" size={14} /><span>{t('credentials.loadFailed')} {error}</span></div>
        ) : entries === null ? (
          <p className={styles.hint}><Icon name="spinner" size={12} /> {t('credentials.loading')}</p>
        ) : entries.length === 0 ? (
          <p className={styles.hint} data-testid="credential-audit-empty">{t('credentials.audit.empty')}</p>
        ) : (
          <div className={styles.audit} data-testid="credential-audit-list">
            {entries.map((entry) => {
              const key = actionKey(entry.action);
              const facts = [
                entry.actorHubUserId ? `${t('credentials.audit.actor')} ${entry.actorHubUserId}` : null,
                entry.scope ? `${t('credentials.audit.scope')} ${entry.scope}` : null,
                entry.runner ? `${t('credentials.field.runner')} ${entry.runner}` : null,
                entry.runId ? `run ${entry.runId}` : null,
                entry.reason ? `${t('credentials.audit.reason')} ${entry.reason}` : null,
              ].filter(Boolean);
              return (
                <div key={entry.id} className={styles.auditRow} data-testid="credential-audit-row" data-action={entry.action}>
                  <span className={styles.auditWhen}>{formatWhen(entry.at, locale)}</span>
                  <span className={styles.auditAction}>{key ? t(key) : entry.action}</span>
                  {facts.length > 0 ? <span className={styles.auditFacts}>{facts.join(' · ')}</span> : null}
                </div>
              );
            })}
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} data-testid="credential-audit-close">{t('common.close')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
