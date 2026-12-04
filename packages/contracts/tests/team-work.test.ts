// F14e §3.4 — `/api/projects/:id/work` DTOs, presence `ref`/`mode`, comment
// `ref`, `mergedInto`, and the `work-changed` SSE payload. No new error codes.
import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  PROJECT_WORK_COPY_PAGES_PATH,
  PROJECT_WORK_PATH,
  isCopyPagesNeedsAcknowledgement,
  type CollabPresenceHeartbeatRequest,
  type CollabPresenceMember,
  type CopyPagesRequest,
  type CopyPagesResult,
  type PreviewCommentUpsertRequest,
  type ProjectVersionId,
  type ProjectVersionSummary,
  type ProjectWorkChangedSsePayload,
  type ProjectWorkResponse,
  type TeamRef,
  type WorkLine,
} from '../src/index.js';

describe('team work contracts (F14e §3.4)', () => {
  it('exposes the route paths', () => {
    expect(PROJECT_WORK_PATH('p1')).toBe('/api/projects/p1/work');
    expect(PROJECT_WORK_COPY_PAGES_PATH('p1')).toBe('/api/projects/p1/work/copy-page');
  });

  it('reuses existing error codes only', () => {
    for (const code of ['GITLAB_BRANCH_NOT_OWNED', 'GITLAB_REF_INVALID', 'WORK_LINE_BUSY', 'HISTORY_REF_MOVED', 'HISTORY_VERSION_NOT_FOUND', 'HISTORY_REPO_READ_ONLY', 'PROJECT_SCAFFOLD_PENDING', 'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'PROJECT_NOT_GITLAB']) {
      expect(API_ERROR_CODES).toContain(code);
    }
  });

  it('types the work line, response, copy-page bodies, presence and comment ref, and the SSE payload', () => {
    const head: ProjectVersionSummary = {
      versionId: 'a'.repeat(40) as ProjectVersionId, kind: 'run', title: 'Hero', createdAt: 1, actor: { kind: 'user', displayName: 'Mei' }, isCurrent: true,
      files: { added: 0, modified: 1, deleted: 0, renamed: 0, pages: ['index.html'], pagesTruncated: false }, contended: false, skipped: [],
      mergedInto: { versionId: 'b'.repeat(40) as ProjectVersionId, at: 2 },
    };
    const line: WorkLine = {
      ref: 'od/12-mei/main' as TeamRef, kind: 'teammate', owner: { kind: 'user', displayName: 'Mei' }, title: "Mei's work", slug: 'main', head,
      aheadOfTeam: 1, behindTeam: 0, isCurrent: false, publish: null, mergedInto: null, pagesUrl: null,
      presence: [{ memberId: 'm', displayName: 'Mei', avatarUrl: null, mode: 'editing', heartbeatAt: new Date(0).toISOString() }],
    };
    const work: ProjectWorkResponse = { team: { ...line, kind: 'team', owner: null, ref: 'main' as TeamRef }, mine: [], teammates: [line], fetchedAt: null, throttled: true, presenceStale: false, sync: undefined };
    const copy: CopyPagesRequest = { fromRef: line.ref, paths: ['index.html'], acknowledgePresence: true };
    const pending: CopyPagesResult = { needsAcknowledgement: true, presence: line.presence };
    const done: CopyPagesResult = { version: head, copied: ['index.html'], skipped: [{ path: 'x.svg', reason: 'identical' }] };
    const heartbeat: CollabPresenceHeartbeatRequest = { memberId: 'm', ref: 'main', mode: 'viewing' };
    const member: CollabPresenceMember = { memberId: 'm', ref: null, mode: 'running' };
    const comment: PreviewCommentUpsertRequest = { target: { filePath: 'index.html', elementId: 'e', selector: 's', label: 'l', text: '', position: { x: 0, y: 0, width: 0, height: 0 }, htmlHint: '' }, note: 'n', ref: line.ref };
    const event: ProjectWorkChangedSsePayload = { type: 'work-changed', projectId: 'p1', at: 1 };
    expect(isCopyPagesNeedsAcknowledgement(pending)).toBe(true);
    expect(isCopyPagesNeedsAcknowledgement(done)).toBe(false);
    expect(work.teammates[0]!.presence[0]!.mode).toBe('editing');
    expect(copy.paths).toHaveLength(1);
    expect(heartbeat.mode).toBe('viewing');
    expect(member.mode).toBe('running');
    expect(comment.ref).toBe('od/12-mei/main');
    expect(event.type).toBe('work-changed');
  });
});
