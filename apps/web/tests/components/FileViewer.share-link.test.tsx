// @vitest-environment jsdom
/**
 * The Share menu's 分享链接 inside the real FileViewer (coverage that used to
 * live in three e2e share-menu tests, which read the link from the removed
 * deploy flow):
 *
 *  - it copies the project page URL of the open file, carrying a pinned team
 *    version from the address bar;
 *  - opening the menu reads GitLab visibility fresh (one request), so the
 *    audience line follows a change made directly in GitLab;
 *  - a project without GitLab gets the connect action instead of a link;
 *  - nothing asks for the removed /deployments endpoint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectGitLabStatus } from '@open-design/contracts';

import { FileViewer } from '../../src/components/FileViewer';
import { resetConsumedActionRequestsForTests } from '../../src/runtime/action-request';
import { projectGitLabStatusStore } from '../../src/runtime/gitlab/project-gitlab-status-store';
import type { ProjectFile } from '../../src/types';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { setMemorySubject } from '../helpers/memory-auth-session';

const VERSION = 'd'.repeat(40);
const gitlab = (visibility: 'private' | 'internal' | 'public') => ({
  provider: 'gitlab' as const,
  projectId: 7,
  pathWithNamespace: 'team/demo',
  webUrl: 'https://git.example/team/demo',
  defaultBranch: 'main',
  visibility,
  namespaceKind: 'group' as const,
  namespaceId: 3,
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  authSessionStore.reset();
  projectGitLabStatusStore.reset();
  window.history.replaceState(null, '', '/');
});
beforeEach(async () => {
  authSessionStore.reset(); await setMemorySubject('4501');
  resetConsumedActionRequestsForTests();
});

function htmlFile(): ProjectFile {
  return {
    name: 'pages/home.html',
    path: 'pages/home.html',
    type: 'file',
    size: 1024,
    mtime: 1710000000,
    kind: 'html',
    mime: 'text/html',
    artifactManifest: {
      version: 1, kind: 'html', title: 'Home', entry: 'pages/home.html',
      renderer: 'html', exports: ['html'],
    },
  } as ProjectFile;
}

function stubFetch(freshVisibility: 'private' | 'internal' | 'public' | null) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.endsWith('/gitlab/visibility') && freshVisibility) {
      return Response.json({ projectId: 'project-1', visibility: freshVisibility, gitlab: gitlab(freshVisibility) });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));
  return calls;
}

async function openShare() {
  await waitFor(() => expect(document.querySelector('button.chrome-action-unified[aria-label="Share"]')).not.toBeNull());
  fireEvent.click(document.querySelector<HTMLButtonElement>('button.chrome-action-unified[aria-label="Share"]')!);
  return screen.findByTestId('share-link-section');
}

describe('FileViewer Share menu → share link', () => {
  it('copies the open page with the pinned team version and makes no deployments request', async () => {
    window.history.replaceState(null, '', `/projects/project-1/files/pages/home.html?version=${VERSION}&line=team`);
    projectGitLabStatusStore.seed('project-1', { projectId: 'project-1', gitlab: gitlab('private') } as unknown as ProjectGitLabStatus);
    const calls = stubFetch(null);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    render(<FileViewer projectId="project-1" projectKind="prototype" file={htmlFile()} liveHtml="<html><body>Home</body></html>" />);
    await openShare();

    expect(screen.getByTestId('share-link-audience')).toHaveAttribute('data-audience', 'group');
    fireEvent.click(screen.getByTestId('share-link-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/projects/project-1/files/pages/home.html?version=${VERSION}&line=team`,
    ));
    expect(calls.some((url) => url.includes('/deployments') || url.includes('/api/deploy'))).toBe(false);
  });

  it('reads GitLab visibility fresh when the menu opens and follows a change made in GitLab', async () => {
    projectGitLabStatusStore.seed('project-1', { projectId: 'project-1', gitlab: gitlab('private') } as unknown as ProjectGitLabStatus);
    const calls = stubFetch('public');

    render(<FileViewer projectId="project-1" projectKind="prototype" file={htmlFile()} liveHtml="<html><body>Home</body></html>" />);
    await openShare();

    await waitFor(() => expect(screen.getByTestId('share-link-audience')).toHaveAttribute('data-audience', 'anyone'));
    expect(calls.filter((url) => url.endsWith('/projects/project-1/gitlab/visibility'))).toHaveLength(1);
    expect(screen.queryByTestId('share-link-change-visibility')).toBeNull();
  });

  it('offers the connect action, not a link, for a project without GitLab', async () => {
    stubFetch(null);
    const onConnect = vi.fn();

    render(
      <FileViewer
        projectId="project-1"
        projectKind="prototype"
        file={htmlFile()}
        liveHtml="<html><body>Home</body></html>"
        onManageProjectLifecycle={onConnect}
      />,
    );
    await openShare();

    expect(screen.queryByTestId('share-link-copy')).toBeNull();
    fireEvent.click(screen.getByTestId('share-link-connect'));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });
});
