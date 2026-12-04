import { useState } from 'react';
import { Button } from '@open-design/components';
import type { DaemonIsolationSubject, DaemonIsolationSubjectAction } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import { actOnIsolationSubject, clearIsolationSubjectError, useIsolationSubjects } from '../../../runtime/account/use-isolation-subjects';
import { principalUser, useAuthSession } from '../../../runtime/auth/use-auth-session';
import { relativeTimeLong } from '../../../utils/chatTime';
import { StatusPill, type StatusPillVariant } from '../StatusPill';
import styles from './AccountSection.module.css';
import { ConfirmDangerDialog } from './ConfirmDangerDialog';
import iso from './IsolationBlock.module.css';

type Confirm = { hubUserId: string; action: DaemonIsolationSubjectAction } | null;

const KIND_KEY: Record<string, keyof Dict> = {
  kubernetes: 'entry.isolationKubernetes',
  process: 'entry.isolationSharedProcess',
};

function stateOf(subject: DaemonIsolationSubject | undefined): { key: keyof Dict; variant: StatusPillVariant } {
  if (!subject) return { key: 'settings.isolationStateNone', variant: 'neutral' };
  if (subject.state === 'running') return { key: 'settings.isolationStateRunning', variant: 'success' };
  if (subject.state === 'stopped') return { key: 'settings.isolationStateStopped', variant: 'neutral' };
  return { key: 'settings.isolationStateMissing', variant: 'warning' };
}

/**
 * F13c §6 · Settings → Account & keys → "Execution isolation". Every signed-in
 * user sees their own sandbox (kind, state, image, last used) with Stop;
 * `OD_ADMIN_USERS` additionally get every user's subject with Stop + Purge.
 * Renders nothing on a single-user daemon (the route 404s) or before the
 * first answer. Calls the same `/api/daemon/isolation/*` routes as
 * `od daemon isolation …`.
 */
export function IsolationBlock() {
  const { t } = useI18n();
  const session = useAuthSession();
  const me = session.me;
  const multiUser = me?.mode === 'multi-user';
  const snap = useIsolationSubjects(multiUser);
  const [confirm, setConfirm] = useState<Confirm>(null);

  if (!multiUser || snap.status !== 'ready' || !snap.data) return null;
  const data = snap.data;
  const myId = principalUser(me)?.hubUserId ?? null;
  const own = data.subjects.find((s) => s.hubUserId === myId && s.projectId === null) ?? data.subjects.find((s) => s.hubUserId === myId);
  const ownState = stateOf(own);
  const kindLabel = t(KIND_KEY[data.kind] ?? 'entry.isolationSharedProcess');

  const run = async (hubUserId: string, action: DaemonIsolationSubjectAction) => {
    setConfirm(null);
    await actOnIsolationSubject(hubUserId, action);
  };

  const noticeText = (() => {
    const err = snap.lastError;
    if (!err) return null;
    if (err.code === 'ISOLATION_SUBJECT_BUSY') return t('settings.isolationBusy', { user: err.hubUserId });
    if (err.code === 'FORBIDDEN') return t('settings.isolationForbidden');
    return t('settings.isolationActionFailed', { code: err.code });
  })();

  const lastUsed = (s: DaemonIsolationSubject) => (s.lastActivityAt > 0 ? relativeTimeLong(s.lastActivityAt, t) : '—');

  return (
    <>
      <div className={styles.rule} />
      <div className={styles.block} data-testid="isolation-block">
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.isolationTitle')}</h3>
            <p className={styles.hint}>{t('settings.isolationHint')}</p>
          </div>
          <StatusPill variant={data.kind === 'kubernetes' ? 'success' : data.kind === 'process' ? 'warning' : 'neutral'} data-testid="isolation-kind-pill">
            {kindLabel}
          </StatusPill>
        </div>

        {noticeText ? (
          <p className={iso.notice} role="status" data-testid="isolation-notice">
            {noticeText}{' '}
            <Button size="sm" variant="ghost" onClick={clearIsolationSubjectError}>
              {t('common.dismiss')}
            </Button>
          </p>
        ) : null}

        <div className={styles.card}>
          {own ? (
            <div className={iso.own} data-testid="isolation-own-subject">
              <div className={iso.ownMain}>
                <div className={iso.ownHead}>
                  <span className={iso.subjectId}>{own.subjectId}</span>
                  <StatusPill variant={ownState.variant} data-testid="isolation-own-state">{t(ownState.key)}</StatusPill>
                  {own.liveRuns > 0 ? <StatusPill>{t('settings.isolationLiveRuns', { n: own.liveRuns })}</StatusPill> : null}
                </div>
                <div className={iso.meta}>
                  {data.image?.ref ? (
                    <span>
                      {t('settings.isolationImage')} <span className={iso.metaMono}>{data.image.ref}</span>
                    </span>
                  ) : null}
                  <span>
                    {t('settings.isolationLastUsed')} {lastUsed(own)}
                  </span>
                </div>
              </div>
              <div className={iso.actions}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={own.liveRuns > 0 || snap.pending.has(own.hubUserId)}
                  onClick={() => setConfirm({ hubUserId: own.hubUserId, action: 'stop' })}
                  data-testid="isolation-stop"
                >
                  {t('settings.isolationStop')}
                </Button>
              </div>
            </div>
          ) : (
            <div className={iso.empty} data-testid="isolation-own-subject">
              {t('settings.isolationNone')}
            </div>
          )}
        </div>

        {data.admin ? (
          <>
            <h4 className={iso.adminTitle}>{t('settings.isolationAllUsers')}</h4>
            <div className={styles.card} data-testid="isolation-admin-table">
              {data.subjects.length === 0 ? (
                <div className={iso.empty}>{t('settings.isolationNoSubjects')}</div>
              ) : (
                data.subjects.map((s) => {
                  const st = stateOf(s);
                  const busy = s.liveRuns > 0 || snap.pending.has(s.hubUserId);
                  return (
                    <div key={s.subjectId} className={styles.row} data-testid="isolation-admin-row">
                      <div className={styles.rowMain}>
                        <span className={styles.rowLabel}>{s.hubUserId}</span>
                        <span className={styles.rowEnv}>{s.subjectId}</span>
                        <StatusPill variant={st.variant}>{t(st.key)}</StatusPill>
                        <span className={styles.rowWhen}>
                          {t('settings.isolationLiveRuns', { n: s.liveRuns })} · {lastUsed(s)}
                        </span>
                      </div>
                      <div className={styles.rowActions}>
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm({ hubUserId: s.hubUserId, action: 'stop' })} data-testid="isolation-row-stop">
                          {t('settings.isolationStop')}
                        </Button>
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirm({ hubUserId: s.hubUserId, action: 'purge' })} data-testid="isolation-row-purge">
                          {t('settings.isolationPurge')}
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        ) : null}

      </div>

      {confirm ? (
        <ConfirmDangerDialog
          title={
            confirm.action === 'stop'
              ? t('settings.isolationStopConfirm', { user: confirm.hubUserId })
              : t('settings.isolationPurgeConfirm', { user: confirm.hubUserId })
          }
          body={confirm.action === 'stop' ? t('settings.isolationStopBody') : t('settings.isolationPurgeBody')}
          confirmLabel={confirm.action === 'stop' ? t('settings.isolationStop') : t('settings.isolationPurge')}
          busy={snap.pending.has(confirm.hubUserId)}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void run(confirm.hubUserId, confirm.action)}
          data-testid="isolation-confirm"
        />
      ) : null}
    </>
  );
}
