// Batch 1 item 6 (A5, B7) — on a GitLab project each user's manual edits are
// their own: a teammate's active run neither holds them nor folds them into
// the teammate's batch, and it does not block the requester's copy-page.

import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { gitAvailable } from './helpers.js';
import { U_LINE, V_LINE, workHarness, type WorkHarness } from './work-helpers.js';

describe.skipIf(!gitAvailable())('per-actor manual edits on a GitLab project', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) { await w.history.flushEdits(); await w.settle(); await w.close(); } w = null; });

  const gitIn = (ww: WorkHarness, user: string, args: string[]) => {
    const { root, gitDir } = ww.h.clones.cloneRootFor(user, 'p1');
    return execFileSync('git', args, { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' }).trim();
  };
  const changedFiles = (ww: WorkHarness, user: string, sha: string) => gitIn(ww, user, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').filter(Boolean).sort();

  it("U's edit is recorded immediately while V runs; V's edit is held until V's run ends; each version has its own author and files", async () => {
    w = await workHarness();
    const u0 = await w.run(w.h.actorU, 'index.html', '<h1>u0</h1>', 'run-u0');
    const v0 = await w.run(w.h.actorV, 'pricing.html', '<h1>v0</h1>', 'run-v0');
    const uRoot = w.h.clones.cloneRootFor('user-u', 'p1').root;
    const vRoot = w.h.clones.cloneRootFor('user-v', 'p1').root;

    w.running.current = true;
    w.running.userId = 'user-v';
    await writeFile(path.join(uRoot, 'index.html'), '<h1>u edit</h1>');
    w.history.commitEdit({ project: w.project(), path: 'index.html', actor: w.h.actorU, label: 'U tweak' });
    await writeFile(path.join(vRoot, 'pricing.html'), '<h1>v edit</h1>');
    w.history.commitEdit({ project: w.project(), path: 'pricing.html', actor: w.h.actorV, label: 'V tweak' });

    // U is not running anything: the edit lands on U's own line right away.
    await vi.waitFor(() => expect(w!.local(w!.h.actorU, `refs/heads/${U_LINE}`)).not.toBe(u0), { timeout: 10_000 });
    const uEdit = w.local(w.h.actorU, `refs/heads/${U_LINE}`);
    expect(gitIn(w, 'user-u', ['log', '-1', '--format=%an|%s', uEdit])).toMatch(/\|edit\(index\): U tweak$/u);
    expect(gitIn(w, 'user-u', ['log', '-1', '--format=%B', uEdit])).toContain('OD-Actor: user-u');
    expect(changedFiles(w, 'user-u', uEdit)).toEqual(['index.html']);
    // V's run is active: V's edit waits for it.
    await new Promise((r) => setTimeout(r, 700));
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(v0);

    w.running.current = false;
    await vi.waitFor(() => expect(w!.local(w!.h.actorV, `refs/heads/${V_LINE}`)).not.toBe(v0), { timeout: 10_000 });
    const vEdit = w.local(w.h.actorV, `refs/heads/${V_LINE}`);
    expect(gitIn(w, 'user-v', ['log', '-1', '--format=%s', vEdit])).toBe('edit(pricing): V tweak');
    expect(gitIn(w, 'user-v', ['log', '-1', '--format=%B', vEdit])).toContain('OD-Actor: user-v');
    expect(changedFiles(w, 'user-v', vEdit)).toEqual(['pricing.html']);
    // U's line was not touched again by V's batch.
    expect(w.local(w.h.actorU, `refs/heads/${U_LINE}`)).toBe(uEdit);
  });

  it("copy-page by U is not blocked by V's run, and is blocked by U's own run", async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });

    w.running.current = true;
    w.running.userId = 'user-u';
    const busy = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], expectedOwnHead: a1 }, w.h.actorU);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('WORK_LINE_BUSY');

    w.running.userId = 'user-v';
    const res = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], expectedOwnHead: a1 }, w.h.actorU);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.copied).toEqual(['pricing.html']);
    w.running.current = false;
  });
});
