import type { ChatRequirementsDocRef, RequirementsDocStatus, RequirementsSectionChangeKind, RequirementsVersionState } from '@open-design/contracts';
import type { Dict } from '../../i18n/types';

type T = (key: keyof Dict, vars?: Record<string, string | number>) => string;

/** The composer chip text for a staged requirements run. */
export function requirementsStageLabel(ref: ChatRequirementsDocRef, t: T): string {
  if (ref.mode === 'author') return t('requirementsDoc.staged.author');
  if (ref.mode === 'sync-from-pages') return t('requirementsDoc.staged.sync');
  return ref.version === 'draft' ? t('requirementsDoc.staged.draft') : t('requirementsDoc.staged.design', { n: ref.version });
}

export function requirementsStatusLabel(status: RequirementsDocStatus, t: T): string {
  switch (status) {
    case 'none': return t('requirementsDoc.status.none');
    case 'draft': return t('requirementsDoc.status.draft');
    case 'in-review': return t('requirementsDoc.status.inReview');
    default: return t('requirementsDoc.status.confirmed');
  }
}

export function requirementsVersionStateLabel(state: RequirementsVersionState, t: T): string {
  switch (state) {
    case 'current': return t('requirementsDoc.state.current');
    case 'superseded': return t('requirementsDoc.state.superseded');
    case 'pending': return t('requirementsDoc.state.pending');
    default: return t('requirementsDoc.state.tampered');
  }
}

export function requirementsChangeLabel(change: RequirementsSectionChangeKind, t: T): string {
  if (change === 'added') return t('requirementsDoc.stale.change.added');
  if (change === 'removed') return t('requirementsDoc.stale.change.removed');
  return t('requirementsDoc.stale.change.changed');
}

export function formatRequirementsTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
