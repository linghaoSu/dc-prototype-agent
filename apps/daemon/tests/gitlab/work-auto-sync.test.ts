// F14e §4.3 automatic team sync — after the 2026-10-28/29 acceptance: the
// author's own line showed "team moved 1 versions" right after their own
// merge, and members' lines stayed behind until someone clicked "Update from
// team". Rule: an own line with NO versions ahead of the team version is
// fast-forwarded to it (after Publish now's merge, and on every `/work` read)
// unless a run of this user is live or unsaved edits sit on a page the move
// changes — then nothing moves and the current own line carries
// `autoUpdate.reason`. A line with its own versions is never touched here.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { gitAvailable } from './helpers.js';
import { NS, U_LINE, V_LINE, mergeIntoTeam, workHarness, type WorkHarness } from './work-helpers.js';

const WORK = '/api/projects/p1/work';
const ctx = { controlKey: 'odc_test' };

describe.skipIf(!gitAvailable())('automatic team sync (T-auto)', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  const root = (ww: WorkHarness, user: 'user-u' | 'user-v') => ww.h.clones.cloneRootFor(user, 'p1').root;
  const mineOf = (body: { mine: Array<Record<string, unknown>> }) => body.mine.find((l) => l.isCurrent) as Record<string, unknown> | undefined;

  /** V's own line exists at the bootstrap version; U's work becomes the team version. */
  async function teamMovedPastV(ww: WorkHarness): Promise<{ before: string; teamHead: string }> {
    await ww.h.clones.ensureUserClone(ww.h.actorV, ww.project());
    await ww.ownLine.ensure(ww.h.actorV, ww.project());
    const before = ww.local(ww.h.actorV, `refs/heads/${V_LINE}`);
    await ww.run(ww.h.actorU, 'index.html', '<h1>u published</h1>', 'run-u1');
    const teamHead = mergeIntoTeam(ww.h, NS, `refs/heads/${U_LINE}`);
    await seeTeam(ww);
    return { before, teamHead };
  }

  /** `/work`'s own fetch is throttled to one per 30 s; the merge above happened inside that window. */
  async function seeTeam(ww: WorkHarness): Promise<void> {
    await ww.h.clones.fetchUserClone(ww.h.actorV, ww.project(), { force: true });
  }

  it('T-auto-a: Publish now merges → the author\'s own line is the team version; /work shows in sync', async () => {
    w = await workHarness({ policy: { mergePolicy: 'direct_merge', requiredApprovals: 0 } });
    const v1 = await w.run(w.h.actorU, 'index.html', '<h1>u v1</h1>', 'run-u1');
    const res = await w.publish.publish(w.h.actorU, w.project(), ctx, { expectedOwnHead: v1 });
    expect(res.kind).toBe('merged');
    const mergeCommit = (res as { mergeCommit: string }).mergeCommit;
    expect(w.h.gitlab.headOf(NS, 'refs/heads/main')).toBe(mergeCommit);
    expect(w.local(w.h.actorU, `refs/heads/${U_LINE}`)).toBe(mergeCommit);
    expect(await readFile(path.join(root(w, 'user-u'), 'index.html'), 'utf8')).toBe('<h1>u v1</h1>');
    // The own line saved to the team space at the same head (no lingering "unsaved" line).
    expect(w.h.gitlab.headOf(NS, `refs/heads/${U_LINE}`)).toBe(mergeCommit);
    const work = await w.get(WORK, w.h.actorU);
    expect(work.status).toBe(200);
    expect(mineOf(work.body)).toMatchObject({ aheadOfTeam: 0, behindTeam: 0 });
    expect(mineOf(work.body)?.autoUpdate ?? null).toBeNull();
  });

  it('T-auto-b: open with nothing ahead and the team moved → fast-forwarded, files follow, work-changed emitted', async () => {
    w = await workHarness();
    const { teamHead } = await teamMovedPastV(w);
    const work = await w.get(WORK, w.h.actorV);
    expect(work.status, JSON.stringify(work.body)).toBe(200);
    expect(mineOf(work.body)).toMatchObject({ aheadOfTeam: 0, behindTeam: 0 });
    expect(mineOf(work.body)?.autoUpdate ?? null).toBeNull();
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(teamHead);
    expect(await readFile(path.join(root(w, 'user-v'), 'index.html'), 'utf8')).toBe('<h1>u published</h1>');
    expect(w.events.map((e) => e.type)).toContain('work-changed');
  });

  it('T-auto-c: own versions ahead and the team moved → untouched; the manual combine stays', async () => {
    w = await workHarness();
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    const v1 = await w.run(w.h.actorV, 'pricing.html', '<h1>v pricing</h1>', 'run-v1');
    await w.run(w.h.actorU, 'index.html', '<h1>u published</h1>', 'run-u1');
    mergeIntoTeam(w.h, NS, `refs/heads/${U_LINE}`);
    await seeTeam(w);
    const work = await w.get(WORK, w.h.actorV);
    expect(work.status).toBe(200);
    const mine = mineOf(work.body)!;
    expect(mine.aheadOfTeam).toBe(1);
    expect(mine.behindTeam as number).toBeGreaterThan(0);
    expect(mine.autoUpdate ?? null).toBeNull();
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(v1);
    expect(await readFile(path.join(root(w, 'user-v'), 'index.html'), 'utf8')).toBe('<h1>tpl</h1>');
  });

  it('T-auto-d: a running task of this user → skipped with reason run; the next read after it ends moves the line', async () => {
    w = await workHarness();
    const { before, teamHead } = await teamMovedPastV(w);
    w.running.current = true;
    w.running.userId = 'user-v';
    const busy = await w.get(WORK, w.h.actorV);
    expect(busy.status).toBe(200);
    expect(mineOf(busy.body)).toMatchObject({ aheadOfTeam: 0, autoUpdate: { reason: 'run', paths: [] } });
    expect(mineOf(busy.body)!.behindTeam as number).toBeGreaterThan(0);
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(before);
    w.running.current = false;
    const free = await w.get(WORK, w.h.actorV);
    expect(mineOf(free.body)).toMatchObject({ aheadOfTeam: 0, behindTeam: 0 });
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(teamHead);
  });

  it('T-auto-e: unsaved edits on a page the team changed → skipped with reason unsaved and the paths; the edit survives', async () => {
    w = await workHarness();
    const { before } = await teamMovedPastV(w);
    await writeFile(path.join(root(w, 'user-v'), 'index.html'), '<h1>v unsaved</h1>');
    const work = await w.get(WORK, w.h.actorV);
    expect(mineOf(work.body)).toMatchObject({ aheadOfTeam: 0, autoUpdate: { reason: 'unsaved', paths: ['index.html'] } });
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(before);
    expect(await readFile(path.join(root(w, 'user-v'), 'index.html'), 'utf8')).toBe('<h1>v unsaved</h1>');
  });
});
