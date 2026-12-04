// F14g R-01 (accept), R-04, R-05, R-06, R-07, R-08, R-09, R-10, R-11 — the
// session service end to end over the fake GitLab: open → pick → combine (fake
// starter, real scratch tree) → harvest → accept lands ONE two-parent resolution
// version on the own line, pushes it through the T3 own-line push, never a
// marker, never a write to main; staging refs pruned on every terminal; the
// concurrency matrix maps to typed codes; the work tree follows accept.

import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { RunActor } from '../../src/auth/principal.js';
import { getProjectResolveSession } from '../../src/db.js';
import { __resetGitLabCloneResolverForTests } from '../../src/projects.js';
import { MARKER_RE, scanTreeForMarkers } from '../../src/services/gitlab/clashes.js';
import { PROJECT_HISTORY_GITATTRIBUTES_LEGACY, PROJECT_HISTORY_GITATTRIBUTES_V1 } from '../../src/services/project-history/repo.js';
import { createResolveService, type CombineRunStart, type ResolveService } from '../../src/services/gitlab/resolve.js';
import { parseCommitMessage } from '../../src/services/project-history/message.js';
import { gitAvailable } from './helpers.js';
import { ownRefU, resolveHarness, type ResolveHarness } from './resolve-helpers.js';

interface Rig {
  p: ResolveHarness;
  resolve: ResolveService;
  starts: Array<{ actor: RunActor; input: CombineRunStart & { scratchRoot: string } }>;
  alive: Set<string>;
  cancelled: string[];
  released: string[];
  aborted: string[];
  runPrompts: Map<string, string>;
  events: () => Array<Record<string, unknown>>;
}

describe.skipIf(!gitAvailable())('resolve service (F14g R-01, R-04…R-11)', () => {
  let rig: Rig | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (rig) { await rig.p.h.gitlab.close(); await rm(rig.p.h.dataDir, { recursive: true, force: true }); }
    rig = null;
  });

  async function setup(): Promise<Rig> {
    const p = await resolveHarness();
    const starts: Rig['starts'] = [];
    const alive = new Set<string>();
    const cancelled: string[] = [];
    const released: string[] = [];
    const aborted: string[] = [];
    const runPrompts = new Map<string, string>();
    let n = 0;
    const resolve = createResolveService({
      db: p.h.db, git: p.h.git, remote: p.h.remote, lease: p.h.lease, clones: p.h.clones, ownLine: p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true,
      hasActiveRun: (_projectId, actor) => p.hasActiveRun.current && p.hasActiveRun.for === actor.hubUserId,
      combine: {
        // F13c shape: the REAL run id keys `users/<hub>/run-tmp/<runId>/tree`; launch starts, abort drops.
        reserve: async (actor, _project, input) => {
          n += 1; const runId = `combine-${n}`;
          const scratchRoot = path.join(p.h.dataDir, 'users', actor.hubUserId, 'run-tmp', runId, 'tree');
          return {
            runId, conversationId: `conv-${n}`, scratchRoot,
            launch: async () => { starts.push({ actor, input: { ...input, scratchRoot } }); alive.add(runId); },
            abort: async () => { aborted.push(runId); await rm(path.dirname(scratchRoot), { recursive: true, force: true }); },
          };
        },
        cancel: async (runId) => { cancelled.push(runId); alive.delete(runId); },
        isRunAlive: (runId) => alive.has(runId),
        runPrompt: (runId) => runPrompts.get(runId) ?? null,
        release: async (actor, _p, runId) => { released.push(runId); await rm(path.join(p.h.dataDir, 'users', actor.hubUserId, 'run-tmp', runId), { recursive: true, force: true }); },
      },
      emit: (_id, payload) => { p.h.events.push(payload as never); },
      log: (m) => p.h.logs.push(m),
    });
    return { p, resolve, starts, alive, cancelled, released, aborted, runPrompts, events: () => p.h.events };
  }

  /** U and V both change files; V publishes; U fetches. */
  async function clash(r: Rig, files: Record<string, [string | Buffer, string | Buffer]>): Promise<void> {
    const uFiles: Record<string, string | Buffer> = {};
    const vFiles: Record<string, string | Buffer> = {};
    for (const [f, [u, v]] of Object.entries(files)) { uFiles[f] = u; vFiles[f] = v; }
    await r.p.run(r.p.h.actorU, uFiles, 'run-u', 'Make the hero bold. Use two columns.');
    r.runPrompts.set('run-u', 'Make the hero bold. Use two columns.');
    const v = await r.p.run(r.p.h.actorV, vFiles, 'run-v', 'Add a pricing table under the hero.');
    expect((await r.p.publish.publish(r.p.h.actorV, r.p.project(), r.p.ctx, { expectedOwnHead: v })).kind).toBe('merged');
  }

  const stagingRefs = (r: Rig, actor: RunActor) => r.p.local(actor, ['for-each-ref', '--format=%(refname)', 'refs/od-staging/']).split('\n').filter(Boolean);
  const mainRefs = (r: Rig) => ({ local: r.p.local(r.p.h.actorU, ['rev-parse', 'refs/heads/main']), remote: r.p.local(r.p.h.actorU, ['rev-parse', 'refs/remotes/origin/main']), fake: r.p.h.gitlab.headOf('platform-design/p1', 'refs/heads/main') });

  it('R-01/R-07/R-08/R-09/R-11: open → pick theirs notes.md, mine index.html → accept: two-parent resolve version on the own line, no marker, pushed via T3, main untouched, work tree follows', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'], 'notes.md': ['u notes\n', 'v notes\n'] });
    const s = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    // Snapshot after open's own fetch (which legitimately advances origin/<default>): nothing below may move these.
    const before = mainRefs(r);
    const spawnedBefore = r.p.h.spawned.length;
    expect(before.fake).toBe(s.teamHead);
    expect(s.state).toBe('ready'); // defaults: mine everywhere
    expect(s.clashes.map((c) => c.path).sort()).toEqual(['index.html', 'notes.md']);
    expect(s.picks).toEqual({ 'index.html': { choice: 'mine' }, 'notes.md': { choice: 'mine' } });
    expect(s.staging).toMatch(/^[0-9a-f]{40}$/u);
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([`refs/od-staging/${s.id}`]);
    // Staging commit carries OD-Resolve-Pending (not mistakable for a version) and never a marker.
    const stagingMsg = parseCommitMessage(r.p.local(r.p.h.actorU, ['log', '-1', '--format=%B', s.staging!]));
    expect(stagingMsg.kind).toBe('resolve');
    expect(stagingMsg.resolvePending).toBe(0);
    expect(await scanTreeForMarkers(r.p.h.git, (await r.p.ownLine.ensure(r.p.h.actorU, r.p.project())).repo, s.staging!)).toEqual([]);
    // Pick theirs for notes.md → new staging sha, old ref replaced.
    const s2 = await r.resolve.pick(r.p.h.actorU, r.p.project(), { path: 'notes.md', choice: 'theirs' });
    expect(s2.staging).not.toBe(s.staging);
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([`refs/od-staging/${s.id}`]);
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `refs/od-staging/${s.id}`])).toBe(s2.staging);
    const theirsNotes = s2.clashes.find((c) => c.path === 'notes.md')!.theirs!.blob;
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `${s2.staging}:notes.md`])).toBe(theirsNotes);
    // Work tree still holds U's bytes until accept.
    const uRoot = r.p.cloneRoot(r.p.h.actorU).root;
    expect(await readFile(path.join(uRoot, 'notes.md'), 'utf8')).toBe('u notes\n');
    const pushesBefore = r.p.h.gitlab.pushLog.length;
    const res = await r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s2.ownHead, expectedTeamHead: s2.teamHead });
    expect(res.pushed).toBe(true);
    expect(res.materialized).toEqual(['notes.md']);
    expect(res.version.kind).toBe('chore');
    expect(res.version.title).toBe('combine with team version');
    const own = r.p.local(r.p.h.actorU, ['rev-parse', ownRefU]);
    expect(own).toBe(res.version.versionId);
    const parents = r.p.local(r.p.h.actorU, ['rev-list', '--parents', '-n', '1', own]).split(' ').slice(1);
    expect(parents).toEqual([s2.ownHead, s2.teamHead]); // K8: order preserved
    const msg = parseCommitMessage(r.p.local(r.p.h.actorU, ['log', '-1', '--format=%B', own]));
    expect(msg.kind).toBe('resolve');
    expect(msg.resolveSession).toBe(s.id);
    expect(msg.resolvePicks).toEqual(expect.arrayContaining([{ path: 'index.html', pick: 'mine' }, { path: 'notes.md', pick: 'theirs' }]));
    expect(msg.resolvePending).toBe(0);
    expect(msg.mergeBase).toBe(s2.mergeBase);
    expect(msg.work).toBe('main');
    // R-01: bytes are exactly the picked blobs; no marker anywhere in the tree.
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `${own}:notes.md`])).toBe(theirsNotes);
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `${own}:index.html`])).toBe(s2.clashes.find((c) => c.path === 'index.html')!.mine!.blob);
    expect(await scanTreeForMarkers(r.p.h.git, (await r.p.ownLine.ensure(r.p.h.actorU, r.p.project())).repo, own)).toEqual([]);
    // `--first-parent` from the own head reaches the pre-session own head.
    expect(r.p.local(r.p.h.actorU, ['rev-list', '--first-parent', own])).toContain(s2.ownHead);
    // R-11: work tree follows accept.
    expect(await readFile(path.join(uRoot, 'notes.md'), 'utf8')).toBe('v notes\n');
    expect(await readFile(path.join(uRoot, 'index.html'), 'utf8')).toBe('<h1>u</h1>');
    // R-06: staging pruned. R-07: main untouched on every side. R-08: the only push is the T3 own refspec.
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([]);
    expect(mainRefs(r)).toEqual(before);
    const pushes = r.p.h.spawned.slice(spawnedBefore).filter((c) => c.argv.includes('push'));
    expect(pushes.length).toBeGreaterThanOrEqual(1);
    for (const c of pushes) expect(c.argv.slice(-4)).toEqual(['--porcelain', '--', expect.stringContaining('/platform-design/p1'), `${ownRefU}:${ownRefU}`]);
    expect(r.p.h.gitlab.pushLog.length).toBeGreaterThan(pushesBefore);
    expect(r.p.h.gitlab.headOf('platform-design/p1', ownRefU)).toBe(own);
    const updateRefs = r.p.h.spawned.slice(spawnedBefore).filter((c) => c.argv.includes('update-ref')).map((c) => c.argv.slice(c.argv.indexOf('update-ref')));
    expect(updateRefs.some((a) => a.includes('refs/heads/main') || a.includes('refs/remotes/origin/main'))).toBe(false);
    expect(getProjectResolveSession(r.p.h.db, s.id)).toMatchObject({ state: 'accepted', acceptedVersionId: own });
    // Now publish preflights clean (behind 0) and merges.
    const pre = await r.p.publish.preflight(r.p.h.actorU, r.p.project(), r.p.ctx);
    expect(pre.clashes).toEqual([]);
    expect(pre.behindTeam).toBe(0);
    expect((await r.p.publish.publish(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: own })).kind).toBe('merged');
    // Second accept → RESOLVE_ALREADY_ACCEPTED (before the head moved by publish would matter, we pass the old heads).
    await expect(r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s2.ownHead, expectedTeamHead: s2.teamHead })).rejects.toMatchObject({ code: 'RESOLVE_ALREADY_ACCEPTED' });
    expect(r.events().some((e) => e.type === 'resolve-changed' && e.state === 'accepted')).toBe(true);
  }, 90_000);

  it('R-04/R-05: combine starts a run with the requester actor, both original prompts and a scratch tree (theirs at path, mine beside); harvest → combined pick with the exact hashed blob; the own head never moves before accept', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'], 'hero.png': [Buffer.from([1, 2, 0, 3]), Buffer.from([1, 2, 0, 4])], 'app.css': ['a{}', 'b{}'] });
    const s = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    const ownBefore = r.p.local(r.p.h.actorU, ['rev-parse', ownRefU]);
    // Unsupported: binary asset and a .css (not a page).
    await expect(r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'hero.png' })).rejects.toMatchObject({ code: 'RESOLVE_PICK_UNSUPPORTED' });
    await expect(r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'app.css' })).rejects.toMatchObject({ code: 'RESOLVE_PICK_UNSUPPORTED' });
    const c = await r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html', note: 'keep the hero red' });
    expect(c.runId).toBe('combine-1');
    expect(c.session.state).toBe('combining');
    expect(c.session.picks['index.html']).toEqual({ choice: 'combining', runId: 'combine-1', conversationId: 'conv-1' });
    const start = r.starts[0]!;
    expect(start.actor).toBe(r.p.h.actorU); // K4: requester actor, same object
    expect(start.input.parentRunIds).toEqual(['run-v', 'run-u']);
    expect(start.input.message).toContain('Add a pricing table under the hero.'); // theirs: from the commit body only
    expect(start.input.message).toContain('Make the hero bold. Use two columns.'); // mine: in-memory run record
    expect(start.input.message).toContain('`index.html`');
    expect(start.input.message).toContain("[Designer's note for this redo: keep the hero red]");
    expect(start.input.message).toContain('<question-form> is disabled');
    // Scratch tree under users/<hub>/run-tmp: theirs at path, mine beside, no .git.
    expect(start.input.scratchRoot).toBe(path.join(r.p.h.dataDir, 'users', 'user-u', 'run-tmp', 'combine-1', 'tree')); // the REAL run id keys the F13c dir
    expect(await readFile(path.join(start.input.scratchRoot, 'index.html'), 'utf8')).toBe('<h1>v</h1>');
    expect(await readFile(path.join(start.input.scratchRoot, '.od', 'resolve', 'mine', 'index.html'), 'utf8')).toBe('<h1>u</h1>');
    expect(await readFile(path.join(start.input.scratchRoot, 'app.css'), 'utf8')).toBe('a{}'); // other clashes keep the current pick (mine)
    await expect(stat(path.join(start.input.scratchRoot, '.git'))).rejects.toThrow();
    await expect(stat(path.join(start.input.scratchRoot, '.gitlab-ci.yml'))).rejects.toThrow();
    // Second combine while one is live → RESOLVE_RUN_ACTIVE; pick on the combining path too.
    await expect(r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' })).rejects.toMatchObject({ code: 'RESOLVE_RUN_ACTIVE' });
    await expect(r.resolve.pick(r.p.h.actorU, r.p.project(), { path: 'index.html', choice: 'mine' })).rejects.toMatchObject({ code: 'RESOLVE_RUN_ACTIVE' });
    // Accept with a combining pick → RESOLVE_INCOMPLETE.
    await expect(r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s.ownHead, expectedTeamHead: s.teamHead })).rejects.toMatchObject({ code: 'RESOLVE_INCOMPLETE', details: { unresolved: ['index.html'] } });
    // The agent writes the combined page + a stray file.
    await writeFile(path.join(start.input.scratchRoot, 'index.html'), '<h1>u+v</h1>');
    await writeFile(path.join(start.input.scratchRoot, 'stray.txt'), 'x');
    r.alive.delete('combine-1');
    await r.resolve.harvest('combine-1', 'succeeded');
    const after = await r.resolve.get(r.p.h.actorU, r.p.project());
    const pick = after.picks['index.html']!;
    expect(pick.choice).toBe('combined');
    const blob = (pick as { blob: string }).blob;
    expect(r.p.local(r.p.h.actorU, ['cat-file', 'blob', blob])).toBe('<h1>u+v</h1>');
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `${after.staging}:index.html`])).toBe(blob);
    expect(after.extraWrites).toEqual(['stray.txt']);
    expect(after.state).toBe('ready');
    expect(r.released).toEqual(['combine-1']);
    await expect(stat(start.input.scratchRoot)).rejects.toThrow();
    expect(r.p.local(r.p.h.actorU, ['rev-parse', ownRefU])).toBe(ownBefore); // own head unchanged by the run
    // Harvest reasons: no-output, unchanged, markers, symlink, cancelled.
    const again = async (write: ((root: string) => Promise<void>) | null, outcome: 'succeeded' | 'failed' | 'cancelled' = 'succeeded') => {
      const cc = await r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' });
      const st = r.starts.at(-1)!;
      if (write) await write(st.input.scratchRoot);
      r.alive.delete(cc.runId);
      await r.resolve.harvest(cc.runId, outcome);
      return (await r.resolve.get(r.p.h.actorU, r.p.project())).picks['index.html'];
    };
    expect(await again(async (root) => { await rm(path.join(root, 'index.html')); })).toMatchObject({ choice: 'unresolved', reason: 'no-output' });
    expect(await again(null)).toMatchObject({ choice: 'unresolved', reason: 'unchanged' });
    expect(await again(async (root) => { await writeFile(path.join(root, 'index.html'), '<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n'); })).toMatchObject({ choice: 'unresolved', reason: 'markers' });
    expect(await again(async (root) => { await rm(path.join(root, 'index.html')); await symlink('/etc/hosts', path.join(root, 'index.html')); })).toMatchObject({ choice: 'unresolved', reason: 'no-output' });
    expect(await again(null, 'cancelled')).toMatchObject({ choice: 'unresolved', reason: 'cancelled' });
    // A pick clears the unresolved state; combined again then accept records OD-Parent-Run.
    const cc = await r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' });
    await writeFile(path.join(r.starts.at(-1)!.input.scratchRoot, 'index.html'), '<h1>final</h1>');
    r.alive.delete(cc.runId);
    await r.resolve.harvest(cc.runId, 'succeeded');
    const ready = await r.resolve.get(r.p.h.actorU, r.p.project());
    expect(ready.state).toBe('ready');
    const res = await r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: ready.ownHead, expectedTeamHead: ready.teamHead });
    const own = r.p.local(r.p.h.actorU, ['rev-parse', ownRefU]);
    expect(own).toBe(res.version.versionId);
    expect(r.p.local(r.p.h.actorU, ['cat-file', 'blob', `${own}:index.html`])).toBe('<h1>final</h1>');
    const msg = parseCommitMessage(r.p.local(r.p.h.actorU, ['log', '-1', '--format=%B', own]));
    expect(msg.parentRunId).toBe(cc.runId);
    expect(msg.resolvePicks).toEqual(expect.arrayContaining([{ path: 'index.html', pick: 'combined', runId: cc.runId }]));
    expect(await readFile(path.join(r.p.cloneRoot(r.p.h.actorU).root, 'index.html'), 'utf8')).toBe('<h1>final</h1>');
    expect(MARKER_RE.test(await readFile(path.join(r.p.cloneRoot(r.p.h.actorU).root, 'index.html'), 'utf8'))).toBe(false);
  }, 120_000);

  it('R-10/R-06/R-11: run commit mid-session → HISTORY_REF_MOVED + stale + picks carried; team moved → RESOLVE_TEAM_MOVED; unsaved edit → RESOLVE_UNSAVED_EDITS with no ref moved; discard cancels a live combine and prunes staging; sweeper rules', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'], 'notes.md': ['u\n', 'v\n'] });
    const s1 = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    await r.resolve.pick(r.p.h.actorU, r.p.project(), { path: 'notes.md', choice: 'theirs' });
    // A run lands on U's line (another file): heads moved → accept refuses, session stale, new session carries `theirs` for notes.md.
    await r.p.run(r.p.h.actorU, { 'other.html': '<p>o</p>' }, 'run-u3');
    await expect(r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s1.ownHead, expectedTeamHead: s1.teamHead })).rejects.toMatchObject({ code: 'HISTORY_REF_MOVED' });
    expect(getProjectResolveSession(r.p.h.db, s1.id)?.state).toBe('stale');
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([]);
    const s2 = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    expect(s2.id).not.toBe(s1.id);
    expect(s2.picks['notes.md']).toEqual({ choice: 'theirs' });
    expect(s2.picks['index.html']).toEqual({ choice: 'mine' });
    // Team moves (V publishes another page) → accept with the session heads → RESOLVE_TEAM_MOVED, stale, carried again.
    const v2 = await r.p.run(r.p.h.actorV, { 'v2.html': '<p>v2</p>' }, 'run-v2');
    expect((await r.p.publish.publish(r.p.h.actorV, r.p.project(), r.p.ctx, { expectedOwnHead: v2 })).kind).toBe('merged');
    await expect(r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s2.ownHead, expectedTeamHead: s2.teamHead })).rejects.toMatchObject({ code: 'RESOLVE_TEAM_MOVED' });
    expect(getProjectResolveSession(r.p.h.db, s2.id)?.state).toBe('stale');
    const s3 = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    expect(s3.teamHead).not.toBe(s2.teamHead);
    expect(s3.picks['notes.md']).toEqual({ choice: 'theirs' });
    expect(s3.state).toBe('ready');
    // Unsaved edit on a clashed path the resolution changes → refused, nothing moved.
    const uRoot = r.p.cloneRoot(r.p.h.actorU).root;
    await writeFile(path.join(uRoot, 'notes.md'), 'unsaved\n');
    const ownBefore = r.p.local(r.p.h.actorU, ['rev-parse', ownRefU]);
    await expect(r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s3.ownHead, expectedTeamHead: s3.teamHead })).rejects.toMatchObject({ code: 'RESOLVE_UNSAVED_EDITS', details: { paths: ['notes.md'] } });
    expect(r.p.local(r.p.h.actorU, ['rev-parse', ownRefU])).toBe(ownBefore);
    expect(getProjectResolveSession(r.p.h.db, s3.id)?.state).toBe('ready');
    await writeFile(path.join(uRoot, 'notes.md'), 'u\n');
    // Busy: MY active run → WORK_LINE_BUSY; a teammate's run on the same project does not block me (item 8).
    r.p.hasActiveRun.current = true; r.p.hasActiveRun.for = 'user-v';
    const pre = await r.resolve.get(r.p.h.actorU, r.p.project());
    expect(pre.state).toBe('ready');
    r.p.hasActiveRun.for = 'user-u';
    await expect(r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s3.ownHead, expectedTeamHead: s3.teamHead })).rejects.toMatchObject({ code: 'WORK_LINE_BUSY' });
    await expect(r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' })).rejects.toMatchObject({ code: 'WORK_LINE_BUSY' });
    expect(r.aborted).toEqual([]); // refused before any run was reserved
    r.p.hasActiveRun.current = false;
    // Start a combine, then discard: run cancelled, staging pruned, terminal.
    const c = await r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' });
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([`refs/od-staging/${s3.id}`]);
    await r.resolve.discard(r.p.h.actorU, r.p.project());
    expect(r.cancelled).toEqual([c.runId]);
    expect(getProjectResolveSession(r.p.h.db, s3.id)?.state).toBe('discarded');
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([]);
    await expect(r.resolve.get(r.p.h.actorU, r.p.project())).rejects.toMatchObject({ code: 'RESOLVE_NO_SESSION' });
    await expect(r.resolve.discard(r.p.h.actorU, r.p.project())).rejects.toMatchObject({ code: 'RESOLVE_NO_SESSION' });
    // A late harvest for the cancelled run is a no-op.
    await r.resolve.harvest(c.runId, 'succeeded');
    // Sweeper: a fresh live session's ref stays; a planted orphan ref and an old ref go; a live combining ref stays past 1 h.
    const s4 = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    const orphan = `refs/od-staging/${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}`;
    r.p.local(r.p.h.actorU, ['update-ref', orphan, s4.staging!]);
    expect((await r.resolve.sweepStagingRefs(r.p.h.actorU, r.p.project())).sort()).toEqual([orphan]);
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([`refs/od-staging/${s4.id}`]);
    // Age the staging commit past 1 h by re-writing it with an old committer date.
    const oldEnv = { ...process.env, GIT_DIR: r.p.cloneRoot(r.p.h.actorU).gitDir, GIT_COMMITTER_DATE: '1600000000 +0000', GIT_AUTHOR_DATE: '1600000000 +0000', GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const aged = execFileSync('git', ['commit-tree', '-p', s4.ownHead, '-p', s4.teamHead, '-m', 'old', `${s4.staging}^{tree}`], { cwd: r.p.cloneRoot(r.p.h.actorU).root, env: oldEnv, encoding: 'utf8' }).trim();
    r.p.local(r.p.h.actorU, ['update-ref', `refs/od-staging/${s4.id}`, aged]);
    // Live combining → kept.
    const c2 = await r.resolve.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' });
    r.p.local(r.p.h.actorU, ['update-ref', `refs/od-staging/${s4.id}`, aged]);
    expect(await r.resolve.sweepStagingRefs(r.p.h.actorU, r.p.project())).toEqual([]);
    // Run died without a harvest (daemon restart) → reconcileOnBoot flips to picking/unresolved; the >1 h ref now goes.
    r.alive.delete(c2.runId);
    expect(r.resolve.reconcileOnBoot()).toEqual([s4.id]);
    const flipped = getProjectResolveSession(r.p.h.db, s4.id)!;
    expect(flipped.state).toBe('picking');
    expect(JSON.parse(flipped.picksJson)['index.html']).toMatchObject({ choice: 'unresolved', reason: 'failed', lastRunId: c2.runId });
    expect(await r.resolve.sweepStagingRefs(r.p.h.actorU, r.p.project())).toEqual([`refs/od-staging/${s4.id}`]);
    expect(getProjectResolveSession(r.p.h.db, s4.id)?.staging).toBeNull();
    // A-M2: the next plain read (`get`, not only `open`) rebuilds the staging ref lazily (§4.2).
    const s4g = await r.resolve.get(r.p.h.actorU, r.p.project());
    expect(s4g.id).toBe(s4.id);
    expect(s4g.staging).toMatch(/^[0-9a-f]{40}$/u);
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([`refs/od-staging/${s4.id}`]);
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `refs/od-staging/${s4.id}`])).toBe(s4g.staging);
    const s4b = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    expect(s4b.id).toBe(s4.id);
    expect(s4b.staging).toBe(s4g.staging);
    // A-M3: the sweeper reports only refs it actually deleted — a CAS miss (ref moved under it) is not reported.
    const planted = `refs/od-staging/${'2'.repeat(8)}-2222-4222-8222-${'2'.repeat(12)}`;
    r.p.local(r.p.h.actorU, ['update-ref', planted, aged]);
    const movingGit = { ...r.p.h.git, run: async (verb: string, args: string[], opts: unknown) => {
      // Between for-each-ref and update-ref -d, move the planted ref (as a concurrent rebuild would).
      if (verb === 'update-ref' && args.includes(planted)) r.p.local(r.p.h.actorU, ['update-ref', planted, s4g.staging!]);
      return r.p.h.git.run(verb as never, args, opts as never);
    } } as typeof r.p.h.git;
    const racy = createResolveService({
      db: r.p.h.db, git: movingGit, remote: r.p.h.remote, lease: r.p.h.lease, clones: r.p.h.clones, ownLine: r.p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true, hasActiveRun: () => false, emit: () => {}, log: (m) => r.p.h.logs.push(m),
    });
    expect(await racy.sweepStagingRefs(r.p.h.actorU, r.p.project())).toEqual([]);
    expect(stagingRefs(r, r.p.h.actorU).sort()).toEqual([planted, `refs/od-staging/${s4.id}`].sort());
    expect(r.p.h.logs.some((m) => m.includes(planted) && /moved|mismatch|not deleted/iu.test(m))).toBe(true);
    // Second pass sees the fresh sha and deletes it.
    expect(await r.resolve.sweepStagingRefs(r.p.h.actorU, r.p.project())).toEqual([planted]);
    // liveFor → WorkLine.resolving facts.
    expect(r.resolve.liveFor('user-u', 'p1', ownRefU)).toEqual({ sessionId: s4.id, clashes: 2, state: 'picking' });
    expect(r.resolve.liveFor('user-v', 'p1', ownRefU)).toBeNull();
    // Opening a session on another user's line is impossible by construction: ensure() derives the own ref from the actor.
    expect((await r.p.ownLine.ensure(r.p.h.actorV, r.p.project())).ref.ref).toBe('refs/heads/od/43-user-v/main');
    // V's tree is untouched by everything U did.
    expect(await readFile(path.join(r.p.cloneRoot(r.p.h.actorV).root, 'index.html'), 'utf8')).toBe('<h1>v</h1>');
  }, 120_000);

  it('M1: a line whose committed .gitattributes is the legacy multi-pattern text gets ONE daemon-owned own-line refresh version before classifying, so merge=ours auto-keeps a both-changed .js', async () => {
    rig = await setup();
    const r = rig;
    // Rewrite U's committed .gitattributes to the legacy text with plumbing (as a pre-F14g project carries it).
    const a = r.p.h.actorU;
    await r.p.h.clones.ensureUserClone(a, r.p.project());
    const legacyBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.p.cloneRoot(a).root, env: { ...process.env, GIT_DIR: r.p.cloneRoot(a).gitDir }, input: PROJECT_HISTORY_GITATTRIBUTES_LEGACY, encoding: 'utf8' }).trim();
    const head0 = r.p.local(a, ['rev-parse', ownRefU]);
    const idx = path.join(r.p.cloneRoot(a).gitDir, 'test-index');
    const env = { ...process.env, GIT_DIR: r.p.cloneRoot(a).gitDir, GIT_INDEX_FILE: idx, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    execFileSync('git', ['read-tree', head0], { cwd: r.p.cloneRoot(a).root, env });
    execFileSync('git', ['update-index', '--cacheinfo', `100644,${legacyBlob},.gitattributes`], { cwd: r.p.cloneRoot(a).root, env });
    const tree = execFileSync('git', ['write-tree'], { cwd: r.p.cloneRoot(a).root, env, encoding: 'utf8' }).trim();
    const legacyCommit = execFileSync('git', ['commit-tree', '-p', head0, '-m', 'legacy attrs', tree], { cwd: r.p.cloneRoot(a).root, env, encoding: 'utf8' }).trim();
    r.p.local(a, ['update-ref', ownRefU, legacyCommit, head0]);
    await writeFile(path.join(r.p.cloneRoot(a).root, '.gitattributes'), PROJECT_HISTORY_GITATTRIBUTES_LEGACY);
    await r.p.ownLine.push(a, r.p.project(), { versionId: legacyCommit, trigger: 'run' });
    // Both sides change tokens.js and index.html; V publishes.
    await clash(r, { 'tokens.js': ['export const a = 2;\n', 'export const a = 3;\n'], 'index.html': ['<h1>u</h1>', '<h1>v</h1>'] });
    expect(r.p.localBuf(a, ['cat-file', 'blob', `${ownRefU}:.gitattributes`]).toString('utf8')).toBe(PROJECT_HISTORY_GITATTRIBUTES_LEGACY);
    const before = r.p.local(a, ['rev-parse', ownRefU]);
    const s = await r.resolve.open(a, r.p.project(), r.p.ctx);
    // tokens.js is auto-kept (merge=ours honoured), only index.html clashes.
    expect(s.clashes.map((c) => c.path)).toEqual(['index.html']);
    expect(s.autoKept).toEqual(['tokens.js']);
    // Exactly one own-line version was added: a chore whose tree differs from its parent only in .gitattributes.
    const after = r.p.local(a, ['rev-parse', ownRefU]);
    expect(after).not.toBe(before);
    expect(s.ownHead).toBe(after);
    expect(r.p.local(a, ['rev-parse', `${after}^`])).toBe(before);
    expect(r.p.local(a, ['diff-tree', '--name-only', '-r', before, after])).toBe('.gitattributes');
    expect(r.p.localBuf(a, ['cat-file', 'blob', `${after}:.gitattributes`]).toString('utf8')).toBe(PROJECT_HISTORY_GITATTRIBUTES_V1);
    const msg = parseCommitMessage(r.p.local(a, ['log', '-1', '--format=%B', after]));
    expect(msg.kind).toBe('chore');
    expect(await readFile(path.join(r.p.cloneRoot(a).root, '.gitattributes'), 'utf8')).toBe(PROJECT_HISTORY_GITATTRIBUTES_V1);
    // Idempotent: the second open adds nothing.
    await r.resolve.open(a, r.p.project(), r.p.ctx);
    expect(r.p.local(a, ['rev-parse', ownRefU])).toBe(after);
    // Nothing named main was written.
    expect(r.p.h.gitlab.headOf('platform-design/p1', 'refs/heads/main')).toBe(s.teamHead);
  }, 90_000);

  it('B5: only a merge=ours code file differs on both sides (GitLab would refuse it) → open gives a zero-clash, ready session listing it as kept; accept writes the two-parent combine and pushes', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'tokens.js': ['export const a = 2; // U\n', 'export const a = 3; // V\n'] });
    const s = await r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    expect(s.clashes).toEqual([]);
    expect(s.autoKept).toEqual(['tokens.js']);
    expect(s.state).toBe('ready');
    const res = await r.resolve.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s.ownHead, expectedTeamHead: s.teamHead });
    expect(res.pushed).toBe(true);
    const own = r.p.local(r.p.h.actorU, ['rev-parse', ownRefU]);
    expect(r.p.local(r.p.h.actorU, ['rev-list', '--parents', '-n', '1', own]).split(' ').slice(1)).toEqual([s.ownHead, s.teamHead]);
    // Yours is kept for tokens.js.
    expect(r.p.local(r.p.h.actorU, ['rev-parse', `${own}:tokens.js`])).toBe(r.p.local(r.p.h.actorU, ['rev-parse', `${s.ownHead}:tokens.js`]));
  }, 90_000);

  it('B5: identical edits on both sides stay clean → RESOLVE_NO_CLASHES', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'tokens.js': ['export const a = 9;\n', 'export const a = 9;\n'] });
    await expect(r.resolve.open(r.p.h.actorU, r.p.project(), r.p.ctx)).rejects.toMatchObject({ code: 'RESOLVE_NO_CLASHES' });
  }, 90_000);

  it('A-M1: a SQLite failure while recording the accept never leaves the own ref moved with a live row — the ref moves only after the row is written', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'] });
    // Fail the first UPDATE that flips the row to `accepted`.
    let failures = 0;
    const realDb = r.p.h.db;
    const flaky = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'prepare') return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!/UPDATE project_resolve_sessions/u.test(sql)) return stmt;
          return new Proxy(stmt, {
            get(t, k, rcv) {
              if (k !== 'run') return Reflect.get(t, k, rcv);
              return (...args: unknown[]) => {
                if (failures === 0 && args.includes('accepted')) { failures += 1; throw new Error('SQLITE_BUSY: database is locked'); }
                return (t.run as (...a: unknown[]) => unknown)(...args);
              };
            },
          });
        };
      },
    });
    const svc = createResolveService({
      db: flaky as never, git: r.p.h.git, remote: r.p.h.remote, lease: r.p.h.lease, clones: r.p.h.clones, ownLine: r.p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true, hasActiveRun: () => false, emit: () => {}, log: () => {},
    });
    const s = await svc.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    const ownBefore = r.p.local(r.p.h.actorU, ['rev-parse', ownRefU]);
    await expect(svc.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s.ownHead, expectedTeamHead: s.teamHead })).rejects.toThrow(/SQLITE_BUSY/u);
    expect(failures).toBe(1);
    // Invariant: the ref did not move; the row is still live and consistent; the next read works.
    expect(r.p.local(r.p.h.actorU, ['rev-parse', ownRefU])).toBe(ownBefore);
    expect(getProjectResolveSession(realDb, s.id)).toMatchObject({ state: 'ready', acceptedVersionId: null });
    const again = await svc.get(r.p.h.actorU, r.p.project());
    expect(again.id).toBe(s.id);
    // The retry lands normally.
    const res = await svc.accept(r.p.h.actorU, r.p.project(), r.p.ctx, { expectedOwnHead: s.ownHead, expectedTeamHead: s.teamHead });
    expect(r.p.local(r.p.h.actorU, ['rev-parse', ownRefU])).toBe(res.version.versionId);
    expect(getProjectResolveSession(realDb, s.id)).toMatchObject({ state: 'accepted', acceptedVersionId: res.version.versionId });
  }, 90_000);

  it('§4.2: a session past expiresAt flips to `expired` on the next read (staging pruned, 404 RESOLVE_NO_SESSION), and the sweeper flips it too', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'] });
    const clock = { now: Date.now() };
    const svc = createResolveService({
      db: r.p.h.db, git: r.p.h.git, remote: r.p.h.remote, lease: r.p.h.lease, clones: r.p.h.clones, ownLine: r.p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true, hasActiveRun: () => false, emit: (_id, p) => r.p.h.events.push(p as never), log: () => {}, now: () => clock.now,
    });
    const s = await svc.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    expect(s.expiresAt).toBe(s.createdAt + 24 * 60 * 60_000);
    clock.now = s.expiresAt + 1;
    await expect(svc.get(r.p.h.actorU, r.p.project())).rejects.toMatchObject({ code: 'RESOLVE_NO_SESSION', status: 404 });
    expect(getProjectResolveSession(r.p.h.db, s.id)?.state).toBe('expired');
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([]);
    expect(r.events().some((e) => e.type === 'resolve-changed' && e.sessionId === s.id && e.state === 'expired')).toBe(true);
    // Sweeper path: a second session past its TTL with its ref still present.
    clock.now = Date.now();
    const s2 = await svc.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    clock.now = s2.expiresAt + 1;
    expect(await svc.sweepStagingRefs(r.p.h.actorU, r.p.project())).toEqual([`refs/od-staging/${s2.id}`]);
    expect(getProjectResolveSession(r.p.h.db, s2.id)?.state).toBe('expired');
    expect(stagingRefs(r, r.p.h.actorU)).toEqual([]);
  }, 90_000);

  it('§4.5: two concurrent combine() calls on one session start exactly ONE run; the loser gets RESOLVE_RUN_ACTIVE; a failed start leaves the pick untouched', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'], 'pricing.html': ['<p>u</p>', '<p>v</p>'] });
    let n = 0;
    const starts: string[] = [];
    const aborted: string[] = [];
    let failNext = false;
    const gate: { release: (() => void) | null } = { release: null };
    const openGate = () => { const f = gate.release; gate.release = null; f?.(); };
    const svc = createResolveService({
      db: r.p.h.db, git: r.p.h.git, remote: r.p.h.remote, lease: r.p.h.lease, clones: r.p.h.clones, ownLine: r.p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true, hasActiveRun: () => false, emit: () => {}, log: () => {},
      combine: {
        reserve: async (actor, _p, input) => {
          n += 1; const runId = `c-${n}`;
          const scratchRoot = path.join(r.p.h.dataDir, 'users', actor.hubUserId, 'run-tmp', runId, 'tree');
          return {
            runId, conversationId: `cv-${n}`, scratchRoot,
            launch: async () => {
              // Slow launcher: hold until released so the second combine overlaps the first's launch window.
              await new Promise<void>((resolve) => { gate.release = resolve; });
              if (failNext) { failNext = false; throw Object.assign(new Error('no agent'), { code: 'BAD_REQUEST', status: 409 }); }
              starts.push(input.path);
            },
            abort: async () => { aborted.push(runId); await rm(path.dirname(scratchRoot), { recursive: true, force: true }); },
          };
        },
        cancel: async () => {}, isRunAlive: () => true, runPrompt: () => null, release: async () => {},
      },
    });
    await svc.open(r.p.h.actorU, r.p.project(), r.p.ctx);
    const first = svc.combine(r.p.h.actorU, r.p.project(), { path: 'index.html' });
    // Wait until the first call is parked inside `start`.
    while (!gate.release) await new Promise((res) => setTimeout(res, 5));
    const second = svc.combine(r.p.h.actorU, r.p.project(), { path: 'pricing.html' }).then(() => 'started' as const, (e: { code?: string }) => e.code ?? 'error');
    // The second must be refused WITHOUT waiting for the first start to finish.
    const secondOutcome = await Promise.race([second, new Promise<string>((res) => setTimeout(() => res('hung'), 2_000))]);
    expect(secondOutcome).toBe('RESOLVE_RUN_ACTIVE');
    openGate();
    const c1 = await first;
    expect(c1.runId).toBe('c-1');
    expect(starts).toEqual(['index.html']);
    expect(c1.session.state).toBe('combining');
    // A failed start restores the pick (mine) and the row state.
    r.alive.clear();
    const s = getProjectResolveSession(r.p.h.db, c1.session.id)!;
    const picks = JSON.parse(s.picksJson) as Record<string, { choice: string }>;
    picks['index.html'] = { choice: 'mine' };
    r.p.h.db.prepare(`UPDATE project_resolve_sessions SET picks_json = ?, state = 'ready' WHERE id = ?`).run(JSON.stringify(picks), s.id);
    failNext = true;
    const failing = svc.combine(r.p.h.actorU, r.p.project(), { path: 'pricing.html' });
    while (!gate.release) await new Promise((res) => setTimeout(res, 5));
    openGate();
    await expect(failing).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const after = await svc.get(r.p.h.actorU, r.p.project());
    expect(after.picks['pricing.html']).toEqual({ choice: 'mine' });
    expect(after.state).toBe('ready');
    expect(aborted).toEqual(['c-2']); // the never-started reservation was dropped with its scratch dir
    await expect(stat(path.join(r.p.h.dataDir, 'users', 'user-u', 'run-tmp', 'c-2'))).rejects.toThrow();
  }, 90_000);

  it('R-01 (service seam) / K5: a planted marker entry → RESOLVE_ENGINE_INVARIANT from open(), row `failed`, no staging ref, own head unchanged; assertPushShape refuses a refs/od-staging source', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'], 'notes.md': ['a\nu\n', 'a\nv\n'] });
    const a = r.p.h.actorU;
    await r.p.h.clones.ensureUserClone(a, r.p.project());
    const markerBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.p.cloneRoot(a).root, env: { ...process.env, GIT_DIR: r.p.cloneRoot(a).gitDir }, input: 'a\n<<<<<<< ours\nu\n=======\nv\n>>>>>>> theirs\n', encoding: 'utf8' }).trim();
    const tampered = createResolveService({
      db: r.p.h.db, git: r.p.h.git, remote: r.p.h.remote, lease: r.p.h.lease, clones: r.p.h.clones, ownLine: r.p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true, hasActiveRun: () => false, emit: (_id, p) => r.p.h.events.push(p as never), log: () => {},
      tamperStaging: (entries) => entries.map((e) => (e.path === 'notes.md' ? { ...e, sha: markerBlob } : e)),
    });
    const ownBefore = r.p.local(a, ['rev-parse', ownRefU]);
    await expect(tampered.open(a, r.p.project(), r.p.ctx)).rejects.toMatchObject({ code: 'RESOLVE_ENGINE_INVARIANT', status: 500 });
    expect(stagingRefs(r, a)).toEqual([]);
    expect(r.p.local(a, ['rev-parse', ownRefU])).toBe(ownBefore);
    const rows = r.p.h.db.prepare(`SELECT state FROM project_resolve_sessions WHERE project_id = 'p1'`).all() as Array<{ state: string }>;
    expect(rows.map((x) => x.state)).toEqual(['failed']);
    expect(r.events().some((e) => e.type === 'resolve-changed' && e.state === 'failed')).toBe(true);
    // A clean service opens a fresh session afterwards (the failed row is terminal).
    const s = await r.resolve.open(a, r.p.project(), r.p.ctx);
    expect(s.state).toBe('ready');
    // K5: the git seam refuses a staging ref as a push source, whatever the destination.
    const stagingRef = `refs/od-staging/${s.id}`;
    const { root, gitDir } = r.p.cloneRoot(a);
    await expect(r.p.h.git.run('push', ['--porcelain', '--', `${r.p.h.gitlab.url}/x.git`, `${stagingRef}:${stagingRef}`], { cwd: root, gitDir, credential: { token: 'glpat-x' }, pushRefspec: `${stagingRef}:${stagingRef}` } as never)).rejects.toThrow(/refspec shape refused/u);
    await expect(r.p.h.git.run('push', ['--porcelain', '--', `${r.p.h.gitlab.url}/x.git`, `${stagingRef}:${ownRefU}`], { cwd: root, gitDir, credential: { token: 'glpat-x' }, pushRefspec: `${stagingRef}:${ownRefU}` } as never)).rejects.toThrow(/refspec shape refused/u);
  }, 90_000);

  it('R-12: gitVersion below 2.38 → GITLAB_CONFLICTS_GIT_TOO_OLD from open; RESOLVE_NO_CLASHES when clean', async () => {
    rig = await setup();
    const r = rig;
    await clash(r, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'] });
    const old = createResolveService({
      db: r.p.h.db, git: r.p.h.git, remote: r.p.h.remote, lease: r.p.h.lease, clones: r.p.h.clones, ownLine: r.p.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true, hasActiveRun: () => false,
      gitVersion: async () => [2, 37], emit: () => {}, log: () => {},
    });
    await expect(old.open(r.p.h.actorU, r.p.project(), r.p.ctx)).rejects.toMatchObject({ code: 'GITLAB_CONFLICTS_GIT_TOO_OLD', status: 501 });
    // Clean: a fresh user C-like situation — V (already merged) has nothing clashing.
    await expect(r.resolve.open(r.p.h.actorV, r.p.project(), r.p.ctx)).rejects.toMatchObject({ code: 'RESOLVE_NO_CLASHES', status: 409 });
    await expect(r.resolve.get(r.p.h.actorV, r.p.project())).rejects.toMatchObject({ code: 'RESOLVE_NO_SESSION', status: 404 });
  }, 60_000);
});
