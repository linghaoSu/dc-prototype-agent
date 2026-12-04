// F14d T10-c/d — a failed post-commit push leaves the version recorded,
// bumps `push_failures` and emits `gitlab-sync-changed`; the manual retry
// resets it. Manual edits on a GitLab project commit immediately (per-project
// `commitNow`, D7) while a managed project keeps the service debounce.

import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getProjectGitLabScaffold, getProjectGitLabSync } from '../../src/db.js';
import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver } from '../../src/projects.js';
import { cloneRootFor } from '../../src/services/gitlab/clone.js';
import { createOwnLineService } from '../../src/services/gitlab/own-line.js';
import { createProjectHistoryService, type ProjectHistoryService } from '../../src/services/project-history/index.js';
import { createFixture } from '../project-history/helpers.js';
import { gitAvailable, scaffoldHarness, type ScaffoldHarness } from './helpers.js';

describe.skipIf(!gitAvailable())('run push (T10-c/d)', () => {
  let h: ScaffoldHarness | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    vi.useRealTimers();
    if (h) { await h.gitlab.close(); await rm(h.dataDir, { recursive: true, force: true }); }
    h = null;
  });

  async function ready(coalesceMs: number) {
    h = await scaffoldHarness();
    h.insertGitLabProject('p1', { namespaceKind: 'group', groupId: 100 });
    await h.scaffold.start(h.actorU, 'p1', { namespace: { groupId: 100 }, slug: 'p1', templateFiles: [{ name: 'index.html', content: '<h1>tpl</h1>' }] });
    await h.scaffold.settle('p1');
    expect(getProjectGitLabScaffold(h.db, 'p1')?.state, h.logs.join(' | ')).toBe('ready');
    const dataDir = h.dataDir;
    installGitLabCloneResolver((projectId, actor) => cloneRootFor(dataDir, actor!.hubUserId, projectId).root);
    const ownLine = createOwnLineService({ db: h.db, git: h.git, remote: h.remote, clones: h.clones, emit: (_id, p) => h!.events.push(p as never), log: (m) => h!.logs.push(m) });
    const pushed: Array<{ trigger: string; versionId: string }> = [];
    const diagnostics: Array<Record<string, unknown>> = [];
    const hh = h;
    const history: ProjectHistoryService = await createProjectHistoryService({
      projectsDir: path.join(h.dataDir, 'projects'), dataDir: h.dataDir, multiUser: true, hasActiveRun: () => false, coalesceMs, log: () => {},
      gitlab: {
        isScaffoldReady: (project) => (project.metadata?.gitlab as { scaffold?: { state?: string } })?.scaffold?.state === 'ready',
        ownRepo: (actor, project) => ownLine.ownRepo(actor, hh.project(project.id)),
        // Mirrors server.ts: edits push right away; run pushes are the run-finish hook's (emulated below).
        afterCommit: (actor, project, versionId, trigger) => {
          pushed.push({ trigger, versionId });
          void ownLine.push(actor, hh.project(project.id), { versionId, trigger }).catch((err) => {
            diagnostics.push({ type: 'team_sync_failed', code: (err as { code?: string }).code, versionId, retryable: true });
          });
        },
      },
    });
    return { ownLine, history, pushed, diagnostics };
  }

  it('T10-c: receive-pack 503 → version recorded, team_sync_failed{retryable}, push_failures 1, SSE; manual push → 0 and SSE', async () => {
    const { ownLine, history, diagnostics } = await ready(0);
    const project = h!.project('p1');
    const root = h!.clones.cloneRootFor('user-u', 'p1').root;
    await writeFile(path.join(root, 'index.html'), '<h1>run</h1>');
    // The fault answers the push's first request (info/refs) with 503 → GITLAB_UNAVAILABLE.
    h!.gitlab.failNext('unavailable', 1);
    const r = await history.commitRun({ project, runId: 'run-1', paths: ['index.html'], actor: h!.actorU, prompt: 'x' });
    expect(r.kind).toBe('committed');
    const versionId = (r as { versionId: string }).versionId;
    await vi.waitFor(() => expect(diagnostics.length).toBe(1), { timeout: 15_000 });
    expect(diagnostics[0]).toMatchObject({ type: 'team_sync_failed', code: 'GITLAB_UNAVAILABLE', versionId, retryable: true });
    const row = getProjectGitLabSync(h!.db, 'p1', 'user-u')!;
    expect(row.pushFailures).toBe(1);
    expect(row.lastErrorCode).toBe('GITLAB_UNAVAILABLE');
    expect(h!.events.filter((e) => e.type === 'gitlab-sync-changed').length).toBeGreaterThan(0);
    // The version exists locally and is listed.
    const list = await history.list(project, { actor: h!.actorU });
    expect(list.versions[0]?.versionId).toBe(versionId);
    // Manual retry (what POST /gitlab/push does).
    const eventsBefore = h!.events.length;
    const out = await ownLine.push(h!.actorU, project, { versionId, trigger: 'manual' }).catch((err) => { throw new Error(`${err.message} :: ${JSON.stringify(h!.gitlab.requestLog.slice(-8).map((r) => `${r.method} ${r.path} ${r.status}`))}`); });
    expect(out.kind).toBe('pushed');
    const after = getProjectGitLabSync(h!.db, 'p1', 'user-u')!;
    expect(after.pushFailures).toBe(0);
    expect(after.lastErrorCode).toBeNull();
    expect(after.lastPushVersionId).toBe(versionId);
    expect(h!.events.slice(eventsBefore).some((e) => e.type === 'gitlab-sync-changed')).toBe(true);
    expect(h!.gitlab.headOf('platform-design/p1', 'refs/heads/od/42-user-u/main')).toBe(versionId);
  });

  it('T10-d: a manual edit on a GitLab project commits immediately and pushes; a managed project keeps the 1.5 s debounce', async () => {
    const { history, pushed } = await ready(1500);
    const project = h!.project('p1');
    const root = h!.clones.cloneRootFor('user-u', 'p1').root;
    await writeFile(path.join(root, 'index.html'), '<h1>edited</h1>');
    const before = h!.gitlab.headOf('platform-design/p1', 'refs/heads/od/42-user-u/main');
    history.commitEdit({ project, path: 'index.html', actor: h!.actorU, label: 'tweak' });
    // No timer involved: the commit is under way at once and the push follows.
    await vi.waitFor(() => expect(pushed.length).toBe(1), { timeout: 10_000 });
    expect(pushed[0]!.trigger).toBe('edit');
    await vi.waitFor(() => expect(h!.gitlab.headOf('platform-design/p1', 'refs/heads/od/42-user-u/main')).not.toBe(before), { timeout: 10_000 });
    expect(await readFile(path.join(root, 'index.html'), 'utf8')).toBe('<h1>edited</h1>');
    // Managed project: same service, virtual clock — nothing lands before 1.5 s.
    const fx = await createFixture({ coalesceMs: 1500 });
    try {
      vi.useFakeTimers();
      const managed = { id: 'm1', metadata: { kind: 'prototype' } };
      await fx.write('m1', 'index.html', '<h1>m</h1>');
      fx.service.commitEdit({ project: managed, path: 'index.html' });
      await vi.advanceTimersByTimeAsync(1400);
      expect(fx.versions.filter((v) => v.projectId === 'm1')).toHaveLength(0);
      vi.useRealTimers();
      await fx.service.flushEdits('m1');
      expect(fx.versions.filter((v) => v.projectId === 'm1').length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
      await fx.cleanup();
    }
  });
});
