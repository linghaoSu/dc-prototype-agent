import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicGitLabComment, PublicGitLabCommentWriteRequest } from '@open-design/contracts';

import {
  createPublicGitLabProjectComment,
  deletePublicGitLabProjectComment,
  fetchPublicGitLabProjectComments,
  publicGitLabProjectCommentsUrl,
  publicGitLabProjectFileUrl,
  publicGitLabProjectPageUrl,
  publicGitLabProjectUrl,
  updatePublicGitLabProjectComment,
} from '../../src/providers/registry';

const input: PublicGitLabCommentWriteRequest = {
  target: {
    filePath: 'pages/home page.html',
    elementId: 'public-file',
    selector: 'html',
    label: 'Home',
    text: '',
    position: { x: 0, y: 0, width: 0, height: 0 },
    htmlHint: '',
  },
  note: 'Looks good',
};

const comment: PublicGitLabComment = {
  id: 'comment/1',
  projectId: 'project/a',
  target: input.target,
  note: input.note,
  createdAt: 1,
  updatedAt: 2,
  canEdit: true,
  author: { role: 'current-user', isCurrentUser: true },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('public GitLab project transport', () => {
  it('builds canonical project, file, page, and comment URLs without a share capability', () => {
    expect(publicGitLabProjectUrl('project/a')).toBe('/api/public/gitlab/projects/project%2Fa');
    expect(publicGitLabProjectFileUrl('project/a', 'pages/home page.html')).toBe(
      '/api/public/gitlab/projects/project%2Fa/files/pages/home%20page.html',
    );
    expect(publicGitLabProjectPageUrl('project/a', 'pages/home page.html')).toBe(
      '/projects/project%2Fa/files/preview/pages/home%20page.html',
    );
    expect(publicGitLabProjectCommentsUrl('project/a', 'comment/1')).toBe(
      '/api/public/gitlab/projects/project%2Fa/comments/comment%2F1',
    );
  });

  it('accepts only the safe public comment projection and rejects internal preview rows', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ comments: [comment] }))
      .mockResolvedValueOnce(Response.json({ comments: [{
        ...comment,
        conversationId: 'private-conversation',
        authorMemberId: 'private-member',
      }] }));
    vi.stubGlobal('fetch', fetch);

    await expect(fetchPublicGitLabProjectComments('project/a')).resolves.toEqual({ kind: 'ok', comments: [comment] });
    await expect(fetchPublicGitLabProjectComments('project/a')).resolves.toEqual({ kind: 'error' });
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/public/gitlab/projects/project%2Fa/comments',
      { cache: 'no-store' },
    );
  });

  it('uses the signed-in collection and item routes for create, update, and delete', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ comment }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ comment }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);

    await expect(createPublicGitLabProjectComment('project/a', input)).resolves.toEqual({ kind: 'ok', comment });
    await expect(updatePublicGitLabProjectComment('project/a', 'comment/1', input)).resolves.toEqual({ kind: 'ok', comment });
    await expect(deletePublicGitLabProjectComment('project/a', 'comment/1')).resolves.toEqual({ kind: 'ok' });

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      '/api/public/gitlab/projects/project%2Fa/comments',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(input) }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/public/gitlab/projects/project%2Fa/comments/comment%2F1',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify(input) }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      '/api/public/gitlab/projects/project%2Fa/comments/comment%2F1',
      { method: 'DELETE' },
    );
  });

  it('preserves a principal-required response so the public page can show its login CTA', async () => {
    const fetch = vi.fn(async () => Response.json({
      error: { code: 'PRINCIPAL_REQUIRED', details: { loginPath: '/api/auth/login' } },
    }, { status: 401 }));
    vi.stubGlobal('fetch', fetch);

    await expect(fetchPublicGitLabProjectComments('project/a')).resolves.toEqual({ kind: 'principal-required' });
    await expect(createPublicGitLabProjectComment('project/a', input)).resolves.toEqual({ kind: 'principal-required' });
    await expect(updatePublicGitLabProjectComment('project/a', 'comment/1', input)).resolves.toEqual({ kind: 'principal-required' });
    await expect(deletePublicGitLabProjectComment('project/a', 'comment/1')).resolves.toEqual({ kind: 'principal-required' });
  });
});
