// F14c §8 — `/api/projects/:id/gitlab/*` DTOs, error codes and the SSE event.
import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  PROJECT_GITLAB_FETCH_PATH,
  PROJECT_GITLAB_STATUS_PATH,
  type GitLabProjectMetadata,
  type ProjectGitLabFetchResponse,
  type ProjectGitLabStatus,
  type ProjectGitLabSyncChangedSsePayload,
  type ProjectHistoryAvailability,
  type ProjectMetadata,
  type PublicGitLabComment,
} from '../src/index.js';

describe('project gitlab contracts (F14c §8)', () => {
  it('exposes the route paths', () => {
    expect(PROJECT_GITLAB_STATUS_PATH('p1')).toBe('/api/projects/p1/gitlab/status');
    expect(PROJECT_GITLAB_FETCH_PATH('p1')).toBe('/api/projects/p1/gitlab/fetch');
  });

  it('declares every F14c error code', () => {
    for (const code of [
      'GITLAB_NOT_AVAILABLE_IN_LOCAL_MODE', 'GITLAB_ACTOR_REQUIRED', 'GITLAB_SESSION_REVOKED', 'GITLAB_UNAVAILABLE',
      'GITLAB_FORBIDDEN', 'GITLAB_BRANCH_NOT_OWNED', 'GITLAB_REF_INVALID', 'GITLAB_PUSH_REJECTED', 'GITLAB_CLONE_QUOTA',
      'WORK_LINE_BUSY', 'HISTORY_REPO_INVALID', 'PROJECT_NOT_GITLAB', 'ISOLATION_PROJECT_DIR_REQUIRED', 'ISOLATION_SCOPE_UNSUPPORTED',
    ]) {
      expect(API_ERROR_CODES).toContain(code);
    }
  });

  it('types the metadata, status, fetch response, history remote and SSE payload', () => {
    const gitlab: GitLabProjectMetadata = { provider: 'gitlab', projectId: 7, pathWithNamespace: 'g/p', webUrl: 'https://gitlab.example.test/g/p', defaultBranch: 'main', visibility: 'internal', namespaceId: 4 };
    const metadata: ProjectMetadata = { kind: 'prototype', gitlab };
    const status: ProjectGitLabStatus = {
      projectId: 'p1', gitlab,
      clone: { state: 'absent', bytes: null, lastFetchAt: null, lastPushAt: null, pushFailures: 0, lastErrorCode: null },
      defaultBranchHead: null, ownBranch: null, scopeSufficient: false,
    };
    const fetched: ProjectGitLabFetchResponse = { fetched: true, throttled: false, head: 'a'.repeat(40), updatedRefs: [], materializedFiles: 0, fetchedAt: 1 };
    const availability: ProjectHistoryAvailability = { available: true, readOnly: true, remote: { provider: 'gitlab', defaultBranch: 'main', branch: null } };
    const event: ProjectGitLabSyncChangedSsePayload = { type: 'gitlab-sync-changed', projectId: 'p1', at: 1 };
    expect(metadata.gitlab?.provider).toBe('gitlab');
    expect(status.clone.state).toBe('absent');
    expect(fetched.fetched).toBe(true);
    expect(availability.available && availability.remote?.provider).toBe('gitlab');
    expect(event.type).toBe('gitlab-sync-changed');
  });

  it('keeps the signed-in public comment projection free of internal identities and state', () => {
    const comment: PublicGitLabComment = {
      id: 'c1',
      projectId: 'p1',
      target: {
        filePath: 'index.html', elementId: 'public-file', selector: 'html', label: 'index.html', text: '',
        position: { x: 0, y: 0, width: 0, height: 0 }, htmlHint: '',
      },
      note: 'Looks good',
      createdAt: 1,
      updatedAt: 1,
      canEdit: true,
      author: { role: 'current-user', isCurrentUser: true },
    };
    expect(comment).not.toHaveProperty('conversationId');
    expect(comment).not.toHaveProperty('authorMemberId');
    expect(comment).not.toHaveProperty('hubUserId');
    expect(comment).not.toHaveProperty('status');
    expect(comment).not.toHaveProperty('ref');
  });
});
