// F14e K1/§5.2 — a GitLab-backed team project is written per member (own
// clone, own line): a verified member of the bound workspace who is not the
// creator may write files; a CAS team mirror keeps the single-writer rule;
// a foreign-workspace claim and a frozen row still fail closed.
import { describe, expect, it, vi } from 'vitest';

import { createAuthorizeProjectRequest } from '../../src/collab/project-request-authority.js';

function request(workspaceId: string, memberId: string) {
  const headers: Record<string, string> = { 'x-od-workspace-id': workspaceId, 'x-od-workspace-member-id': memberId };
  return { query: {}, principal: { kind: 'user' }, get(name: string) { return headers[name.toLowerCase()]; } };
}

describe('per-member writes on GitLab-backed projects (F14e K1)', () => {
  const row = { workspaceId: 'ws-100', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: 'mem-u' };
  const make = (gitlabIds: Set<string>) => {
    const sendApiError = vi.fn();
    const authorize = createAuthorizeProjectRequest({
      db: {}, getWorkspaceProject: () => row, getWorkspaceProjectByProjectId: () => row, denyUnboundProjects: true,
      isPerMemberWriteProject: (_db, projectId) => gitlabIds.has(projectId), sendApiError,
    });
    return { authorize, sendApiError };
  };

  it('a non-creator member may write a GitLab project but not a CAS mirror', async () => {
    const { authorize, sendApiError } = make(new Set(['gl']));
    const res = {} as never;
    await expect(authorize(request('ws-100', 'mem-v'), res, 'gl', { mode: 'write', capability: 'writeFiles' })).resolves.toBe(true);
    await expect(authorize(request('ws-100', 'mem-u'), res, 'gl', { mode: 'write', capability: 'writeFiles' })).resolves.toBe(true);
    await expect(authorize(request('ws-100', 'mem-v'), res, 'cas', { mode: 'write', capability: 'writeFiles' })).resolves.toBe(false);
    expect(sendApiError).toHaveBeenLastCalledWith(expect.anything(), 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', expect.any(String));
    // Reads are unchanged; a foreign workspace is still refused on the GitLab project.
    await expect(authorize(request('ws-100', 'mem-v'), res, 'gl', { mode: 'read' })).resolves.toBe(true);
    await expect(authorize(request('ws-200', 'mem-v'), res, 'gl', { mode: 'write', capability: 'writeFiles' })).resolves.toBe(false);
  });

  it('own-line writes only: rename/metadata, delete and duplicate stay with the creator on a GitLab project (2026-10-29)', async () => {
    const { authorize, sendApiError } = make(new Set(['gl']));
    const res = {} as never;
    for (const capability of ['rename', 'delete', 'duplicate'] as const) {
      await expect(authorize(request('ws-100', 'mem-v'), res, 'gl', { mode: 'write', capability })).resolves.toBe(false);
      expect(sendApiError).toHaveBeenLastCalledWith(expect.anything(), 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', expect.any(String));
      await expect(authorize(request('ws-100', 'mem-u'), res, 'gl', { mode: 'write', capability })).resolves.toBe(true);
    }
    // Comments keep their own team-wide rule.
    await expect(authorize(request('ws-100', 'mem-v'), res, 'gl', { mode: 'write', capability: 'comment' })).resolves.toBe(true);
  });

  it('single-user (no isPerMemberWriteProject) keeps the creator-only rule byte for byte', async () => {
    const sendApiError = vi.fn();
    const authorize = createAuthorizeProjectRequest({ db: {}, getWorkspaceProject: () => row, getWorkspaceProjectByProjectId: () => row, sendApiError });
    await expect(authorize(request('ws-100', 'mem-v'), {} as never, 'gl', { mode: 'write', capability: 'writeFiles' })).resolves.toBe(false);
  });
});
