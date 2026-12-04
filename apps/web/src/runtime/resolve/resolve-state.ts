// F14g §8 — pure state of the ClashResolver: phase → view, row labels per clash
// kind, Combine eligibility, CTA enablement, the S4 summary lines. The
// component only draws. Vocabulary: clash / your work / team version / Keep
// yours / Take team's / Combine with the agent / Accept resolution — never sha,
// commit, branch, merge, conflict, marker.

import type { ResolutionClash, ResolutionPick, ResolutionSession } from '@open-design/contracts';

export type ResolvePhase =
  | { kind: 'checking' }
  | { kind: 'list'; session: ResolutionSession; busyPath: string | null }
  | { kind: 'combining'; session: ResolutionSession; path: string }
  | { kind: 'check'; session: ResolutionSession; path: string }
  | { kind: 'summary'; session: ResolutionSession; accepting: boolean }
  | { kind: 'accepted'; files: number }
  | { kind: 'error'; code: string; message: string; details?: Record<string, unknown> | null; session: ResolutionSession | null };

export type ResolveScreen = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'done' | 'error';

export type ResolveSentenceKey =
  | 'resolve.sentence.checking'
  | 'resolve.sentence.list'
  | 'resolve.sentence.combining'
  | 'resolve.sentence.check'
  | 'resolve.sentence.summary'
  | 'resolve.sentence.accepted'
  | 'resolve.sentence.tooOld'
  | 'resolve.sentence.busy'
  | 'resolve.sentence.teamMoved'
  | 'resolve.sentence.unsavedEdits'
  | 'resolve.sentence.noClashes'
  | 'resolve.sentence.moved'
  | 'resolve.sentence.error';

export interface ResolveRowLabels {
  kindKey: 'resolve.kind.bothChanged' | 'resolve.kind.mineDeleted' | 'resolve.kind.theirsDeleted' | 'resolve.kind.bothAdded' | 'resolve.kind.tree';
  mineKey: 'resolve.pick.keepYours' | 'resolve.pick.keepRemoved';
  theirsKey: 'resolve.pick.takeTeams' | 'resolve.pick.acceptRemoval';
  /** Text preview (code) or a size note (binary) instead of iframes. */
  preview: 'iframe' | 'text' | 'binary';
  combineAllowed: boolean;
}

export interface ResolveView {
  screen: ResolveScreen;
  sentenceKey: ResolveSentenceKey;
  sentenceVars: Record<string, string | number>;
  /** S1 Continue enabled: no pick is `combining`. */
  continueEnabled: boolean;
  /** S4 Accept enabled: state `ready`, nothing pending, not already accepting. */
  acceptEnabled: boolean;
  /** Re-detect automatically (HISTORY_REF_MOVED / RESOLVE_TEAM_MOVED). */
  autoReopen: boolean;
  /** Any pick differs from the default → Cancel asks "Stop resolving?". */
  confirmDiscard: boolean;
  pages: number;
  files: number;
}

export function isCombineEligible(c: Pick<ResolutionClash, 'fileKind' | 'binary' | 'large' | 'kind'>): boolean {
  return c.fileKind === 'page' && !c.binary && !c.large && c.kind !== 'tree';
}

export function rowLabels(c: ResolutionClash): ResolveRowLabels {
  const kindKey: ResolveRowLabels['kindKey'] = c.kind === 'mine-deleted' ? 'resolve.kind.mineDeleted' : c.kind === 'theirs-deleted' ? 'resolve.kind.theirsDeleted' : c.kind === 'both-added' ? 'resolve.kind.bothAdded' : c.kind === 'tree' ? 'resolve.kind.tree' : 'resolve.kind.bothChanged';
  return {
    kindKey,
    mineKey: c.kind === 'mine-deleted' ? 'resolve.pick.keepRemoved' : 'resolve.pick.keepYours',
    theirsKey: c.kind === 'theirs-deleted' ? 'resolve.pick.acceptRemoval' : 'resolve.pick.takeTeams',
    preview: c.binary ? 'binary' : c.fileKind === 'page' && !c.large && c.kind !== 'tree' ? 'iframe' : 'text',
    combineAllowed: isCombineEligible(c),
  };
}

export type PickChoice = ResolutionPick['choice'];

export function pickOf(session: ResolutionSession, path: string): ResolutionPick {
  return session.picks[path] ?? { choice: 'mine' };
}

export function isResolved(p: ResolutionPick | undefined): boolean {
  return Boolean(p && (p.choice === 'mine' || p.choice === 'theirs' || p.choice === 'combined'));
}

export function unresolvedPaths(session: ResolutionSession): string[] {
  return session.clashes.filter((c) => !isResolved(session.picks[c.path])).map((c) => c.path);
}

/** S4 line per clash. */
export function summaryLabelKey(p: ResolutionPick | undefined, c: ResolutionClash): 'resolve.summary.combined' | 'resolve.pick.keepYours' | 'resolve.pick.keepRemoved' | 'resolve.pick.takeTeams' | 'resolve.pick.acceptRemoval' | 'resolve.summary.pending' {
  const choice = p?.choice ?? 'mine';
  if (choice === 'combined') return 'resolve.summary.combined';
  if (choice === 'mine') return rowLabels(c).mineKey;
  if (choice === 'theirs') return rowLabels(c).theirsKey;
  return 'resolve.summary.pending';
}

export function unresolvedReasonKey(p: ResolutionPick | undefined): 'resolve.reason.failed' | 'resolve.reason.cancelled' | 'resolve.reason.noOutput' | 'resolve.reason.unchanged' | 'resolve.reason.markers' | 'resolve.reason.tooLarge' | null {
  if (!p || p.choice !== 'unresolved') return null;
  switch (p.reason) {
    case 'cancelled': return 'resolve.reason.cancelled';
    case 'no-output': return 'resolve.reason.noOutput';
    case 'unchanged': return 'resolve.reason.unchanged';
    case 'markers': return 'resolve.reason.markers';
    case 'too-large': return 'resolve.reason.tooLarge';
    default: return 'resolve.reason.failed';
  }
}

function counts(session: ResolutionSession | null): { pages: number; files: number } {
  if (!session) return { pages: 0, files: 0 };
  return { pages: session.clashes.filter((c) => c.fileKind === 'page').length, files: session.clashes.length };
}

export function resolveView(phase: ResolvePhase): ResolveView {
  const base: ResolveView = { screen: 'S0', sentenceKey: 'resolve.sentence.checking', sentenceVars: {}, continueEnabled: false, acceptEnabled: false, autoReopen: false, confirmDiscard: false, pages: 0, files: 0 };
  switch (phase.kind) {
    case 'checking':
      return base;
    case 'list': {
      const s = phase.session;
      const combining = Object.values(s.picks).some((p) => p.choice === 'combining');
      const changed = s.clashes.some((c) => { const p = s.picks[c.path]; return p && p.choice !== 'mine'; });
      return { ...base, screen: 'S1', sentenceKey: 'resolve.sentence.list', ...counts(s), continueEnabled: !combining && phase.busyPath === null, confirmDiscard: changed };
    }
    case 'combining':
      return { ...base, screen: 'S2', sentenceKey: 'resolve.sentence.combining', sentenceVars: { path: phase.path }, ...counts(phase.session), confirmDiscard: true };
    case 'check':
      return { ...base, screen: 'S3', sentenceKey: 'resolve.sentence.check', sentenceVars: { path: phase.path }, ...counts(phase.session), confirmDiscard: true };
    case 'summary': {
      const s = phase.session;
      return { ...base, screen: 'S4', sentenceKey: 'resolve.sentence.summary', ...counts(s), acceptEnabled: s.state === 'ready' && unresolvedPaths(s).length === 0 && !phase.accepting, confirmDiscard: true };
    }
    case 'accepted':
      return { ...base, screen: 'done', sentenceKey: 'resolve.sentence.accepted', sentenceVars: { count: phase.files }, files: phase.files };
    case 'error': {
      const c = counts(phase.session);
      switch (phase.code) {
        case 'GITLAB_CONFLICTS_GIT_TOO_OLD': return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.tooOld', ...c };
        case 'WORK_LINE_BUSY': return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.busy', ...c };
        case 'RESOLVE_TEAM_MOVED': return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.teamMoved', ...c, autoReopen: true };
        case 'HISTORY_REF_MOVED': return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.moved', ...c, autoReopen: true };
        case 'RESOLVE_UNSAVED_EDITS': {
          const paths = Array.isArray(phase.details?.paths) ? (phase.details!.paths as string[]) : [];
          return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.unsavedEdits', sentenceVars: { paths: paths.join(', ') }, ...c };
        }
        case 'RESOLVE_NO_CLASHES': return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.noClashes', ...c };
        default: return { ...base, screen: 'error', sentenceKey: 'resolve.sentence.error', sentenceVars: { message: phase.message }, ...c };
      }
    }
    default:
      return base;
  }
}

/**
 * The two side labels of a clash, composed in code from separate nouns so no
 * locale's punctuation is post-processed: "Team version (Chen, Sep 10)" /
 * "Your work (today)". A side with no recorded request shows the bare noun.
 */
export function sideLabels(c: Pick<ResolutionClash, 'prompts'> | null, nouns: { team: string; mine: string; today: string }, fmtWhen: (ts: number) => string): { theirs: string; mine: string } {
  const t = c?.prompts.theirs ?? null;
  const m = c?.prompts.mine ?? null;
  const theirsDetail = t ? [t.actor.displayName, fmtWhen(t.createdAt)].filter((x) => x && x.trim().length > 0).join(', ') : '';
  return {
    theirs: theirsDetail ? `${nouns.team} (${theirsDetail})` : nouns.team,
    mine: `${nouns.mine} (${m ? fmtWhen(m.createdAt) : nouns.today})`,
  };
}
