import type http from 'node:http';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GitLabVisibility, PublicGitLabComment, PublicGitLabCommentWriteRequest } from '@open-design/contracts';

import {
  PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES,
  createPublicGitLabReadBudget,
  publicGitLabCommentBodyParser,
  registerPublicGitLabProjectRoutes,
  type PublicGitLabCommentRecord,
  type PublicGitLabReadBudget,
} from '../../src/routes/public-gitlab-project.js';
import type { GitLabProject } from '../../src/services/gitlab/gitlab-api.js';

const PROJECT_ID = 'public-design';
const COMMENT_INPUT: PublicGitLabCommentWriteRequest = {
  target: {
    filePath: 'app-card-layout.html',
    elementId: 'hero-title',
    selector: '#hero-title',
    label: 'Hero title',
    text: 'Public design',
    position: { x: 10, y: 20, width: 100, height: 40 },
    htmlHint: '<h1 id="hero-title">Public design</h1>',
  },
  note: 'Increase the title contrast.',
  kind: 'change',
};

function comment(id: string, authorUserId: string, input = COMMENT_INPUT): PublicGitLabCommentRecord {
  return {
    id,
    projectId: PROJECT_ID,
    authorUserId,
    input,
    createdAt: 1,
    updatedAt: 1,
  };
}

function remoteProject(
  visibility: GitLabVisibility,
  namespaceKind: 'group' | 'user' = 'group',
  namespaceId = namespaceKind === 'group' ? 1273 : 7,
): GitLabProject {
  const namespacePath = namespaceKind === 'group' ? 'example-org/examples' : 'ruby.hu';
  return {
    id: 42,
    path_with_namespace: `${namespacePath}/public-design`,
    web_url: `https://gitlab.example.test/${namespacePath}/public-design`,
    default_branch: 'main',
    empty_repo: false,
    creator_id: 7,
    visibility,
    namespace: { id: namespaceId, kind: namespaceKind, full_path: namespacePath },
  };
}

async function harness(input: {
  localVisibility?: GitLabVisibility | null | 'missing';
  remoteVisibility: GitLabVisibility;
  readBudget?: PublicGitLabReadBudget;
  namespaceKind?: 'group' | 'personal';
  namespaceId?: number;
}) {
  const app = express();
  app.use(publicGitLabCommentBodyParser);
  app.use(express.json());
  const namespaceKind = input.namespaceKind ?? 'group';
  const namespaceId = input.namespaceId ?? (namespaceKind === 'group' ? 1273 : 7);
  const namespacePath = namespaceKind === 'group' ? 'example-org/examples' : 'ruby.hu';
  const metadata = {
    kind: 'design-system',
    gitlab: {
      provider: 'gitlab',
      projectId: 42,
      pathWithNamespace: `${namespacePath}/public-design`,
      webUrl: `https://gitlab.example.test/${namespacePath}/public-design`,
      defaultBranch: 'main',
      ...(input.localVisibility === 'missing' ? {} : { visibility: input.localVisibility ?? null }),
      namespaceKind,
      namespaceId,
      groupId: namespaceKind === 'group' ? namespaceId : null,
      workspaceId: namespaceKind === 'group' ? `g${namespaceId}` : 'personal',
      pagesMode: 'path-prefix',
      pagesUrl: 'https://pages.example.test/public-design',
    },
  };
  const api = {
    publicProject: vi.fn(async () => remoteProject(input.remoteVisibility, namespaceKind === 'group' ? 'group' : 'user', namespaceId)),
    publicRepositoryTree: vi.fn(async (
      _projectId: number,
      _ref: string,
      _page: number,
      _providerUrl?: string,
    ) => [
      { id: 'a'.repeat(40), name: 'app-card-layout.html', path: 'app-card-layout.html', type: 'blob' as const, mode: '100644' },
      { id: 'b'.repeat(40), name: 'assets', path: 'assets', type: 'tree' as const, mode: '040000' },
    ]),
    publicRawFile: vi.fn(async () => ({ bytes: Buffer.from('<h1>Public design</h1>'), contentType: 'text/html' })),
  };
  const updateMetadata = vi.fn();
  const storedComments = new Map<string, PublicGitLabCommentRecord>([
    ['public-comment', comment('public-comment', 'alice')],
    ['other-comment', comment('other-comment', 'bob')],
  ]);
  let nextComment = 1;
  const comments = {
    list: vi.fn(async (_projectId, _binding, limit: number) => [...storedComments.values()].slice(0, limit)),
    create: vi.fn(async (_projectId, _binding, authorUserId: string, value: PublicGitLabCommentWriteRequest, limits: { perAuthor: number; total: number }) => {
      if (storedComments.size >= limits.total) return { status: 'limit' as const, scope: 'project' as const };
      if ([...storedComments.values()].filter((c) => c.authorUserId === authorUserId).length >= limits.perAuthor) {
        return { status: 'limit' as const, scope: 'author' as const };
      }
      const created = comment(`created-${nextComment++}`, authorUserId, value);
      storedComments.set(created.id, created);
      return { status: 'ok' as const, comment: created };
    }),
    update: vi.fn(async (_projectId, id: string, _binding, authorUserId: string, value: PublicGitLabCommentWriteRequest) => {
      const existing = storedComments.get(id);
      if (!existing) return { status: 'not-found' as const };
      if (existing.authorUserId !== authorUserId) return { status: 'forbidden' as const };
      const updated = { ...comment(id, authorUserId, value), createdAt: existing.createdAt, updatedAt: 2 };
      storedComments.set(id, updated);
      return { status: 'ok' as const, comment: updated };
    }),
    remove: vi.fn(async (_projectId, id: string, _binding, authorUserId: string, options: { moderator: boolean }) => {
      const existing = storedComments.get(id);
      if (!existing) return { status: 'not-found' as const };
      if (existing.authorUserId !== authorUserId && !options.moderator) return { status: 'forbidden' as const };
      storedComments.delete(id);
      return { status: 'ok' as const };
    }),
  };
  registerPublicGitLabProjectRoutes(app, {
    api,
    getProject: (id) => id === PROJECT_ID ? {
      id: PROJECT_ID,
      name: 'Public design',
      skillId: null,
      designSystemId: 'ds-public',
      createdAt: 1,
      updatedAt: 2,
      metadata,
    } : null,
    updateMetadata,
    currentUser: (req) => {
      if (req.get('x-test-principal') && req.get('x-test-principal') !== 'user') return null;
      const hubUserId = req.get('x-test-hub-user');
      return hubUserId ? { hubUserId } : null;
    },
    comments,
    // Test seam for the bound workspace's owner/admin: `x-test-moderator: 1`.
    canModerateComments: async (req) => req.get('x-test-moderator') === '1',
    ...(input.readBudget ? { readBudget: input.readBudget } : {}),
  });
  const server = await new Promise<http.Server>((resolve) => {
    const next = app.listen(0, '127.0.0.1', () => resolve(next));
  });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    api,
    comments,
    storedComments,
    updateMetadata,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('anonymous public GitLab project reader', () => {
  it('allows a freshly proven public repository without membership and exposes only the bounded read projection', async () => {
    const h = await harness({ localVisibility: 'internal', remoteVisibility: 'public' });
    cleanups.push(h.close);

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as Record<string, any>;
    expect(body.project).toMatchObject({ id: PROJECT_ID, workspaceId: null, publicReadOnly: true });
    expect(body.project.metadata.gitlab).toMatchObject({ visibility: 'public', workspaceId: null });
    expect(body.entries).toEqual([
      { name: 'app-card-layout.html', path: 'app-card-layout.html', type: 'blob', mode: '100644' },
      { name: 'assets', path: 'assets', type: 'tree', mode: '040000' },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/scaffoldedBy|association|clone|conversation|run/i);
    expect(h.updateMetadata).toHaveBeenCalledWith(PROJECT_ID, expect.objectContaining({
      projectId: 42,
      visibility: 'public',
      pathWithNamespace: 'example-org/examples/public-design',
      defaultBranch: 'main',
      namespaceKind: 'group',
      groupId: 1273,
      workspaceId: 'g1273',
      pagesMode: 'path-prefix',
      pagesUrl: 'https://pages.example.test/public-design',
    }));
    expect(h.api.publicProject).toHaveBeenCalledWith(42, 'https://gitlab.example.test');

    const file = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/files/app-card-layout.html`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toContain('text/html');
    expect(file.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(await file.text()).toContain('Public design');
  });

  it.each(['internal', 'private'] as const)('denies a provider-%s repository with the same 404 as absence', async (remoteVisibility) => {
    const h = await harness({ localVisibility: 'public', remoteVisibility });
    cleanups.push(h.close);

    const metadata = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    const file = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/files/app-card-layout.html`);
    expect(metadata.status).toBe(404);
    expect(file.status).toBe(404);
    expect(h.api.publicRepositoryTree).not.toHaveBeenCalled();
    expect(h.api.publicRawFile).not.toHaveBeenCalled();
    expect(h.updateMetadata).not.toHaveBeenCalled();
  });

  it('returns 503 when fresh anonymous GitLab authority is unavailable without reading or persisting project content', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicProject.mockRejectedValue(new Error('provider unavailable'));

    const metadata = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    const file = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/files/app-card-layout.html`);

    expect(metadata.status).toBe(503);
    expect(metadata.headers.get('cache-control')).toBe('no-store');
    expect(file.status).toBe(503);
    expect(file.headers.get('cache-control')).toBe('no-store');
    expect(h.api.publicProject).toHaveBeenCalledTimes(2);
    expect(h.api.publicRepositoryTree).not.toHaveBeenCalled();
    expect(h.api.publicRawFile).not.toHaveBeenCalled();
    expect(h.updateMetadata).not.toHaveBeenCalled();
  });

  it('rejects missing visibility as invalid prelaunch data instead of guessing from GitLab', async () => {
    const h = await harness({ localVisibility: 'missing', remoteVisibility: 'public' });
    cleanups.push(h.close);

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(response.status).toBe(404);
    expect(h.api.publicProject).not.toHaveBeenCalled();
  });

  it('binds personal repositories to the numeric GitLab namespace and rejects path reuse by another user', async () => {
    const h = await harness({
      localVisibility: 'public',
      remoteVisibility: 'public',
      namespaceKind: 'personal',
      namespaceId: 7,
    });
    cleanups.push(h.close);
    expect((await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`)).status).toBe(200);

    h.api.publicProject.mockResolvedValueOnce(remoteProject('public', 'user', 8));
    expect((await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`)).status).toBe(404);
    expect(h.updateMetadata).not.toHaveBeenCalled();
  });

  it('freshly revalidates visibility for every file read and closes access after a provider change', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicProject
      .mockResolvedValueOnce(remoteProject('public'))
      .mockResolvedValueOnce(remoteProject('private'));

    expect((await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`)).status).toBe(200);
    expect((await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/files/app-card-layout.html`)).status).toBe(404);
    expect(h.api.publicRawFile).not.toHaveBeenCalled();
  });

  it('serves a pinned commit only by its full id, at a path that keeps relative assets on that commit', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const version = 'a'.repeat(40);

    const tree = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/versions/${version}`);
    expect(tree.status).toBe(200);
    expect(h.api.publicRepositoryTree).toHaveBeenCalledWith(42, version, 1, 'https://gitlab.example.test');

    const file = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/versions/${version}/files/app-card-layout.html`);
    expect(file.status).toBe(200);
    expect(h.api.publicRawFile).toHaveBeenLastCalledWith(42, version, 'app-card-layout.html', expect.any(Number), 'https://gitlab.example.test');

    h.api.publicRawFile.mockClear();
    for (const ref of ['main', 'v1', 'A'.repeat(40), 'a'.repeat(39)]) {
      const refused = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/versions/${ref}/files/app-card-layout.html`);
      expect(refused.status).toBe(404);
    }
    expect(h.api.publicRawFile).not.toHaveBeenCalled();
  });

  it('sandboxes public SVG files without script privileges', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicRawFile.mockResolvedValueOnce({
      bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      contentType: 'image/svg+xml',
    });

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/files/logo.svg`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/svg+xml');
    const csp = response.headers.get('content-security-policy');
    expect(csp).toContain('sandbox;');
    expect(csp).not.toContain('allow-scripts');
  });

  it('runs a self-contained public HTML design inside a unique-origin no-network sandbox', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicRawFile.mockResolvedValueOnce({
      bytes: Buffer.from('<style>.card{color:red}</style><button onclick="this.textContent=\'done\'">Run</button><script>document.body.dataset.ready=\'1\'</script>'),
      contentType: 'text/html',
    });

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/files/app-card-layout.html`);
    expect(response.status).toBe(200);
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline' blob:");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(await response.text()).not.toContain('postMessage');
  });

  it('accepts a provider rename/default-branch change by immutable project id and refreshes local metadata', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicProject.mockResolvedValueOnce({
      ...remoteProject('public'),
      path_with_namespace: 'example-org/examples/renamed-design',
      web_url: 'https://gitlab.example.test/example-org/examples/renamed-design',
      default_branch: 'trunk',
    });

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { gitlab: { pathWithNamespace: string; defaultBranch: string } };
    expect(body.gitlab).toMatchObject({
      pathWithNamespace: 'example-org/examples/renamed-design',
      defaultBranch: 'trunk',
    });
    expect(h.updateMetadata).toHaveBeenCalledWith(PROJECT_ID, expect.objectContaining({
      pathWithNamespace: 'example-org/examples/renamed-design',
      defaultBranch: 'trunk',
    }));
  });

  it('fails closed when GitLab reports an out-of-band namespace transfer', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicProject.mockResolvedValueOnce({
      ...remoteProject('public'),
      path_with_namespace: 'other-owner/other-group/public-design',
      web_url: 'https://gitlab.example.test/other-owner/other-group/public-design',
      namespace: { id: 9981, kind: 'group', full_path: 'other-owner/other-group' },
    });

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(response.status).toBe(404);
    expect(h.api.publicRepositoryTree).not.toHaveBeenCalled();
    expect(h.updateMetadata).not.toHaveBeenCalled();
  });

  it('reads an eleventh page as a size sentinel and returns 413 instead of silently truncating', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicRepositoryTree.mockImplementation(async (_projectId: number, _ref: string, page: number, _providerUrl?: string) => Array.from({ length: 100 }, (_, index) => ({
      id: `${page}-${index}`,
      name: `file-${page}-${index}.txt`,
      path: `page-${page}/file-${index}.txt`,
      type: 'blob' as const,
      mode: '100644',
    })));

    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(response.status).toBe(413);
    expect(h.api.publicRepositoryTree).toHaveBeenCalledTimes(11);
  });

  it('rejects excess concurrent anonymous reads before allocating another file buffer', async () => {
    const h = await harness({
      localVisibility: 'public',
      remoteVisibility: 'public',
      readBudget: createPublicGitLabReadBudget({ globalConcurrency: 1, clientConcurrency: 1, projectConcurrency: 1 }),
    });
    cleanups.push(h.close);
    let start!: () => void;
    let unblock!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const held = new Promise<void>((resolve) => { unblock = resolve; });
    h.api.publicProject.mockImplementationOnce(async () => {
      start();
      await held;
      return remoteProject('public');
    });

    const first = fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    await started;
    const excess = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(excess.status).toBe(429);
    expect(excess.headers.get('retry-after')).toBe('1');
    unblock();
    expect((await first).status).toBe(200);
  });

  it('releases the anonymous read budget after a provider failure', async () => {
    const h = await harness({
      localVisibility: 'public',
      remoteVisibility: 'public',
      readBudget: createPublicGitLabReadBudget({ globalConcurrency: 1, clientConcurrency: 1, projectConcurrency: 1 }),
    });
    cleanups.push(h.close);
    h.api.publicProject.mockRejectedValueOnce(new Error('provider timed out'));

    const failed = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(failed.status).toBe(503);
    const recovered = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}`);
    expect(recovered.status).toBe(200);
  });

  it('bounds anonymous rate-window identities and admits new keys after the old window expires', () => {
    let now = 1_000;
    const budget = createPublicGitLabReadBudget({
      maxTrackedClients: 1,
      maxTrackedProjects: 1,
      now: () => now,
    });
    const release = budget.acquire('client-a', 'project-a');
    expect(release).not.toBeNull();
    release?.();

    expect(budget.acquire('client-b', 'project-b')).toBeNull();
    now += 60_000;
    const nextRelease = budget.acquire('client-b', 'project-b');
    expect(nextRelease).not.toBeNull();
    nextRelease?.();
  });

  it('requires a Native Hub user for every comment read and mutation and returns the login path', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const requests: Array<[string, RequestInit | undefined]> = [
      [`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, undefined],
      [`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
      }],
      [`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
      }],
      [`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, { method: 'DELETE' }],
    ];
    for (const [url, init] of requests) {
      const response = await fetch(url, init);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        error: { code: 'PRINCIPAL_REQUIRED', details: { loginPath: '/api/auth/login' } },
      });
    }
    expect(h.api.publicProject).not.toHaveBeenCalled();
    expect(h.comments.list).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
    expect(h.comments.update).not.toHaveBeenCalled();
    expect(h.comments.remove).not.toHaveBeenCalled();
  });

  it.each(['service', 'tool', 'local-implicit'])('rejects a %s principal even when it carries a user-shaped id', async (principal) => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      headers: { 'x-test-principal': principal, 'x-test-hub-user': 'alice' },
    });
    expect(response.status).toBe(401);
    expect(h.api.publicProject).not.toHaveBeenCalled();
  });

  it('bounds public comment pod members and numeric target fields before persistence', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const headers = { 'x-test-principal': 'user', 'x-test-hub-user': 'alice', 'content-type': 'application/json' };
    const member = {
      elementId: 'item', selector: '.item', label: 'Item', text: 'Item',
      position: { x: 0, y: 0, width: 10, height: 10 }, htmlHint: '<span>Item</span>',
    };
    const oversizedPod = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST', headers,
      body: JSON.stringify({
        ...COMMENT_INPUT,
        target: { ...COMMENT_INPUT.target, selectionKind: 'pod', memberCount: 101, podMembers: Array.from({ length: 101 }, () => member) },
      }),
    });
    const oversizedSlide = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST', headers,
      body: JSON.stringify({ ...COMMENT_INPUT, target: { ...COMMENT_INPUT.target, slideIndex: 10_001 } }),
    });
    expect(oversizedPod.status).toBe(400);
    expect(oversizedSlide.status).toBe(400);
    expect(h.api.publicProject).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
  });

  it('rejects a structurally valid public comment whose raw JSON body is too large', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const member = {
      elementId: 'x'.repeat(4_000), selector: 'x'.repeat(4_000), label: 'x'.repeat(4_000), text: 'x'.repeat(4_000),
      position: { x: 0, y: 0, width: 10, height: 10 }, htmlHint: 'x'.repeat(4_000),
    };
    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST',
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': 'alice', 'content-type': 'application/json' },
      body: JSON.stringify({
        ...COMMENT_INPUT,
        target: { ...COMMENT_INPUT.target, selectionKind: 'pod', memberCount: 4, podMembers: Array.from({ length: 4 }, () => member) },
      }),
    });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'PUBLIC_COMMENT_TOO_LARGE',
        message: 'public comment request is too large',
      },
    });
    expect(h.api.publicProject).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
  });

  it('rejects an oversized raw comment request before unknown fields reach the route', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST',
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': 'alice', 'content-type': 'application/json' },
      body: JSON.stringify({ ...COMMENT_INPUT, ignored: 'x'.repeat(PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES) }),
    });
    expect(response.status).toBe(413);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({ error: { code: 'PUBLIC_COMMENT_TOO_LARGE' } });
    expect(h.api.publicProject).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
  });

  it('proves comment target and attachment paths exist in the current public repository before persistence', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST',
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': 'alice', 'content-type': 'application/json' },
      body: JSON.stringify({
        ...COMMENT_INPUT,
        attachments: [{ path: 'private-local-only.png', name: 'private.png' }],
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'PUBLIC_COMMENT_TARGET_NOT_FOUND' } });
    expect(h.api.publicRepositoryTree).toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
  });

  it('caps each author at 20 comments so one user cannot fill a repository for everyone', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.storedComments.clear();
    for (let index = 0; index < 20; index += 1) {
      h.storedComments.set(`comment-${index}`, comment(`comment-${index}`, 'alice'));
    }
    const post = (user: string) => fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST',
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': user, 'content-type': 'application/json' },
      body: JSON.stringify(COMMENT_INPUT),
    });
    const alice = await post('alice');
    expect(alice.status).toBe(409);
    expect(await alice.json()).toMatchObject({ error: { code: 'PUBLIC_COMMENT_LIMIT', details: { scope: 'author', limit: 20 } } });
    expect(h.comments.create).toHaveBeenLastCalledWith(
      PROJECT_ID,
      { providerUrl: 'https://gitlab.example.test', gitlabProjectId: 42 },
      'alice',
      COMMENT_INPUT,
      { perAuthor: 20, total: 500 },
    );
    // A different signed-in user is unaffected by alice's quota.
    expect((await post('bob')).status).toBe(201);
    expect(h.storedComments.size).toBe(21);
  });

  it('rejects writes at the per-repository total of 500 comments', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.storedComments.clear();
    for (let index = 0; index < 500; index += 1) {
      h.storedComments.set(`comment-${index}`, comment(`comment-${index}`, `user-${index % 50}`));
    }
    const response = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST',
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': 'newcomer', 'content-type': 'application/json' },
      body: JSON.stringify(COMMENT_INPUT),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'PUBLIC_COMMENT_LIMIT', details: { scope: 'project', limit: 500 } } });
    expect(h.storedComments.size).toBe(500);
    const list = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': 'newcomer' },
    });
    expect(((await list.json()) as { comments: unknown[] }).comments).toHaveLength(500);
  });

  it('lets the bound workspace owner/admin delete any public comment and marks it deletable', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const moderator = { 'x-test-principal': 'user', 'x-test-hub-user': 'carol', 'x-test-moderator': '1' };
    const plain = { 'x-test-principal': 'user', 'x-test-hub-user': 'carol' };

    const plainList = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, { headers: plain });
    expect(((await plainList.json()) as { comments: PublicGitLabComment[] }).comments.map((c) => c.canDelete)).toEqual([false, false]);
    const modList = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, { headers: moderator });
    const modComments = ((await modList.json()) as { comments: PublicGitLabComment[] }).comments;
    expect(modComments.map((c) => [c.canDelete, c.canEdit])).toEqual([[true, false], [true, false]]);

    const denied = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, { method: 'DELETE', headers: plain });
    expect(denied.status).toBe(403);
    const removed = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, { method: 'DELETE', headers: moderator });
    expect(removed.status).toBe(200);
    expect(h.storedComments.has('public-comment')).toBe(false);
    // Moderation is delete-only: an admin still cannot rewrite someone else's words.
    const edit = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/other-comment`, {
      method: 'PATCH',
      headers: { ...moderator, 'content-type': 'application/json' },
      body: JSON.stringify(COMMENT_INPUT),
    });
    expect(edit.status).toBe(403);
  });

  it('lets a signed-in Hub user read public comments and create, edit, and delete only their own comment', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    const userHeaders = { 'x-test-principal': 'user', 'x-test-hub-user': 'alice' };

    const list = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, { headers: userHeaders });
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('no-store');
    const listed = await list.json() as { comments: PublicGitLabComment[] };
    expect(listed).toMatchObject({
      comments: [
        { id: 'public-comment', canEdit: true, author: { role: 'current-user', isCurrentUser: true } },
        { id: 'other-comment', canEdit: false, author: { role: 'signed-in-user', isCurrentUser: false } },
      ],
    });
    expect(JSON.stringify(listed)).not.toMatch(/conversationId|authorMemberId|authorUserId|hub-user/);

    const created = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST',
      headers: { ...userHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ ...COMMENT_INPUT, authorMemberId: 'hub-user:mallory', id: 'chosen-by-client', ref: 'secret' }),
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { comment: PublicGitLabComment };
    expect(createdBody.comment).toMatchObject({ canEdit: true, author: { role: 'current-user', isCurrentUser: true } });
    expect(JSON.stringify(createdBody)).not.toMatch(/conversationId|authorMemberId|authorUserId|hub-user/);
    expect(h.comments.create).toHaveBeenCalledWith(
      PROJECT_ID,
      { providerUrl: 'https://gitlab.example.test', gitlabProjectId: 42 },
      'alice',
      COMMENT_INPUT,
      { perAuthor: 20, total: 500 },
    );

    const changedInput = { ...COMMENT_INPUT, note: 'Use the accessible token.' };
    const updated = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/${createdBody.comment.id}`, {
      method: 'PATCH',
      headers: { ...userHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(changedInput),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      comment: { note: 'Use the accessible token.', canEdit: true, author: { role: 'current-user', isCurrentUser: true } },
    });

    const forbidden = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/${createdBody.comment.id}`, {
      method: 'DELETE',
      headers: { 'x-test-principal': 'user', 'x-test-hub-user': 'bob' },
    });
    expect(forbidden.status).toBe(403);

    const deleted = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/${createdBody.comment.id}`, {
      method: 'DELETE', headers: userHeaders,
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect(h.api.publicProject).toHaveBeenCalledTimes(5);
  });

  it('fails logged-in comment reads and writes closed when the repository becomes private', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'private' });
    cleanups.push(h.close);
    const headers = { 'x-test-principal': 'user', 'x-test-hub-user': 'alice' };
    const read = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, { headers });
    const create = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
    });
    const update = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
    });
    const remove = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, { method: 'DELETE', headers });
    expect(read.status).toBe(404);
    expect(create.status).toBe(404);
    expect(update.status).toBe(404);
    expect(remove.status).toBe(404);
    expect(h.api.publicProject).toHaveBeenCalledTimes(4);
    expect(h.comments.list).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
    expect(h.comments.update).not.toHaveBeenCalled();
    expect(h.comments.remove).not.toHaveBeenCalled();
  });

  it('fails logged-in comment reads and writes closed after an out-of-band namespace transfer', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicProject.mockResolvedValue({
      ...remoteProject('public'),
      path_with_namespace: 'other-owner/other-group/public-design',
      web_url: 'https://gitlab.example.test/other-owner/other-group/public-design',
      namespace: { id: 9981, kind: 'group', full_path: 'other-owner/other-group' },
    });
    const headers = { 'x-test-principal': 'user', 'x-test-hub-user': 'alice' };
    const read = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, { headers });
    const create = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
    });
    const update = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
    });
    const remove = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, { method: 'DELETE', headers });
    expect(read.status).toBe(404);
    expect(create.status).toBe(404);
    expect(update.status).toBe(404);
    expect(remove.status).toBe(404);
    expect(h.api.publicProject).toHaveBeenCalledTimes(4);
    expect(h.comments.list).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
    expect(h.comments.update).not.toHaveBeenCalled();
    expect(h.comments.remove).not.toHaveBeenCalled();
  });

  it('returns 503 for logged-in comment reads and writes when fresh GitLab authority is unavailable', async () => {
    const h = await harness({ localVisibility: 'public', remoteVisibility: 'public' });
    cleanups.push(h.close);
    h.api.publicProject.mockRejectedValue(new Error('provider unavailable'));
    const headers = { 'x-test-principal': 'user', 'x-test-hub-user': 'alice' };
    const read = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, { headers });
    const create = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
    });
    const update = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(COMMENT_INPUT),
    });
    const remove = await fetch(`${h.url}/api/public/gitlab/projects/${PROJECT_ID}/comments/public-comment`, { method: 'DELETE', headers });
    expect(read.status).toBe(503);
    expect(create.status).toBe(503);
    expect(update.status).toBe(503);
    expect(remove.status).toBe(503);
    expect(h.api.publicProject).toHaveBeenCalledTimes(4);
    expect(h.comments.list).not.toHaveBeenCalled();
    expect(h.comments.create).not.toHaveBeenCalled();
    expect(h.comments.update).not.toHaveBeenCalled();
    expect(h.comments.remove).not.toHaveBeenCalled();
  });
});
