// F14e web test fixtures — a `/work` DTO with team, own, an editing teammate
// and a published teammate. Refs are opaque tokens: tests assert they never render.
import type { ProjectVersionId, ProjectVersionSummary, ProjectWorkResponse, TeamRef, WorkLine } from '@open-design/contracts';

export const DAY = 86_400_000;
export const NOW = 1_757_500_000_000;
export const T_HEAD = 'b'.repeat(40) as ProjectVersionId;
export const A_HEAD = 'a'.repeat(40) as ProjectVersionId;
export const M_HEAD = 'c'.repeat(40) as ProjectVersionId;
export const C_HEAD = 'd'.repeat(40) as ProjectVersionId;

export const summary = (versionId: ProjectVersionId, title: string, who: string, createdAt: number): ProjectVersionSummary => ({
  versionId, kind: 'run', title, createdAt, actor: { kind: 'user', displayName: who }, isCurrent: false,
  files: { added: 0, modified: 1, deleted: 0, renamed: 0, pages: ['index.html'], pagesTruncated: false }, contended: false, skipped: [],
});

export const team: WorkLine = { ref: 'main' as TeamRef, kind: 'team', owner: null, title: 'main', slug: null, head: summary(T_HEAD, 'Publish hero', 'Mei', NOW - DAY), aheadOfTeam: 0, behindTeam: 0, isCurrent: false, publish: null, mergedInto: null, pagesUrl: null, presence: [] };
export const mine: WorkLine = { ref: 'od/42-ada/main' as TeamRef, kind: 'mine', owner: { kind: 'user', displayName: 'Ada' }, title: 'Your work', slug: 'main', head: summary(A_HEAD, 'Hero', 'Ada', NOW - 60_000), aheadOfTeam: 3, behindTeam: 2, isCurrent: true, publish: null, mergedInto: null, pagesUrl: 'https://pages.example.test/p/od-42-ada-main/', presence: [] };
export const mei: WorkLine = { ref: 'od/12-mei/main' as TeamRef, kind: 'teammate', owner: { kind: 'user', displayName: 'Mei' }, title: 'main', slug: 'main', head: summary(M_HEAD, 'Pricing', 'Mei', NOW - 3 * DAY), aheadOfTeam: 2, behindTeam: 1, isCurrent: false, publish: { iid: 4, state: 'in-review', approvals: 0, required: 1, canMerge: false, webUrl: 'https://gitlab.example.test/g/p/-/merge_requests/4', updatedAt: NOW }, mergedInto: null, pagesUrl: null, presence: [{ memberId: 'm-mei', displayName: 'Mei', avatarUrl: null, mode: 'editing', heartbeatAt: new Date(NOW).toISOString() }] };
export const chen: WorkLine = { ref: 'od/13-chen/main' as TeamRef, kind: 'teammate', owner: { kind: 'user', displayName: 'Chen' }, title: 'main', slug: 'main', head: summary(C_HEAD, 'Footer', 'Chen', NOW - 5 * DAY), aheadOfTeam: 0, behindTeam: 0, isCurrent: false, publish: null, mergedInto: { versionId: T_HEAD, at: NOW }, pagesUrl: null, presence: [] };

export const WORK: ProjectWorkResponse = { team, mine: [mine], teammates: [mei, chen], fetchedAt: NOW, throttled: false, presenceStale: false, sync: { state: 'pushed', lastPushVersionId: A_HEAD, ownHead: A_HEAD, pushFailures: 0, lastErrorCode: null } };
export const IN_SYNC: ProjectWorkResponse = { ...WORK, mine: [{ ...mine, aheadOfTeam: 0, behindTeam: 0 }] };

export const HEX40 = /[0-9a-f]{40}/u;
export const REF_RE = /\bod\/\d+-[a-z0-9._-]+\/[a-z0-9-]+/u;
