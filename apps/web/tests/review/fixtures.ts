// F14f web review fixtures — one DTO builder shared by W-rv-a/b/c and W-notif.

import type { ProjectReview, ProjectVersionId, ReviewApprover } from '@open-design/contracts';

export const BASE = 'b'.repeat(40) as ProjectVersionId;
export const LINE_HEAD = 'c'.repeat(40) as ProjectVersionId;
export const TEAM_HEAD = 'd'.repeat(40) as ProjectVersionId;

export const approver = (over: Partial<ReviewApprover> = {}): ReviewApprover => ({
  gitlabId: 101, username: 'chen', displayName: 'Chen', approvedAt: '2026-09-08T10:00:00.000Z', staleApproval: false, ...over,
});

/** Opened review by Mei, one page each added / changed / removed, nobody approved, required 1, requester may publish once approved. */
export function review(over: Partial<ProjectReview> = {}): ProjectReview {
  return {
    iid: 12,
    state: 'opened',
    title: 'Pricing & new hero',
    note: '',
    author: { kind: 'user', displayName: 'Mei', gitlabId: 202 },
    line: { title: "Mei's work", slug: 'main' },
    mergeBase: BASE,
    lineHead: LINE_HEAD,
    teamHead: TEAM_HEAD,
    changes: [
      { path: 'pricing.html', status: 'A', kind: 'page', compare: { from: null, to: LINE_HEAD } },
      { path: 'index.html', status: 'M', kind: 'page', compare: { from: BASE, to: LINE_HEAD } },
      { path: 'old-hero.svg', status: 'D', kind: 'asset', compare: { from: BASE, to: null } },
    ],
    approvals: { required: 1, policy: 'requires_approval', approvedBy: [], count: 0, self: false, author: false },
    requestedChanges: [],
    conflicts: { blocked: false, paths: [] },
    canApprove: true,
    canUnapprove: false,
    canMerge: false,
    mergeBlockedBy: 'approvals',
    webUrl: 'https://gitlab.example.test/team/checkout/-/merge_requests/12',
    pagesUrl: null,
    updatedAt: 1_757_325_600_000,
    ...over,
  };
}

const LIVE_PAGES = ['checkout.html', 'index.html', 'pricing.html'];
const liveAdded = (path: string, kind: ProjectReview['changes'][number]['kind'], affectsPages?: string[]): ProjectReview['changes'][number] => ({
  path, status: 'A', kind, compare: { from: null, to: LINE_HEAD }, ...(affectsPages ? { affectsPages } : {}),
});

/** B18: the 2026-10-28 live review — a 3-page prototype added with 11 shared files (styles, scripts, fonts, logos, flow). */
export function liveReview(over: Partial<ProjectReview> = {}): ProjectReview {
  return review({
    changes: [
      liveAdded('assets/fonts/inter.otf', 'asset', LIVE_PAGES),
      liveAdded('assets/fonts/inter.svg', 'asset'),
      liveAdded('assets/logo/logo.svg', 'asset', LIVE_PAGES),
      liveAdded('checkout.html', 'page'),
      liveAdded('cloud-host.css', 'code', LIVE_PAGES),
      liveAdded('cloud-host.js', 'code', LIVE_PAGES),
      liveAdded('icons.css', 'code', LIVE_PAGES),
      liveAdded('index.html', 'page'),
      liveAdded('interactions.css', 'code', LIVE_PAGES),
      liveAdded('interactions.js', 'code', LIVE_PAGES),
      liveAdded('od-flow/flow.json', 'code'),
      liveAdded('preview/app-shell.css', 'code', LIVE_PAGES),
      liveAdded('pricing.html', 'page'),
      liveAdded('tokens.css', 'code', LIVE_PAGES),
    ],
    ...over,
  });
}
