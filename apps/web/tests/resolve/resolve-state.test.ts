// F14g W-rs-a — `resolveView` is pure: S0–S4 from the phase, Continue disabled
// while any pick is `combining`, Accept only when `ready` with nothing pending,
// labels per clash kind, Combine hidden for non-pages/binary/large/tree,
// auto-reopen on moved codes, unsaved-edit paths in the sentence vars.

import { describe, expect, it } from 'vitest';
import type { ProjectVersionId, ResolutionClash, ResolutionSession } from '@open-design/contracts';

import { isCombineEligible, resolveView, rowLabels, sideLabels, summaryLabelKey, unresolvedPaths, unresolvedReasonKey } from '../../src/runtime/resolve/resolve-state';

const A = 'a'.repeat(40);
const side = (blob = A) => ({ blob, mode: '100644' as const, size: 10 });
const clash = (over: Partial<ResolutionClash> = {}): ResolutionClash => ({ path: 'index.html', kind: 'both-changed', fileKind: 'page', mine: side(), theirs: side('b'.repeat(40)), binary: false, large: false, prompts: { mine: null, theirs: null }, ...over });
const session = (over: Partial<ResolutionSession> = {}): ResolutionSession => ({
  id: 's1', projectId: 'p1', ownHead: 'c'.repeat(40) as ProjectVersionId, teamHead: 'd'.repeat(40) as ProjectVersionId, mergeBase: 'e'.repeat(40) as ProjectVersionId,
  clashes: [clash(), clash({ path: 'styles/tokens.css', fileKind: 'code' })], autoKept: ['app.js'],
  picks: { 'index.html': { choice: 'mine' }, 'styles/tokens.css': { choice: 'mine' } }, staging: 'f'.repeat(40), pending: 0, state: 'ready',
  extraWrites: [], createdAt: 1, updatedAt: 1, expiresAt: 2, ...over,
});

describe('resolveView (F14g §8)', () => {
  it('S0 → S1 with counts; Continue disabled while combining; Cancel confirms once a pick differs from the default', () => {
    expect(resolveView({ kind: 'checking' })).toMatchObject({ screen: 'S0', sentenceKey: 'resolve.sentence.checking' });
    const s = session();
    expect(resolveView({ kind: 'list', session: s, busyPath: null })).toMatchObject({ screen: 'S1', pages: 1, files: 2, continueEnabled: true, confirmDiscard: false });
    expect(resolveView({ kind: 'list', session: s, busyPath: 'index.html' })).toMatchObject({ continueEnabled: false });
    const combining = session({ picks: { ...s.picks, 'index.html': { choice: 'combining', runId: 'r', conversationId: 'c' } }, state: 'combining', pending: 1 });
    expect(resolveView({ kind: 'list', session: combining, busyPath: null })).toMatchObject({ continueEnabled: false, confirmDiscard: true });
    expect(resolveView({ kind: 'list', session: session({ picks: { ...s.picks, 'styles/tokens.css': { choice: 'theirs' } } }), busyPath: null }).confirmDiscard).toBe(true);
  });
  it('S2/S3 carry the path; S4 Accept only when ready with nothing pending', () => {
    const s = session();
    expect(resolveView({ kind: 'combining', session: s, path: 'index.html' })).toMatchObject({ screen: 'S2', sentenceVars: { path: 'index.html' } });
    expect(resolveView({ kind: 'check', session: s, path: 'index.html' })).toMatchObject({ screen: 'S3' });
    expect(resolveView({ kind: 'summary', session: s, accepting: false })).toMatchObject({ screen: 'S4', acceptEnabled: true });
    expect(resolveView({ kind: 'summary', session: s, accepting: true }).acceptEnabled).toBe(false);
    const pending = session({ picks: { ...s.picks, 'index.html': { choice: 'unresolved', reason: 'markers' } }, state: 'picking', pending: 1 });
    expect(resolveView({ kind: 'summary', session: pending, accepting: false }).acceptEnabled).toBe(false);
    expect(unresolvedPaths(pending)).toEqual(['index.html']);
    expect(unresolvedReasonKey(pending.picks['index.html'])).toBe('resolve.reason.markers');
    expect(summaryLabelKey(pending.picks['index.html'], pending.clashes[0]!)).toBe('resolve.summary.pending');
    expect(summaryLabelKey({ choice: 'combined', blob: A, runId: 'r' }, pending.clashes[0]!)).toBe('resolve.summary.combined');
    expect(resolveView({ kind: 'accepted', files: 4 })).toMatchObject({ screen: 'done', sentenceVars: { count: 4 } });
  });
  it('labels per kind; Combine only for non-binary, non-large pages', () => {
    expect(rowLabels(clash())).toMatchObject({ kindKey: 'resolve.kind.bothChanged', mineKey: 'resolve.pick.keepYours', theirsKey: 'resolve.pick.takeTeams', preview: 'iframe', combineAllowed: true });
    expect(rowLabels(clash({ kind: 'mine-deleted', mine: null }))).toMatchObject({ kindKey: 'resolve.kind.mineDeleted', mineKey: 'resolve.pick.keepRemoved', theirsKey: 'resolve.pick.takeTeams' });
    expect(rowLabels(clash({ kind: 'theirs-deleted', theirs: null }))).toMatchObject({ kindKey: 'resolve.kind.theirsDeleted', theirsKey: 'resolve.pick.acceptRemoval' });
    expect(rowLabels(clash({ path: 'tokens.css', fileKind: 'code' }))).toMatchObject({ preview: 'text', combineAllowed: false });
    expect(rowLabels(clash({ path: 'hero.png', fileKind: 'asset', binary: true }))).toMatchObject({ preview: 'binary', combineAllowed: false });
    expect(isCombineEligible(clash({ large: true }))).toBe(false);
    expect(isCombineEligible(clash({ kind: 'tree' }))).toBe(false);
    expect(isCombineEligible(clash({ kind: 'both-added' }))).toBe(true);
  });
  it('error codes → sentences; moved codes auto-reopen; unsaved paths in vars', () => {
    const e = (code: string, details?: Record<string, unknown>) => resolveView({ kind: 'error', code, message: 'm', details: details ?? null, session: session() });
    expect(e('GITLAB_CONFLICTS_GIT_TOO_OLD')).toMatchObject({ screen: 'error', sentenceKey: 'resolve.sentence.tooOld', autoReopen: false });
    expect(e('WORK_LINE_BUSY').sentenceKey).toBe('resolve.sentence.busy');
    expect(e('RESOLVE_TEAM_MOVED')).toMatchObject({ sentenceKey: 'resolve.sentence.teamMoved', autoReopen: true });
    expect(e('HISTORY_REF_MOVED')).toMatchObject({ sentenceKey: 'resolve.sentence.moved', autoReopen: true });
    expect(e('RESOLVE_UNSAVED_EDITS', { paths: ['index.html', 'a.css'] })).toMatchObject({ sentenceKey: 'resolve.sentence.unsavedEdits', sentenceVars: { paths: 'index.html, a.css' } });
    expect(e('RESOLVE_NO_CLASHES').sentenceKey).toBe('resolve.sentence.noClashes');
    expect(e('GITLAB_UNAVAILABLE')).toMatchObject({ sentenceKey: 'resolve.sentence.error', sentenceVars: { message: 'm' } });
  });

  it('sideLabels composes the pane labels from separate nouns (no punctuation post-processing): both, one, and no recorded request', () => {
    const actor = { hubUserId: 'u', displayName: 'Chen', kind: 'user' } as never;
    const nouns = { team: '团队版本', mine: '你的工作', today: '今天' };
    const when = (ts: number) => (ts === 1 ? 'Sep 10' : 'Sep 11');
    expect(sideLabels({ prompts: { mine: { runId: 'a', versionId: 'x' as never, actor, createdAt: 2, excerpt: '' }, theirs: { runId: 'b', versionId: 'y' as never, actor, createdAt: 1, excerpt: '' } } }, nouns, when))
      .toEqual({ theirs: '团队版本 (Chen, Sep 10)', mine: '你的工作 (Sep 11)' });
    // No request behind either side: bare team noun, "today" for mine — never "团队版本(,)" / "()"
    expect(sideLabels({ prompts: { mine: null, theirs: null } }, nouns, when)).toEqual({ theirs: '团队版本', mine: '你的工作 (今天)' });
    expect(sideLabels(null, { team: 'Team version', mine: 'Your work', today: 'today' }, when)).toEqual({ theirs: 'Team version', mine: 'Your work (today)' });
    for (const l of Object.values(sideLabels({ prompts: { mine: null, theirs: null } }, nouns, when))) expect(l).not.toMatch(/\(\s*[,、，]|\(\)|（）/u);
  });
});
