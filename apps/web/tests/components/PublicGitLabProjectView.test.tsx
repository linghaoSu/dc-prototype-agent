// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  AuthMeResponse,
  Project,
  PublicGitLabComment,
  PublicGitLabProjectResponse,
} from '@open-design/contracts';

import { PublicGitLabProjectView } from '../../src/components/PublicGitLabProjectView';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';

const project: Project = {
  id: 'ds-public',
  name: 'DCE 6 Console',
  skillId: null,
  designSystemId: 'dce6-console',
  createdAt: 1,
  updatedAt: 2,
  workspaceId: null,
  publicReadOnly: true,
};

const response: PublicGitLabProjectResponse = {
  project: { ...project, publicReadOnly: true, workspaceId: null },
  gitlab: {
    provider: 'gitlab',
    projectId: 123,
    pathWithNamespace: 'example-org/examples/dce6-console',
    webUrl: 'https://gitlab.example.test/example-org/examples/dce6-console',
    defaultBranch: 'main',
    visibility: 'public',
    namespaceId: 55,
  },
  entries: [
    { name: 'assets', path: 'assets', type: 'tree', mode: '040000' },
    { name: 'app-card-layout.html', path: 'app-card-layout.html', type: 'blob', mode: '100644' },
    { name: 'tokens.css', path: 'styles/tokens.css', type: 'blob', mode: '100644' },
  ],
};

const anonymousMe: AuthMeResponse = {
  principal: null,
  mode: 'multi-user',
  isolation: { kind: 'process', sharedProcessAcknowledged: true },
  hubOrigin: 'https://hub.example.test',
  loginPath: '/api/auth/login',
};

function signedInUser(hubUserId: string, name: string): AuthMeResponse {
  return {
    ...anonymousMe,
    principal: {
      kind: 'user',
      hubUserId,
      via: 'cookie',
      user: { id: hubUserId, email: `${hubUserId}@example.test`, name },
    },
  };
}

const signedInMe = signedInUser('user-1', 'Ada');

const target = {
  filePath: 'app-card-layout.html',
  elementId: 'public-file',
  selector: 'html',
  label: 'app-card-layout.html',
  text: '',
  position: { x: 0, y: 0, width: 0, height: 0 },
  htmlHint: '',
};

function publicComment(overrides: Partial<PublicGitLabComment> = {}): PublicGitLabComment {
  return {
    id: 'comment-1',
    projectId: project.id,
    target,
    note: 'Check the spacing',
    createdAt: 10,
    updatedAt: 10,
    canEdit: true,
    author: { role: 'current-user', isCurrentUser: true },
    ...overrides,
  };
}

function viewProps(overrides: Partial<ComponentProps<typeof PublicGitLabProjectView>> = {}) {
  return {
    project,
    routeFileName: 'preview/app-card-layout.html',
    onBack: vi.fn(),
    backLabel: 'Back',
    loadingLabel: 'Loading',
    unavailableLabel: 'Unavailable',
    retryLabel: 'Retry',
    ...overrides,
  };
}

beforeEach(() => {
  authSessionStore.reset();
});

afterEach(() => {
  cleanup();
  authSessionStore.reset();
  vi.unstubAllGlobals();
});

it('keeps project and file reads anonymous, shows a login CTA, and never requests comments', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: anonymousMe }));
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(response), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));
  const navigate = vi.fn();
  vi.stubGlobal('fetch', fetch);

  const { container } = render(<PublicGitLabProjectView {...viewProps({ navigate })} />);

  await waitFor(() => expect(container.querySelector('[data-public-gitlab-project="ds-public"]')).toBeTruthy());

  expect(screen.getByRole('link', { name: response.gitlab.pathWithNamespace })).toHaveAttribute(
    'href',
    response.gitlab.webUrl,
  );
  expect(screen.getByRole('link', { name: 'app-card-layout.html' })).toHaveAttribute(
    'href',
    '/projects/ds-public/files/preview/app-card-layout.html',
  );
  expect(screen.getByTitle('app-card-layout.html')).toHaveAttribute(
    'src',
    '/api/public/gitlab/projects/ds-public/files/app-card-layout.html',
  );
  expect(screen.getByTitle('app-card-layout.html')).toHaveAttribute('sandbox', 'allow-scripts');
  expect(screen.getByTestId('public-comment-login')).toHaveTextContent(/^Sign in with GitLab to comment$/);
  fireEvent.click(screen.getByTestId('public-comment-login'));
  expect(navigate).toHaveBeenCalledWith('/api/auth/login?next=%2F');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    '/api/public/gitlab/projects/ds-public',
    { cache: 'no-store' },
  );
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/comments'))).toBe(false);
});

it('loads comments only for a signed-in Native Hub user and uses the protected create, edit, and delete routes', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: signedInMe }));
  let current = publicComment();
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/public/gitlab/projects/ds-public' && method === 'GET') {
      return Response.json(response);
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments' && method === 'GET') {
      return Response.json({ comments: [current] });
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments/comment-1' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body)) as { note: string };
      current = publicComment({ note: body.note, updatedAt: 20 });
      return Response.json({ comment: current });
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { note: string };
      return Response.json({ comment: publicComment({ id: 'comment-2', note: body.note, createdAt: 30, updatedAt: 30 }) }, { status: 201 });
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments/comment-2' && method === 'DELETE') {
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'unexpected request' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetch);

  render(<PublicGitLabProjectView {...viewProps()} />);

  await screen.findByText('Check the spacing');
  expect(screen.queryByTestId('public-comment-login')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), { target: { value: 'Spacing is fixed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Spacing is fixed');

  fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), { target: { value: 'New public note' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await screen.findByText('New public note');
  const created = document.querySelector('[data-comment-id="comment-2"]');
  expect(created).toBeTruthy();
  fireEvent.click(within(created as HTMLElement).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(document.querySelector('[data-comment-id="comment-2"]')).toBeNull());

  expect(fetch).toHaveBeenCalledWith('/api/public/gitlab/projects/ds-public/comments', { cache: 'no-store' });
  expect(fetch).toHaveBeenCalledWith(
    '/api/public/gitlab/projects/ds-public/comments/comment-1',
    expect.objectContaining({ method: 'PATCH' }),
  );
  expect(fetch).toHaveBeenCalledWith(
    '/api/public/gitlab/projects/ds-public/comments',
    expect.objectContaining({ method: 'POST' }),
  );
  expect(fetch).toHaveBeenCalledWith(
    '/api/public/gitlab/projects/ds-public/comments/comment-2',
    { method: 'DELETE' },
  );
  const publicPayloads = fetch.mock.calls
    .map(([, init]) => init?.body)
    .filter((body): body is BodyInit => body !== undefined)
    .map((body) => JSON.parse(String(body)) as Record<string, unknown>);
  for (const payload of publicPayloads) {
    expect(payload).not.toHaveProperty('conversationId');
    expect(payload).not.toHaveProperty('authorMemberId');
    expect(payload).not.toHaveProperty('hubUserId');
    expect(payload).not.toHaveProperty('ref');
  }
});

it('clears account-bound comment and editor state and refetches when the Hub user changes', async () => {
  let currentMe = signedInMe;
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: currentMe }));
  let commentReads = 0;
  let resolveSecondComments!: (response: Response) => void;
  const secondComments = new Promise<Response>((resolve) => {
    resolveSecondComments = resolve;
  });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/public/gitlab/projects/ds-public' && method === 'GET') {
      return Response.json(response);
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments' && method === 'GET') {
      commentReads += 1;
      if (commentReads === 1) {
        return Response.json({ comments: [publicComment({ note: 'Ada only' })] });
      }
      return secondComments;
    }
    return Response.json({ error: 'unexpected request' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetch);

  render(<PublicGitLabProjectView {...viewProps()} />);

  await screen.findByText('Ada only');
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('Ada only');

  currentMe = signedInUser('user-2', 'Grace');
  await act(async () => {
    await refreshAuthSession();
  });

  await waitFor(() => expect(commentReads).toBe(2));
  expect(screen.queryByText('Ada only')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Add' })).toBeVisible();

  await act(async () => {
    resolveSecondComments(Response.json({
      comments: [publicComment({
        id: 'comment-2',
        note: 'Grace only',
        author: { role: 'current-user', isCurrentUser: true },
      })],
    }));
  });
  expect(await screen.findByText('Grace only')).toBeVisible();
});

it('discards an in-flight comment mutation response after the Hub user changes', async () => {
  let currentMe = signedInMe;
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: currentMe }));
  let commentReads = 0;
  let resolveAdaMutation!: (response: Response) => void;
  const adaMutation = new Promise<Response>((resolve) => {
    resolveAdaMutation = resolve;
  });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/public/gitlab/projects/ds-public' && method === 'GET') {
      return Response.json(response);
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments' && method === 'GET') {
      commentReads += 1;
      return Response.json({
        comments: commentReads === 1
          ? [publicComment({ note: 'Ada only' })]
          : [publicComment({ id: 'comment-2', note: 'Grace only' })],
      });
    }
    if (url === '/api/public/gitlab/projects/ds-public/comments/comment-1' && method === 'PATCH') {
      return adaMutation;
    }
    return Response.json({ error: 'unexpected request' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetch);

  render(<PublicGitLabProjectView {...viewProps()} />);

  await screen.findByText('Ada only');
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Comment' }), {
    target: { value: 'Ada delayed edit' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  currentMe = signedInUser('user-2', 'Grace');
  await act(async () => {
    await refreshAuthSession();
  });
  expect(await screen.findByText('Grace only')).toBeVisible();

  await act(async () => {
    resolveAdaMutation(Response.json({
      comment: publicComment({ note: 'Ada delayed edit', updatedAt: 20 }),
    }));
  });

  expect(screen.getByText('Grace only')).toBeVisible();
  expect(screen.queryByText('Ada delayed edit')).toBeNull();
});

it('turns a stale signed-in comment session into a login CTA without hiding the public file', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: signedInMe }));
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/comments')) {
      return Response.json({ error: { code: 'PRINCIPAL_REQUIRED' } }, { status: 401 });
    }
    return Response.json(response);
  });
  vi.stubGlobal('fetch', fetch);

  render(<PublicGitLabProjectView {...viewProps()} />);

  expect(await screen.findByTitle('app-card-layout.html')).toHaveAttribute(
    'src',
    '/api/public/gitlab/projects/ds-public/files/app-card-layout.html',
  );
  expect(await screen.findByTestId('public-comment-login')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows comments for the selected file and clears a stale edit when the file changes', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: signedInMe }));
  const otherTarget = { ...target, filePath: 'styles/tokens.css', label: 'styles/tokens.css' };
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/comments')) {
      return Response.json({
        comments: [
          publicComment(),
          publicComment({ id: 'comment-2', target: otherTarget, note: 'Token note' }),
        ],
      });
    }
    return Response.json(response);
  });
  vi.stubGlobal('fetch', fetch);

  const { rerender } = render(<PublicGitLabProjectView {...viewProps()} />);
  await screen.findByText('Check the spacing');
  expect(screen.queryByText('Token note')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('Check the spacing');

  rerender(<PublicGitLabProjectView {...viewProps({ routeFileName: 'preview/styles/tokens.css' })} />);
  await screen.findByText('Token note');
  expect(screen.queryByText('Check the spacing')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Add' })).toBeVisible();
});

// B10: the bound Workspace's owner/admin moderates public comments. The view
// proves that standing with the shell's workspace headers and offers Delete
// (never Edit) on a comment the daemon marked `canDelete`.
it('lets a workspace moderator delete another user\'s comment with workspace headers', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: signedInMe }));
  const others = publicComment({
    id: 'comment-9',
    note: 'Spam spam spam',
    canEdit: false,
    canDelete: true,
    author: { role: 'signed-in-user', isCurrentUser: false },
  });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/public/gitlab/projects/ds-public' && method === 'GET') return Response.json(response);
    if (url === '/api/public/gitlab/projects/ds-public/comments' && method === 'GET') return Response.json({ comments: [others] });
    if (url === '/api/public/gitlab/projects/ds-public/comments/comment-9' && method === 'DELETE') return Response.json({ ok: true });
    return Response.json({ error: 'unexpected request' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetch);
  const workspaceContext = {
    workspaceId: 'ws-team',
    workspaceType: 'team',
    workspaceMemberId: 'wm-admin',
    role: 'admin',
    memberStatus: 'active',
    lifecycleState: 'active',
    permissions: { canShareProjects: true, canWriteSyncedFiles: true },
  } as unknown as NonNullable<ComponentProps<typeof PublicGitLabProjectView>['workspaceContext']>;

  render(<PublicGitLabProjectView {...viewProps({ workspaceContext })} />);

  const item = (await screen.findByText('Spam spam spam')).closest('[data-comment-id="comment-9"]') as HTMLElement;
  expect(within(item).getByText('Signed-in user')).toBeVisible();
  expect(within(item).queryByRole('button', { name: 'Edit' })).toBeNull();
  fireEvent.click(within(item).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(document.querySelector('[data-comment-id="comment-9"]')).toBeNull());
  const deleteCall = fetch.mock.calls.find(([, init]) => init?.method === 'DELETE');
  expect(deleteCall?.[1]?.headers).toMatchObject({
    'x-od-workspace-id': 'ws-team',
    'x-od-workspace-member-id': 'wm-admin',
  });
  const listCall = fetch.mock.calls.find(([url, init]) => String(url).endsWith('/comments') && !init?.method);
  expect(listCall?.[1]?.headers).toMatchObject({ 'x-od-workspace-id': 'ws-team' });
});

it('opens the pinned version from a share link and keeps its pages and assets on that commit', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: anonymousMe }));
  const version = 'b'.repeat(40);
  const fetch = vi.fn(async () => Response.json(response));
  vi.stubGlobal('fetch', fetch);

  const { container } = render(<PublicGitLabProjectView {...viewProps({ version })} />);
  await waitFor(() => expect(container.querySelector('[data-public-gitlab-project="ds-public"]')).toBeTruthy());

  expect(fetch).toHaveBeenCalledWith(`/api/public/gitlab/projects/ds-public/versions/${version}`, { cache: 'no-store' });
  expect(screen.getByTitle('app-card-layout.html')).toHaveAttribute(
    'src',
    `/api/public/gitlab/projects/ds-public/versions/${version}/files/app-card-layout.html`,
  );
  expect(screen.getByRole('link', { name: 'app-card-layout.html' })).toHaveAttribute(
    'href',
    `/projects/ds-public/files/preview/app-card-layout.html?version=${version}`,
  );
  expect(screen.getByTestId('public-gitlab-version')).toHaveTextContent('bbbbbbbb');
});

it('falls back to the latest version, and says so, when GitLab no longer has the pinned one', async () => {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: anonymousMe }));
  const version = 'c'.repeat(40);
  const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/versions/')
    ? new Response(null, { status: 404 })
    : Response.json(response));
  vi.stubGlobal('fetch', fetch);

  render(<PublicGitLabProjectView {...viewProps({ version })} />);
  await waitFor(() => expect(screen.getByTitle('app-card-layout.html')).toHaveAttribute(
    'src',
    '/api/public/gitlab/projects/ds-public/files/app-card-layout.html',
  ));
  expect(screen.getByTestId('public-gitlab-version')).toHaveTextContent(/no longer available|不可用/u);
});
