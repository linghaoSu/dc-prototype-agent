// @vitest-environment jsdom
// #27 G3 — "+" → 引用 GitLab 仓库…: the picker searches the repositories the
// user can read (`GET /api/gitlab/repos`), pages with the daemon cursor, and a
// pick inserts a link chip into the message; the chip shows the repository
// path and the SENT text carries the repository URL (spec §2.7 item 2 — the
// daemon's reference parser then reads it like a pasted URL). The entry hides
// when reads are not available (`GET /api/gitlab/read-status`).

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitLabRepoRef } from '@open-design/contracts';

import { ChatComposer } from '../../src/components/ChatComposer';
import { I18nProvider } from '../../src/i18n';
import { resetGitLabReadStatusForTests } from '../../src/runtime/gitlab-read/use-gitlab-read-status';
import { typeAndSettle } from '../helpers/lexical-composer';

const repo = (id: number, path: string): GitLabRepoRef => ({ repositoryId: id, pathWithNamespace: path, webUrl: `https://gitlab.example.test/${path}`, defaultBranch: 'main', visibility: 'private', archived: false, isOwnProject: false });

let available = true;
let repoCalls: string[] = [];

beforeEach(() => {
  available = true;
  repoCalls = [];
  resetGitLabReadStatusForTests();
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url === '/api/plugins') return json({ plugins: [] });
    if (url === '/api/skills') return json({ skills: [] });
    if (url === '/api/gitlab/read-status') return json(available ? { available: true, code: null, multiUser: true, host: 'gitlab.example.test' } : { available: false, code: 'GITLAB_READ_NOT_CONFIGURED', multiUser: false, host: null });
    if (url.startsWith('/api/gitlab/repos')) {
      repoCalls.push(url);
      const q = new URL(url, 'http://x').searchParams;
      if (q.get('cursor') === '2') return json({ items: [repo(3, 'web-engineering/infery-ui')], nextCursor: null });
      return json({ items: [repo(1, 'ai-engineering/infery-ui'), repo(2, 'ai-engineering/infery-api')], nextCursor: '2' });
    }
    return json({}, 404);
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderComposer(overrides: Partial<ComponentProps<typeof ChatComposer>> = {}) {
  const onSend = vi.fn();
  render(
    <I18nProvider initial="zh-CN">
      <ChatComposer projectId="project-1" projectFiles={[]} streaming={false} onEnsureProject={async () => 'project-1'} onSend={onSend} onStop={vi.fn()} skills={[]} {...overrides} />
    </I18nProvider>,
  );
  return { onSend };
}

async function flushMounts() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('ChatComposer — reference a GitLab repository', () => {
  it('search → load more → pick inserts a chip; the sent text carries the repository URL', async () => {
    const { onSend } = renderComposer();
    await flushMounts();
    // typeAndSettle replaces the whole editor, so the text goes in first and the chip lands after it.
    await typeAndSettle('参考这个仓库的前端做原型 ');
    fireEvent.click(screen.getByTestId('chat-plus-trigger'));
    const row = await screen.findByTestId('composer-plus-gitlab-repo');
    expect(row.textContent).toContain('引用 GitLab 仓库…');
    fireEvent.click(row);

    await screen.findByTestId('gitlab-repo-picker');
    fireEvent.change(screen.getByTestId('gitlab-repo-picker-search'), { target: { value: 'infery' } });
    await waitFor(() => expect(repoCalls.at(-1)).toBe('/api/gitlab/repos?search=infery'));
    expect((await screen.findAllByTestId('gitlab-repo-option')).map((o) => o.getAttribute('data-repo'))).toEqual(['ai-engineering/infery-ui', 'ai-engineering/infery-api']);
    fireEvent.click(screen.getByTestId('gitlab-repo-picker-more'));
    await waitFor(() => expect(screen.getAllByTestId('gitlab-repo-option')).toHaveLength(3));
    expect(repoCalls.at(-1)).toBe('/api/gitlab/repos?search=infery&cursor=2');

    fireEvent.click(screen.getAllByTestId('gitlab-repo-option')[0]!);
    await waitFor(() => expect(screen.queryByTestId('gitlab-repo-picker')).toBeNull());
    const chip = document.querySelector('[data-mention-kind="gitlab"]');
    expect(chip?.textContent).toBe('ai-engineering/infery-ui');

    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const sent = String(onSend.mock.calls[0]?.[0]);
    expect(sent).toContain('https://gitlab.example.test/ai-engineering/infery-ui');
    expect(sent).toContain('参考这个仓库的前端做原型');
  });

  it('the picker shows its empty state', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url === '/api/gitlab/read-status') return json({ available: true, code: null, multiUser: true, host: 'gitlab.example.test' });
      if (url.startsWith('/api/gitlab/repos')) return json({ items: [], nextCursor: null });
      return json({ servers: [], templates: [], plugins: [], skills: [] });
    }));
    renderComposer();
    await flushMounts();
    fireEvent.click(screen.getByTestId('chat-plus-trigger'));
    fireEvent.click(await screen.findByTestId('composer-plus-gitlab-repo'));
    expect((await screen.findByTestId('gitlab-repo-picker-empty')).textContent).toContain('没有匹配的可读仓库');
  });

  it('hides the entry when reads are not available', async () => {
    available = false;
    renderComposer();
    await flushMounts();
    await flushMounts();
    fireEvent.click(screen.getByTestId('chat-plus-trigger'));
    expect(screen.queryByTestId('composer-plus-gitlab-repo')).toBeNull();
  });
});
