// 2026-10-30 acceptance (vm-console-accept-2): a teammate's Flow sync was
// recorded on their line as `od-flow/flow.json` + `od-flow/images/*.png`
// (B9: Flow captures are project content that reach teammates through the
// line) and merged into the team version. Every other member's line took
// those paths, but the clone materializer skipped the reserved `od-flow/`
// tree, so the work tree lacked tracked files and the work-tree check read
// them as unsaved deletions: `WORK_LINE_BUSY {reason:'unsaved',
// paths:['od-flow/flow.json']}` forever, with nothing the user could save or
// discard. Rule: Flow's own files are materialized like any tracked file, a
// daemon-owned (reserved) path is never an unsaved edit, and a line that
// already carries them without the files heals on its next move.

import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { RunActor } from '../../src/auth/principal.js';
import { FLOW_INTERNAL_ACCESS, writeProjectFile } from '../../src/projects.js';
import { gitAvailable } from './helpers.js';
import { NS, U_LINE, V_LINE, mergeIntoTeam, workHarness, type WorkHarness } from './work-helpers.js';

const WORK = '/api/projects/p1/work';
const IMAGE = `od-flow/images/${'b'.repeat(64)}.png`;

describe.skipIf(!gitAvailable())('Flow captures on the team version do not hold work lines', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  const root = (ww: WorkHarness, user: 'user-u' | 'user-v') => ww.h.clones.cloneRootFor(user, 'p1').root;
  const mineOf = (body: { mine: Array<Record<string, unknown>> }) => body.mine.find((l) => l.isCurrent) as Record<string, unknown> | undefined;
  const trackedOn = (ww: WorkHarness, actor: RunActor, ref: string) => {
    const { root: r, gitDir } = ww.h.clones.cloneRootFor(actor.hubUserId, 'p1');
    return execFileSync('git', ['ls-tree', '-r', '--name-only', ref], { cwd: r, env: { ...process.env, GIT_DIR: gitDir }, encoding: 'utf8' }).split('\n').filter(Boolean);
  };

  /** U's Flow sync: the trusted writer puts Flow's files in U's clone and records them as a version. */
  async function flowSyncByU(ww: WorkHarness, layout: number): Promise<void> {
    const project = ww.project();
    await ww.h.clones.ensureUserClone(ww.h.actorU, project);
    const projectsDir = path.join(ww.h.dataDir, 'projects');
    await writeProjectFile(projectsDir, 'p1', 'od-flow/flow.json', `{"version":1,"layout":${layout}}`, { actor: ww.h.actorU, [FLOW_INTERNAL_ACCESS]: true }, project.metadata);
    await writeProjectFile(projectsDir, 'p1', IMAGE, Buffer.from(`png-${layout}`), { actor: ww.h.actorU, [FLOW_INTERNAL_ACCESS]: true }, project.metadata);
    const r = await ww.history.commitNow({ project, actor: ww.h.actorU, path: 'od-flow/flow.json', extraPaths: [IMAGE], kind: 'chore', title: 'update prototype Flow', [FLOW_INTERNAL_ACCESS]: true });
    expect(r.kind, JSON.stringify(r)).toBe('committed');
    await ww.ownLine.push(ww.h.actorU, project, { versionId: (r as { versionId: string }).versionId, trigger: 'edit' });
  }

  async function teamMoves(ww: WorkHarness, file: string, body: string, runId: string): Promise<string> {
    await ww.run(ww.h.actorU, file, body, runId);
    const head = mergeIntoTeam(ww.h, NS, `refs/heads/${U_LINE}`);
    await ww.h.clones.fetchUserClone(ww.h.actorV, ww.project(), { force: true });
    return head;
  }

  it('a teammate takes a team version carrying Flow captures, gets the files, and keeps following the team', async () => {
    w = await workHarness();
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    await w.ownLine.ensure(w.h.actorV, w.project());
    await flowSyncByU(w, 1);
    const first = await teamMoves(w, 'index.html', '<h1>u 1</h1>', 'run-u1');
    const open1 = await w.get(WORK, w.h.actorV);
    expect(open1.status, JSON.stringify(open1.body)).toBe(200);
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(first);
    expect(trackedOn(w, w.h.actorV, `refs/heads/${V_LINE}`)).toContain('od-flow/flow.json');
    // B9: the captures reach the teammate's work tree with the version.
    expect(await readFile(path.join(root(w, 'user-v'), 'od-flow/flow.json'), 'utf8')).toBe('{"version":1,"layout":1}');
    expect(await readFile(path.join(root(w, 'user-v'), IMAGE), 'utf8')).toBe('png-1');

    // The team moves again (pages and Flow): V follows without a phantom hold.
    await flowSyncByU(w, 2);
    const second = await teamMoves(w, 'pricing.html', '<h1>u 2</h1>', 'run-u2');
    const open2 = await w.get(WORK, w.h.actorV);
    expect(open2.status, JSON.stringify(open2.body)).toBe(200);
    expect(mineOf(open2.body)?.autoUpdate ?? null).toBeNull();
    expect(mineOf(open2.body)).toMatchObject({ aheadOfTeam: 0, behindTeam: 0 });
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(second);
    expect(await readFile(path.join(root(w, 'user-v'), 'od-flow/flow.json'), 'utf8')).toBe('{"version":1,"layout":2}');
    expect(await readFile(path.join(root(w, 'user-v'), 'pricing.html'), 'utf8')).toBe('<h1>u 2</h1>');
  });

  it('a line already carrying Flow files its work tree lacks (pre-fix state) heals on the next move, automatic or manual', async () => {
    w = await workHarness();
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    await w.ownLine.ensure(w.h.actorV, w.project());
    await flowSyncByU(w, 1);
    await teamMoves(w, 'index.html', '<h1>u 1</h1>', 'run-u1');
    expect((await w.get(WORK, w.h.actorV)).status).toBe(200);
    // A team move that does not touch Flow.
    const head = await teamMoves(w, 'pricing.html', '<h1>u 2</h1>', 'run-u2');
    // What the old materializer left behind: tracked on the line, absent from the work tree.
    await rm(path.join(root(w, 'user-v'), 'od-flow'), { recursive: true, force: true });
    // Absent daemon-owned files are not an edit the user could save or discard.
    const compare = await w.get(`/api/projects/p1/history/compare?from=${w.local(w.h.actorV, `refs/heads/${V_LINE}`)}&to=working`, w.h.actorV);
    expect(compare.status, JSON.stringify(compare.body)).toBe(200);
    expect((compare.body.files as Array<{ path: string }>).map((f) => f.path)).toEqual([]);
    // The automatic move waits on the run only; the manual update proceeds and puts the missing files back.
    w.running.current = true; w.running.userId = 'user-v';
    expect(mineOf((await w.get(WORK, w.h.actorV)).body)?.autoUpdate).toMatchObject({ reason: 'run' });
    w.running.current = false;
    const update = await w.post(`${WORK}/update`, {}, w.h.actorV, { 'x-od-control-key': 'odc_test' });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    expect(w.local(w.h.actorV, `refs/heads/${V_LINE}`)).toBe(head);
    expect(await readFile(path.join(root(w, 'user-v'), 'od-flow/flow.json'), 'utf8')).toBe('{"version":1,"layout":1}');
    expect(await readFile(path.join(root(w, 'user-v'), IMAGE), 'utf8')).toBe('png-1');
  });
});
