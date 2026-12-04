// F14e T-copy-a/b/c — copy-page: whole-file copy from another line onto the
// requester's own line as one `revert` version with the K4 trailers, then the
// F14d push; skips identical/missing/reserved; CAS, busy, unknown ref, same
// line; presence acknowledgement is informational (K2).

import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CopyPagesResponse } from '@open-design/contracts';

import { gitAvailable } from './helpers.js';
import { NS, U_LINE, V_LINE, workHarness, type WorkHarness } from './work-helpers.js';

describe.skipIf(!gitAvailable())('copy-page (T-copy)', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  const gitLog = (ww: WorkHarness, sha: string) => execFileSync('git', ['log', '-1', '--format=%B', sha], { cwd: ww.h.clones.cloneRootFor('user-u', 'p1').root, env: { ...process.env, GIT_DIR: ww.h.clones.cloneRootFor('user-u', 'p1').gitDir }, encoding: 'utf8' });

  it('T-copy-a: two pages + one identical from B\'s line → one own-line commit with revert trailers; manifest copied; reserved skipped; push targets A\'s ref only; events emitted', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    // B: two pages, a manifest sibling, and a page identical to A's tree.
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    const bRoot = w.h.clones.cloneRootFor('user-v', 'p1').root;
    await writeFile(path.join(bRoot, 'pricing.html'), '<h1>b pricing</h1>');
    await writeFile(path.join(bRoot, 'pricing.artifact.json'), '{"title":"pricing"}');
    await writeFile(path.join(bRoot, 'hero.svg'), '<svg/>');
    const rb = await w.history.commitRun({ project: w.project(), runId: 'run-b1', paths: ['pricing.html', 'pricing.artifact.json', 'hero.svg'], actor: w.h.actorV, prompt: 'b' });
    expect(rb.kind).toBe('committed');
    const b1 = (rb as { versionId: string }).versionId;
    await w.ownLine.push(w.h.actorV, w.project(), { versionId: b1, trigger: 'run' });
    // A already has the same hero.svg bytes.
    const aRoot = w.h.clones.cloneRootFor('user-u', 'p1').root;
    await writeFile(path.join(aRoot, 'hero.svg'), '<svg/>');
    const ra = await w.history.commitNow({ project: w.project(), path: 'hero.svg', actor: w.h.actorU, kind: 'chore' });
    expect(ra.kind).toBe('committed');
    const a2 = (ra as { versionId: string }).versionId;
    await w.settle();
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const pushesBefore = w.h.gitlab.pushLog.length;
    const eventsBefore = w.events.length;
    const res = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html', 'index.html', 'hero.svg', '.gitlab-ci.yml'] }, w.h.actorU);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as CopyPagesResponse;
    // index.html differs (A's run vs the template B still has) → copied; hero.svg identical; CI file reserved.
    expect(body.copied.sort()).toEqual(['index.html', 'pricing.html']);
    expect(body.skipped).toEqual(expect.arrayContaining([{ path: 'hero.svg', reason: 'identical' }, { path: '.gitlab-ci.yml', reason: 'reserved' }]));
    expect(body.skipped).toHaveLength(2);
    expect(body.version.kind).toBe('revert');
    expect(body.version.restoredFrom).toEqual({ versionId: b1 });
    expect(body.version.actor.kind).toBe('user');
    const head = w.local(w.h.actorU, `refs/heads/${U_LINE}`);
    expect(head).toBe(body.version.versionId);
    expect(w.local(w.h.actorU, `${head}^`)).toBe(a2);
    const msg = gitLog(w, head);
    expect(msg).toContain('OD-Kind: revert');
    expect(msg).toContain(`OD-Restore-Of: ${b1}`);
    expect(msg).not.toContain('OD-Restore-Path:');
    expect(msg).toContain('OD-Restore-From-Work: main');
    expect(msg).toContain('OD-Work: main');
    expect(msg).toMatch(/^revert\(pages\): copy from user-v's work/u);
    // Sibling manifest travelled; bytes on disk.
    expect(await readFile(path.join(aRoot, 'pricing.html'), 'utf8')).toBe('<h1>b pricing</h1>');
    expect(await readFile(path.join(aRoot, 'pricing.artifact.json'), 'utf8')).toBe('{"title":"pricing"}');
    expect(await readFile(path.join(aRoot, 'index.html'), 'utf8')).toBe('<h1>tpl</h1>');
    const changed = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', head], { cwd: aRoot, env: { ...process.env, GIT_DIR: w.h.clones.cloneRootFor('user-u', 'p1').gitDir }, encoding: 'utf8' }).trim().split('\n').sort();
    expect(changed).toEqual(['index.html', 'pricing.artifact.json', 'pricing.html']);
    // Push: A's ref only; B's line untouched.
    const pushes = w.h.gitlab.pushLog.slice(pushesBefore);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.refspecs).toEqual([`refs/heads/${U_LINE}`]);
    expect(w.h.gitlab.headOf(NS, `refs/heads/${U_LINE}`)).toBe(head);
    expect(w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`)).toBe(b1);
    const emitted = w.events.slice(eventsBefore).map((e) => e.type);
    expect(emitted).toContain('history-changed');
    expect(emitted).toContain('work-changed');
    expect(w.events.slice(eventsBefore).find((e) => e.type === 'history-changed')).toMatchObject({ kind: 'revert', versionId: head });
    // History row reads as the F13e restore shape (undo = previousVersionId).
    const list = await w.get('/api/projects/p1/history', w.h.actorU);
    expect(list.body.versions[0]).toMatchObject({ versionId: head, kind: 'revert', restoredFrom: { versionId: b1 } });
    // A single-page copy carries the page in OD-Restore-Path (the F13e page-restore shape).
    await w.run(w.h.actorV, 'pricing.html', '<h1>b pricing 2</h1>', 'run-b2');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const one = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'] }, w.h.actorU);
    expect(one.status).toBe(200);
    expect(one.body.version.restoredFrom).toEqual({ versionId: w.h.gitlab.headOf(NS, `refs/heads/${V_LINE}`), path: 'pricing.html' });
    expect(gitLog(w, one.body.version.versionId)).toMatch(/^revert\(pricing\): copy from user-v's work/u);
    expect(a1).not.toBe(head);
  });

  it('T-copy-b: same line → 400; unknown ref → 404; stale expectedOwnHead → 409 before any write; active run → 409 WORK_LINE_BUSY; push failure → 200 + commit present', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    const b1 = await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const aRoot = w.h.clones.cloneRootFor('user-u', 'p1').root;
    const spawnedBefore = w.h.spawned.length;
    const same = await w.post('/api/projects/p1/work/copy-page', { fromRef: U_LINE, paths: ['index.html'] }, w.h.actorU);
    expect(same.status).toBe(400);
    expect(same.body.error).toMatchObject({ code: 'GITLAB_REF_INVALID', details: { reason: 'same-line' } });
    const bad = await w.post('/api/projects/p1/work/copy-page', { fromRef: 'od/x', paths: ['index.html'] }, w.h.actorU);
    expect(bad.status).toBe(400);
    const empty = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: [] }, w.h.actorU);
    expect(empty.status).toBe(400);
    const tooMany = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: Array.from({ length: 51 }, (_, i) => `p${i}.html`) }, w.h.actorU);
    expect(tooMany.status).toBe(400);
    expect(w.h.spawned.length).toBe(spawnedBefore);
    const unknown = await w.post('/api/projects/p1/work/copy-page', { fromRef: 'od/99-nobody/main', paths: ['index.html'] }, w.h.actorU);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('HISTORY_VERSION_NOT_FOUND');
    // Stale CAS: nothing written.
    const before = await readFile(path.join(aRoot, 'pricing.html'), 'utf8');
    const stale = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], expectedOwnHead: b1 }, w.h.actorU);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('HISTORY_REF_MOVED');
    expect(await readFile(path.join(aRoot, 'pricing.html'), 'utf8')).toBe(before);
    expect(w.local(w.h.actorU, `refs/heads/${U_LINE}`)).toBe(a1);
    // Busy.
    w.running.current = true;
    const busy = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], expectedOwnHead: a1 }, w.h.actorU);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('WORK_LINE_BUSY');
    w.running.current = false;
    // Missing at source → skipped 'missing'; nothing copied → 409 nothing to restore.
    const missing = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['nope.html'] }, w.h.actorU);
    expect(missing.status).toBe(409);
    expect(missing.body.error.code).toBe('HISTORY_NOTHING_TO_RESTORE');
    // Push failure: the version exists, the response is 200, a diagnostic is logged.
    w.h.gitlab.failNext('unavailable', 3);
    const res = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], expectedOwnHead: a1 }, w.h.actorU);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.copied).toEqual(['pricing.html']);
    expect(w.local(w.h.actorU, `refs/heads/${U_LINE}`)).toBe(res.body.version.versionId);
    expect(w.h.logs.some((l) => l.includes('team_sync_failed'))).toBe(true);
  });

  it('T-copy-c: B editing on the source line → needsAcknowledgement with nothing written; acknowledged → proceeds; B viewing → no ack; relay down → proceeds (K2)', async () => {
    w = await workHarness();
    const a1 = await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    w.presence.push({ memberId: 'm-v', name: 'V', ref: V_LINE, mode: 'editing', heartbeatAt: 't' });
    const first = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'] }, w.h.actorU);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ needsAcknowledgement: true, presence: [{ memberId: 'm-v', displayName: 'V', avatarUrl: null, mode: 'editing', heartbeatAt: 't' }] });
    expect(w.local(w.h.actorU, `refs/heads/${U_LINE}`)).toBe(a1);
    const second = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], acknowledgePresence: true }, w.h.actorU);
    expect(second.status).toBe(200);
    expect(second.body.copied).toEqual(['pricing.html']);
    // Viewing only → no acknowledgement needed (copy index.html back after a change on B's side).
    w.presence.length = 0;
    w.presence.push({ memberId: 'm-v', name: 'V', ref: V_LINE, mode: 'viewing' });
    await w.run(w.h.actorV, 'pricing.html', '<h1>b2</h1>', 'run-b2');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const third = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'] }, w.h.actorU);
    expect(third.status).toBe(200);
    expect(third.body.copied).toEqual(['pricing.html']);
    // Relay down (stale roster) with an editor listed: still informational — the same rule applies, never an error.
    w.healthy.current = false;
    w.presence.length = 0;
    await w.run(w.h.actorV, 'pricing.html', '<h1>b3</h1>', 'run-b3');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const fourth = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'] }, w.h.actorU);
    expect(fourth.status).toBe(200);
    expect(fourth.body.copied).toEqual(['pricing.html']);
    // Team version as a source works too (needs the team to differ from A's tree).
    const { mergeIntoTeam } = await import('./work-helpers.js');
    mergeIntoTeam(w.h, NS, `refs/heads/${V_LINE}`);
    await w.run(w.h.actorV, 'pricing.html', '<h1>b4</h1>', 'run-b4');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const aRoot = w.h.clones.cloneRootFor('user-u', 'p1').root;
    await writeFile(path.join(aRoot, 'pricing.html'), '<h1>mine</h1>');
    await w.history.commitNow({ project: w.project(), path: 'pricing.html', actor: w.h.actorU, kind: 'edit' });
    await w.settle();
    const fromTeam = await w.post('/api/projects/p1/work/copy-page', { fromRef: 'main', paths: ['pricing.html'] }, w.h.actorU);
    expect(fromTeam.status, JSON.stringify(fromTeam.body)).toBe(200);
    expect(gitLog(w, fromTeam.body.version.versionId)).toMatch(/copy from Team version/u);
    expect(gitLog(w, fromTeam.body.version.versionId)).toContain('OD-Restore-From-Work: main');
    expect(await readFile(path.join(aRoot, 'pricing.html'), 'utf8')).toBe('<h1>b3</h1>');
  });
});
