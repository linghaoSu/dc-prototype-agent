/**
 * F13b P6 — RoutineOwnerChip. Shows who an automation runs as on a multi-user
 * daemon and offers [Change to me]. Renders nothing on a single-user daemon
 * (`ownerState === 'not_applicable'`) so the local Automations tab is
 * byte-identical. The server enforces every rule; this only mirrors state.
 */
import { useState } from 'react';
import type { Routine } from '@open-design/contracts';
import { Button, VisuallyHidden } from '@open-design/components';

import { useT } from '../../i18n';
import { claimRoutine, RoutineClaimError } from '../../providers/daemon';
import { canClaim, ownerChipModel, ownerDisplayName, ownerInitial, type OwnerChipModel } from '../../runtime/automations/routine-owner';
import { invalidateAuthSession, principalUser, useAuthSession } from '../../runtime/auth/use-auth-session';
import { loginRedirectUrl } from '../../runtime/auth/principal-gate';
import { StatusPill } from '../settings/StatusPill';
import styles from './RoutineOwnerChip.module.css';

export interface RoutineOwnerChipProps {
  routine: Routine;
  /** Refetch after a successful claim. */
  onChanged?: (routine: Routine) => void;
  /** Extra headers (workspace scope) forwarded to the claim request. */
  headers?: Record<string, string>;
  /** Test seam: skip the confirm dialog. */
  confirm?: (message: string) => boolean;
}

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function RoutineOwnerChip({ routine, onChanged, headers, confirm }: RoutineOwnerChipProps) {
  const t = useT();
  const { me } = useAuthSession();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const model = ownerChipModel(routine, me);
  if (model.kind === 'hidden') return null;
  const principal = principalUser(me);
  const claimable = canClaim(model, principal);
  const ask = confirm ?? ((message: string) => (typeof window !== 'undefined' ? window.confirm(message) : true));

  const claim = async () => {
    if (!ask(t('automations.owner.claimConfirm', { name: routine.name }))) return;
    setPending(true);
    setFailure(null);
    try {
      const res = await claimRoutine(routine.id, headers ? { headers } : {});
      onChanged?.(res.routine);
    } catch (err) {
      if (err instanceof RoutineClaimError && err.code === 'PRINCIPAL_REQUIRED') {
        void invalidateAuthSession();
        if (typeof window !== 'undefined') window.location.assign(loginRedirectUrl(window.location));
        return;
      }
      setFailure(t('automations.owner.claimFailed', { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setPending(false);
    }
  };

  const skipHint = (m: Extract<OwnerChipModel, { kind: 'signed_out' | 'absent' }>) =>
    m.lastSkip
      ? t('automations.owner.skippedAt', { when: formatWhen(m.lastSkip.at) })
      : t('automations.owner.willSkip');

  let pill: JSX.Element;
  let hint: string;
  if (model.kind === 'present') {
    pill = (
      <StatusPill variant="success" data-testid={`routine-owner-${routine.id}`} className={styles.pill}>
        {model.owner.user?.image ? (
          <img className={styles.avatar} src={model.owner.user.image} alt="" />
        ) : (
          <span className={styles.initial} aria-hidden>{ownerInitial(model.owner)}</span>
        )}
        <span>{t('automations.owner.label')}: {ownerDisplayName(model.owner)}</span>
      </StatusPill>
    );
    hint = model.isMe ? t('automations.owner.runsWithYou') : t('automations.owner.runsWithCredentials');
  } else if (model.kind === 'signed_out') {
    pill = (
      <StatusPill variant="danger" data-testid={`routine-owner-${routine.id}`} className={styles.pill}>
        <span>{t('automations.owner.signedOut')} · {ownerDisplayName(model.owner)}</span>
      </StatusPill>
    );
    hint = model.isMe
      ? t('automations.owner.signInAgain')
      : `${t('automations.owner.signedOut')} · ${skipHint(model)}`;
  } else {
    pill = (
      <StatusPill variant="danger" data-testid={`routine-owner-${routine.id}`} className={styles.pill}>
        {t('automations.owner.absent')}
      </StatusPill>
    );
    hint = `${t('automations.owner.absentHint')} ${skipHint(model)}`;
  }

  return (
    <div className={styles.root} data-testid={`routine-owner-chip-${routine.id}`}>
      <div className={styles.row}>
        {pill}
        <VisuallyHidden data-testid={`routine-owner-state-${routine.id}`}>{routine.ownerState}</VisuallyHidden>
        {claimable ? (
          <Button
            size="sm"
            variant={model.kind === 'present' ? 'secondary' : 'primary'}
            data-testid={`routine-claim-${routine.id}`}
            disabled={pending}
            onClick={() => void claim()}
          >
            {pending ? t('automations.owner.claiming') : t('automations.owner.changeToMe')}
          </Button>
        ) : null}
      </div>
      <span className={styles.hint}>{hint}</span>
      {failure ? <span className={styles.failure} role="alert">{failure}</span> : null}
    </div>
  );
}
