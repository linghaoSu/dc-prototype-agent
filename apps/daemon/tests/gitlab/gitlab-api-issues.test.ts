import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';

import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import { gitAvailable, T, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

describe.skipIf(!gitAvailable())('gitlab-api issue methods', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    if (h) {
      await h.gitlab.close();
      await rm(h.dataDir, { recursive: true, force: true });
    }
    h = null;
  });

  it('creates, fetches, lists, and updates GitLab issues against fake GitLab', async () => {
    h = await scaffoldHarness();
    const project = await h.gitlab.createProject({
      pathWithNamespace: 'platform-design/api',
      seed: { 'index.html': 'x' },
      groupId: 100,
      creatorId: 42,
    });
    const api = createGitLabApi({ gitlabUrl: () => h!.gitlab.url });

    const created = await api.createIssue(T, project.id, {
      title: 'Implement OAuth callback',
      description: 'Handle redirect cleanly',
      labels: 'backend,status::todo',
    });
    expect(created.iid).toBe(1);
    expect(created.state).toBe('opened');
    expect(created.labels).toEqual(['backend', 'status::todo']);
    expect(created.web_url).toBe(`${h.gitlab.url}/platform-design/api/-/issues/1`);

    const fetched = await api.getIssue(T, project.id, created.iid);
    expect(fetched?.title).toBe('Implement OAuth callback');

    const missing = await api.getIssue(T, project.id, 999);
    expect(missing).toBeNull();

    const listedOpen = await api.listIssues(T, project.id, { state: 'opened', labels: 'backend' });
    expect(listedOpen.map((i) => i.iid)).toEqual([1]);

    const updated = await api.updateIssue(T, project.id, created.iid, {
      state_event: 'close',
      labels: 'backend,status::done',
    });
    expect(updated.state).toBe('closed');
    expect(updated.labels).toEqual(['backend', 'status::done']);

    const listedClosed = await api.listIssues(T, project.id, { state: 'closed' });
    expect(listedClosed.map((i) => i.iid)).toEqual([1]);
  });

  it('maps 403 on issue create to GITLAB_FORBIDDEN without leaking token', async () => {
    h = await scaffoldHarness();
    const project = await h.gitlab.createProject({
      pathWithNamespace: 'platform-design/api',
      seed: { 'index.html': 'x' },
      groupId: 100,
      creatorId: 42,
    });
    h.gitlab.accessLevel(T, 'platform-design/api', 10);
    const api = createGitLabApi({ gitlabUrl: () => h!.gitlab.url });
    await expect(api.createIssue(T, project.id, { title: 'Denied' })).rejects.toThrow(
      expect.objectContaining({ code: 'GITLAB_FORBIDDEN', status: 403 }),
    );
  });
});
