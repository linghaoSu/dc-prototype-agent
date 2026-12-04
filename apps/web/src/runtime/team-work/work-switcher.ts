// F14e §6 — pure state for the J3 work switcher. `switcherState` maps the
// `/work` DTO + the pinned line onto one of the banner states A–G; the
// component only draws. A ref never enters a label (K6): every string is built
// from `kind`, `owner.displayName`, `slug`, timestamps and counts.

import type { ProjectWorkResponse, WorkLine, WorkPresenceMember } from '@open-design/contracts';

export type SwitcherState =
  /** A · own line, in sync, nothing pending. */
  | { kind: 'own-in-sync'; line: WorkLine }
  /** B · own line ahead / behind. */
  | { kind: 'own-diverged'; line: WorkLine; ahead: number; behind: number }
  /** D · viewing the team version. */
  | { kind: 'viewing-team'; line: WorkLine }
  /** E · viewing a teammate line (someone may be editing). */
  | { kind: 'viewing-teammate'; line: WorkLine; activeEditor: WorkPresenceMember | null }
  /** F · viewing a teammate line that was published. */
  | { kind: 'viewing-published'; line: WorkLine }
  /** No work DTO yet (single-user / non-GitLab / scaffold pending): the F13e banner as it was. */
  | { kind: 'none' };

/** The line the requester is on; the first own line when none is flagged current. */
export function currentOwnLine(work: ProjectWorkResponse | null): WorkLine | null {
  if (!work) return null;
  return work.mine.find((l) => l.isCurrent) ?? work.mine[0] ?? null;
}

/** Someone other than the viewer doing more than looking, if any (drives state E and the confirm dialog). */
export function activeEditor(line: WorkLine, selfMemberId: string | null = null): WorkPresenceMember | null {
  return line.presence.find((p) => p.mode !== 'viewing' && p.memberId !== selfMemberId) ?? null;
}

export function switcherState(work: ProjectWorkResponse | null, viewingLine: WorkLine | null, selfMemberId: string | null = null): SwitcherState {
  if (!work) return { kind: 'none' };
  if (viewingLine && viewingLine.kind !== 'mine') {
    if (viewingLine.kind === 'team') return { kind: 'viewing-team', line: viewingLine };
    if (viewingLine.mergedInto) return { kind: 'viewing-published', line: viewingLine };
    return { kind: 'viewing-teammate', line: viewingLine, activeEditor: activeEditor(viewingLine, selfMemberId) };
  }
  const own = viewingLine ?? currentOwnLine(work);
  if (!own) return { kind: 'none' };
  if (own.aheadOfTeam === 0 && own.behindTeam === 0) return { kind: 'own-in-sync', line: own };
  return { kind: 'own-diverged', line: own, ahead: own.aheadOfTeam, behind: own.behindTeam };
}

/**
 * F14e §4.3 — "Update from team" is the manual combine: the current own line
 * has versions of its own AND the team moved, and no clash resolution is open
 * on it (that one finishes through the resolver). A line with nothing ahead is
 * fast-forwarded by the daemon on every `/work` read; the button comes back
 * for it only when that automatic move failed unexpectedly
 * (`autoUpdate.reason === 'failed'`). A move held back for a running task or
 * unsaved edits resolves itself on a later read — the strip says why.
 */
export function canUpdateFromTeam(work: ProjectWorkResponse | null, viewingLine: WorkLine | null): boolean {
  const state = switcherState(work, viewingLine);
  if (state.kind !== 'own-diverged' || state.behind === 0 || !state.line.isCurrent || state.line.resolving) return false;
  return state.ahead > 0 || state.line.autoUpdate?.reason === 'failed';
}

export interface LineLabelI18n {
  t(key: 'teamWork.teamVersion' | 'teamWork.yourWork'): string;
  t(key: 'teamWork.someonesWork', vars: { name: string }): string;
}

/** Display title of a line: "Team version" / "Your work" / "Mei's work" (+ ` · <slug>` off `main`). */
export function lineTitle(line: WorkLine, t: LineLabelI18n['t']): string {
  const slug = line.slug && line.slug !== 'main' ? ` · ${line.slug}` : '';
  if (line.kind === 'team') return t('teamWork.teamVersion');
  if (line.kind === 'mine') return `${t('teamWork.yourWork')}${slug}`;
  return `${t('teamWork.someonesWork', { name: line.owner?.displayName ?? '' })}${slug}`;
}

/** `?line=` URL token for a pinned line: `team` | `<slug>` (own) | `@<user>/<slug>`; inverse in `lineFromUrlToken`. */
export function lineUrlToken(line: WorkLine): string {
  if (line.kind === 'team') return 'team';
  if (line.kind === 'mine') return line.slug ?? 'main';
  return `@${line.owner?.displayName ?? ''}/${line.slug ?? 'main'}`;
}

export function lineFromUrlToken(work: ProjectWorkResponse, token: string): WorkLine | null {
  if (token === 'team') return work.team;
  if (token.startsWith('@')) {
    const [name, slug = 'main'] = token.slice(1).split('/');
    return work.teammates.find((l) => l.owner?.displayName === name && (l.slug ?? 'main') === slug) ?? null;
  }
  return work.mine.find((l) => (l.slug ?? 'main') === token) ?? null;
}

/** SSE events after which the switcher re-reads `/work`. */
export const WORK_REFRESH_EVENTS = new Set(['work-changed', 'gitlab-sync-changed', 'review-changed', 'presence-changed', 'history-changed', 'resolve-changed']);
export const WORK_POLL_MS = 30_000;
