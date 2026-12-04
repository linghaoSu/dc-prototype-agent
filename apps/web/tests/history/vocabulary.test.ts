// W1 — H9: no git vocabulary in any `projectHistory.*` value across every
// locale, and the rendered panel never shows a hex id.

import { describe, expect, it } from 'vitest';

import { DICTS } from '../../src/i18n';
import { LOCALES } from '../../src/i18n/types';

const GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout)\b/iu;
// F14d: the team-work namespaces extend H9 with merge/push/pull/clone/MR/repo (parent §5.0).
const TEAM_GIT_WORDS = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u;
const TEAM_NAMESPACES = ['newProject.where', 'teamWork.', 'publish.', 'review.'];

/** F14f §8 — the review page's keys; every locale must carry all of them. */
const REVIEW_KEYS = ['title', 'toTeam', 'approvals', 'approvalsReady', 'added', 'changed', 'removed', 'renamed', 'textChanges', 'open', 'openPreview', 'openInGitLab', 'approve', 'withdrawApproval', 'askForChanges', 'askForChangesTitle', 'notePlaceholder', 'send', 'publishNow', 'publishNowHint', 'approveHint', 'waitingMore', 'someoneElse', 'youApproved', 'approvedBy', 'approvedEarlierVersion', 'changesRequestedBy', 'conflicts', 'conflictsHint', 'moved', 'refresh', 'published', 'openTeamVersion', 'refused', 'busyLine', 'updateFromYourWork', 'viewReview', 'busy', 'notFound', 'error', 'close', 'notify.opened', 'notify.updated', 'notify.approved', 'notify.changesRequested', 'notify.merged'];

describe('project history vocabulary (W1)', () => {
  it('every projectHistory.* value in every locale avoids git words', () => {
    expect(LOCALES).toHaveLength(2);
    for (const locale of LOCALES) {
      const entries = Object.entries(DICTS[locale]).filter(([k]) => k.startsWith('projectHistory.'));
      expect(entries.length, locale).toBeGreaterThan(60);
      for (const [key, value] of entries) {
        expect(String(value), `${locale} ${key}`).not.toMatch(GIT_WORDS);
      }
    }
  });

  it('F14e: the ~30 teamWork.* switcher keys exist in every locale and avoid git words', () => {
    const required = ['someonesWork', 'teammates', 'inSync', 'aheadOfTeam', 'teamMoved', 'updatedBy', 'editingNow', 'runningNow', 'viewingNow', 'viewingLine', 'viewingTeam', 'readOnly', 'backToYourWork', 'compareWithYourWork', 'copyPagesFromHere', 'copySheetTitle', 'copyStillWorking', 'copyAnyway', 'copyDone', 'copiedFrom', 'identical', 'published', 'publishedOn', 'presenceStale', 'startNewLine', 'compareTwoVersions', 'lineChangedMeanwhile', 'inReview'];
    for (const locale of LOCALES) {
      const dict = DICTS[locale] as unknown as Record<string, string | undefined>;
      for (const key of required) {
        const value = dict[`teamWork.${key}`];
        expect(typeof value, `${locale} teamWork.${key}`).toBe('string');
        expect((value ?? '').replace(/GitLab/gu, ''), `${locale} teamWork.${key}`).not.toMatch(TEAM_GIT_WORDS);
      }
    }
  });

  it('F14d: every newProject.where* / teamWork.* / publish.* value avoids git words in every locale', () => {
    for (const locale of LOCALES) {
      const entries = Object.entries(DICTS[locale]).filter(([k]) => TEAM_NAMESPACES.some((ns) => k.startsWith(ns)));
      expect(entries.length, locale).toBeGreaterThan(60);
      for (const [key, value] of entries) {
        // "GitLab" is the one allowed product noun ("Open in GitLab ↗", the connect hint, the refused sentence).
        const text = String(value).replace(/GitLab/gu, '');
        expect(text, `${locale} ${key}`).not.toMatch(TEAM_GIT_WORDS);
      }
    }
  });

  it('F14f (W-vocab): every review.* key exists in every locale, teamWork.viewReview too, and all values avoid git words', () => {
    for (const locale of LOCALES) {
      const dict = DICTS[locale] as unknown as Record<string, string | undefined>;
      for (const key of [...REVIEW_KEYS.map((k) => `review.${k}`), 'teamWork.viewReview']) {
        const value = dict[key];
        expect(typeof value, `${locale} ${key}`).toBe('string');
        expect((value ?? '').replace(/GitLab/gu, ''), `${locale} ${key}`).not.toMatch(TEAM_GIT_WORDS);
      }
      expect(Object.keys(dict).filter((k) => k.startsWith('review.')).length, locale).toBeGreaterThanOrEqual(REVIEW_KEYS.length);
    }
  });
});
