// F14e §4.3 T-upd — "Update from team": a member whose own line is behind the
// team version brings it in without publishing. Behind only → the own line
// moves to the team head (no new version); ahead and behind → the two-parent
// combined version Publish makes; clashes → the F14g resolver; the work-tree
// files follow; unsaved edits, a moved line and a running task refuse before
// any write. Reproduces the 2026-10-28 two-user acceptance: A publishes, B's
// empty own line stays empty with no way to take the team version.

import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkUpdateResult } from '@open-design/contracts';

import { gitAvailable } from './helpers.js';
import { NS, U_LINE, V_LINE, mergeIntoTeam, workHarness, type WorkHarness } from './work-helpers.js';

const UPDATE = '/api/projects/p1/work/update';

describe.skipIf(!gitAvailable())('update from team (T-upd)', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  const vRoot = (ww: WorkHarness) => ww.h.clones.cloneRootFor('user-v', 'p1').root;
  const parents = (ww: WorkHarness, sha: string) => {
    const { root, gitDir } = ww.h.clones.cloneRootFor('user-v', 'p1');
    return execFileSync('git', ['rev-list', '--parents', '-n', '1', sha], { cwd: root, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' }).trim().split(' ').slice(1);
  };

  /** V's own line exists at the bootstrap version; then U's work becomes the team version. */
  async function teamMovedPastV(ww: WorkHarness, body = '<h1>u published</h1>'): Promise<string> {
    await ww.h.clones.ensureUserClone(ww.h.actorV, ww.project());
    await ww.ownLine.ensure(ww.h.actorV, ww.project());
    await ww.run(ww.h.actorU, 'index.html', body, 'run-u1');
    return mergeIntoTeam(ww.h, NS, `refs/heads/${U_LINE}`);
  }

  it('T-upd-a: behind only → the own line moves to the team head, the files appear, the line is saved to the team space', async () => {
    w = await workHarness();
    const teamHead = await teamMovedPastV(w);
    const before = w.local(w.h.actorV, `refs/heads/${V_LINE}`);
    expect(await readFile(path.join(vRoot(w), 'index.html'), 'utf8')).toBe('<h1>tpl</h1>');
    const pushesBefore = w.h.gitlab.pushLog.length;
    const res = await w.post(UPDATE, { expectedOwnHead: before }, w.h.actorV);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Exclude<WorkUpdateResult, { kind: 'up_to_date' }>;
    expect(body.kind).toBe('fast_forwarded');
    expect(body.version.versionId).toBe(teamHead);
    expect(body.behindBefore).toBeGreaterThan(0);
    expect(body.aheadOfTeam).toBe(0);
    expect(body.materialized).toContain('index.html');
    expect(body.pushed).toBe(true);
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(teamHead);
    expect(await readFile(path.join(vRoot(w), 'index.html'), 'utf8')).toBe('<h1>u published</h1>');
    const pushes = w.h.gitlab.pushLog.slice(pushesBefore);
    expect(pushes.map((p) => p.refspecs)).toEqual([[`refs/heads/${V_LINE}`]]);
    expect(w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`)).toBe(teamHead);
    expect(w.events.map((e) => e.type)).toContain('work-changed');
    const work = await w.get('/api/projects/p1/work', w.h.actorV);
    const mine = work.body.mine.find((l: { isCurrent: boolean }) => l.isCurrent);
    expect(mine).toMatchObject({ aheadOfTeam: 0, behindTeam: 0 });
  });

  it('T-upd-b: ahead and behind, no clash → one two-parent combined version on the own line; both sides on disk', async () => {
    w = await workHarness();
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    const v1 = await w.run(w.h.actorV, 'pricing.html', '<h1>v pricing</h1>', 'run-v1');
    await w.run(w.h.actorU, 'index.html', '<h1>u published</h1>', 'run-u1');
    const teamHead = mergeIntoTeam(w.h, NS, `refs/heads/${U_LINE}`);
    const res = await w.post(UPDATE, {}, w.h.actorV);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.kind).toBe('combined');
    const head = w.local(w.h.actorV, `refs/heads/${V_LINE}`);
    expect(res.body.version.versionId).toBe(head);
    expect(parents(w, head)).toEqual([v1, teamHead]);
    expect(res.body.aheadOfTeam).toBeGreaterThan(0);
    expect(await readFile(path.join(vRoot(w), 'index.html'), 'utf8')).toBe('<h1>u published</h1>');
    expect(await readFile(path.join(vRoot(w), 'pricing.html'), 'utf8')).toBe('<h1>v pricing</h1>');
    expect(w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`)).toBe(head);
    // The team version is untouched: updating never publishes.
    expect(w.h.gitlab.headOf(NS, 'refs/heads/main')).toBe(teamHead);
  });

  it('T-upd-c: the same page changed on both sides → 409 WORK_UPDATE_HAS_CLASHES, nothing written', async () => {
    w = await workHarness();
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    const v1 = await w.run(w.h.actorV, 'index.html', '<h1>v index</h1>', 'run-v1');
    await w.run(w.h.actorU, 'index.html', '<h1>u index</h1>', 'run-u1');
    mergeIntoTeam(w.h, NS, `refs/heads/${U_LINE}`);
    const pushesBefore = w.h.gitlab.pushLog.length;
    const res = await w.post(UPDATE, {}, w.h.actorV);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('WORK_UPDATE_HAS_CLASHES');
    expect(res.body.error.details.clashes).toEqual(['index.html']);
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(v1);
    expect(await readFile(path.join(vRoot(w), 'index.html'), 'utf8')).toBe('<h1>v index</h1>');
    expect(w.h.gitlab.pushLog.length).toBe(pushesBefore);
  });

  it('T-upd-d: not behind → up_to_date, no write, no save', async () => {
    w = await workHarness();
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    const v1 = await w.run(w.h.actorV, 'pricing.html', '<h1>v</h1>', 'run-v1');
    const pushesBefore = w.h.gitlab.pushLog.length;
    const res = await w.post(UPDATE, {}, w.h.actorV);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ kind: 'up_to_date', aheadOfTeam: 1 });
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(v1);
    expect(w.h.gitlab.pushLog.length).toBe(pushesBefore);
  });

  it('T-upd-e: unsaved edits on a page the update changes → 409 WORK_LINE_BUSY (reason unsaved), as for the publish combine; the edit survives', async () => {
    w = await workHarness();
    await teamMovedPastV(w);
    const before = w.local(w.h.actorV, `refs/heads/${V_LINE}`);
    await writeFile(path.join(vRoot(w), 'index.html'), '<h1>v unsaved</h1>');
    const res = await w.post(UPDATE, {}, w.h.actorV);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('WORK_LINE_BUSY');
    expect(res.body.error.details.reason).toBe('unsaved');
    expect(res.body.error.details.paths).toEqual(['index.html']);
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(before);
    expect(await readFile(path.join(vRoot(w), 'index.html'), 'utf8')).toBe('<h1>v unsaved</h1>');
  });

  it('T-upd-f: a moved own line (CAS) and a running task refuse before any write', async () => {
    w = await workHarness();
    await teamMovedPastV(w);
    const before = w.local(w.h.actorV, `refs/heads/${V_LINE}`);
    const moved = await w.post(UPDATE, { expectedOwnHead: 'f'.repeat(40) }, w.h.actorV);
    expect(moved.status).toBe(409);
    expect(moved.body.error.code).toBe('HISTORY_REF_MOVED');
    const bad = await w.post(UPDATE, { expectedOwnHead: 'nope' }, w.h.actorV);
    expect(bad.status).toBe(400);
    w.running.current = true;
    const busy = await w.post(UPDATE, {}, w.h.actorV);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('WORK_LINE_BUSY');
    expect(busy.body.error.details.reason).toBe('run');
    w.running.current = false;
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(before);
    const anon = await w.post(UPDATE, {}, null);
    expect(anon.status).toBe(403);
  });
});
