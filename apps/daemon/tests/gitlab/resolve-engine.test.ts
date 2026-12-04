// F14g R-01 (engine), R-02, R-02b, R-03, R-09 (parse), R-12 — the clash engine
// over a real git ≥ 2.38 and the external-layout clone: `merge=ours` resolves
// to ours only because of the driver pair (control run with the pair stripped
// proves it); `-merge`/`binary` paths are listed with ours' exact blob, never a
// stitched blob; picks reproduce exact blob ids and modes with no hash-object;
// the K1 scans refuse a planted marker; TOO_OLD only from the version gate.

import { execFileSync } from 'node:child_process';
import { chmod, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { __resetGitLabCloneResolverForTests } from '../../src/projects.js';
import {
  MARKER_RE,
  STAGING_REF_RE,
  assertNoMarkers,
  assertStagingTree,
  autoKeptPaths,
  buildStagingTree,
  classifyClashes,
  computeMergeTree,
  isCombineEligible,
  scanTreeForMarkers,
} from '../../src/services/gitlab/clashes.js';
import { formatCommitMessage, parseCommitMessage } from '../../src/services/project-history/message.js';
import { PRODUCT_GIT_IDENTITY } from '../../src/services/project-history/index.js';
import { treeEntry, type ReadDeps } from '../../src/services/project-history/read.js';
import { readHead, type RepoHandle } from '../../src/services/project-history/repo.js';
import { gitAvailable } from './helpers.js';
import { ownRefU, resolveHarness, type ResolveHarness } from './resolve-helpers.js';

describe.skipIf(!gitAvailable())('clash engine (F14g R-01…R-03, R-09, R-12)', () => {
  let p: ResolveHarness | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (p) { await p.h.gitlab.close(); await rm(p.h.dataDir, { recursive: true, force: true }); }
    p = null;
  });

  async function heads(x: ResolveHarness): Promise<{ repo: RepoHandle; ownHead: string; teamHead: string; mergeBase: string; readDeps: ReadDeps }> {
    const { repo } = await x.ownLine.ensure(x.h.actorU, x.project());
    const ownHead = (await readHead(x.h.git, repo))!;
    const teamHead = (await readHead(x.h.git, { ...repo, ref: 'refs/remotes/origin/main' }))!;
    const mergeBase = (await x.h.remote.mergeBase(repo, ownHead, teamHead))!;
    return { repo, ownHead, teamHead, mergeBase, readDeps: { git: x.h.git, productName: PRODUCT_GIT_IDENTITY.name, productEmail: PRODUCT_GIT_IDENTITY.email } };
  }

  /** U and V both change every listed file; V publishes (direct) so U is behind + ahead with clashes. */
  async function bothChanged(x: ResolveHarness, files: Record<string, [string | Buffer, string | Buffer]>, extra: { uPrompt?: string; vPrompt?: string } = {}): Promise<void> {
    const uFiles: Record<string, string | Buffer> = {};
    const vFiles: Record<string, string | Buffer> = {};
    for (const [f, [u, v]] of Object.entries(files)) { uFiles[f] = u; vFiles[f] = v; }
    await x.run(x.h.actorU, uFiles, 'run-u', extra.uPrompt);
    const v = await x.run(x.h.actorV, vFiles, 'run-v', extra.vPrompt);
    expect((await x.publish.publish(x.h.actorV, x.project(), x.ctx, { expectedOwnHead: v })).kind).toBe('merged');
    await x.h.clones.fetchUserClone(x.h.actorU, x.project(), { force: true });
  }

  it('R-02: merge=ours code paths resolve to ours (no clash, ownHead blob) — and only because of the driver pair', async () => {
    p = await resolveHarness();
    await bothChanged(p, { 'tokens.js': ['export const a = 2; // U\n', 'export const a = 3; // V\n'], 'index.html': ['<h1>u</h1>', '<h1>v</h1>'] });
    const { repo, ownHead, teamHead, mergeBase } = await heads(p);
    const mt = await computeMergeTree(p.h.git, repo, ownHead, teamHead, mergeBase);
    expect(mt.clashes).toEqual(['index.html']);
    const ours = await treeEntry(p.h.git, repo, ownHead, 'tokens.js');
    const merged = await treeEntry(p.h.git, repo, mt.tree, 'tokens.js');
    expect(merged?.sha).toBe(ours!.sha);
    expect(MARKER_RE.test(p.local(p.h.actorU, ['cat-file', 'blob', merged!.sha]))).toBe(false);
    // Control: the same repo without the pair lists tokens.js and stitches a marker hunk.
    const r = p.cloneRoot(p.h.actorU);
    const env = { ...process.env, GIT_DIR: r.gitDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    let out = '';
    try {
      out = execFileSync('git', ['merge-tree', '--write-tree', '--name-only', '-z', '--merge-base', mergeBase, ownHead, teamHead], { cwd: r.root, env, encoding: 'utf8' });
    } catch (err) {
      out = String((err as { stdout?: string }).stdout ?? '');
    }
    const fields = out.split('\0');
    expect(fields.slice(1)).toContain('tokens.js');
    const stitched = execFileSync('git', ['cat-file', 'blob', `${fields[0]}:tokens.js`], { cwd: r.root, env, encoding: 'utf8' });
    expect(stitched).toContain('<<<<<<<');
    // autoKept surfaces the code path the engine kept for the user.
    expect(await autoKeptPaths(p.h.git, repo, { mergeBase, ownHead, teamHead }, mt.clashes)).toEqual(['tokens.js']);
  }, 60_000);

  it('R-02b / R-12: -merge and binary paths clash with ours\' exact blob (no stitched blob); a rewritten work-tree .gitattributes changes nothing; TOO_OLD only from the version gate', async () => {
    p = await resolveHarness();
    const pngU = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    const pngV = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 8, 7]);
    await bothChanged(p, { 'index.html': ['<h1>u</h1>', '<h1>v</h1>'], 'hero.png': [pngU, pngV], 'notes.md': ['u notes\n', 'v notes\n'] });
    // A fake agent rewrites .gitattributes on disk: merge-tree reads the committed one.
    await writeFile(path.join(p.cloneRoot(p.h.actorU).root, '.gitattributes'), '* merge=union\n');
    const { repo, ownHead, teamHead, mergeBase, readDeps } = await heads(p);
    const mt = await computeMergeTree(p.h.git, repo, ownHead, teamHead, mergeBase);
    expect(mt.clashes.sort()).toEqual(['hero.png', 'index.html', 'notes.md']);
    const oursHtml = (await treeEntry(p.h.git, repo, ownHead, 'index.html'))!;
    const oursPng = (await treeEntry(p.h.git, repo, ownHead, 'hero.png'))!;
    expect((await treeEntry(p.h.git, repo, mt.tree, 'index.html'))!.sha).toBe(oursHtml.sha);
    expect((await treeEntry(p.h.git, repo, mt.tree, 'hero.png'))!.sha).toBe(oursPng.sha);
    // notes.md (no attribute): the raw tree holds a marker blob — an INPUT only (R-01 overwrites it).
    const rawNotes = (await treeEntry(p.h.git, repo, mt.tree, 'notes.md'))!;
    expect(MARKER_RE.test(p.local(p.h.actorU, ['cat-file', 'blob', rawNotes.sha]))).toBe(true);
    expect(await scanTreeForMarkers(p.h.git, repo, mt.tree)).toEqual(['notes.md']);
    const clashes = await classifyClashes(readDeps, repo, { mergeBase, ownHead, teamHead }, mt.clashes);
    const byPath = new Map(clashes.map((c) => [c.path, c]));
    expect(byPath.get('hero.png')).toMatchObject({ kind: 'both-added', fileKind: 'asset', binary: true, mine: { blob: oursPng.sha, mode: '100644' } });
    expect(byPath.get('index.html')).toMatchObject({ kind: 'both-changed', fileKind: 'page', binary: false, large: false });
    expect(byPath.get('notes.md')).toMatchObject({ kind: 'both-changed', fileKind: 'code' });
    expect(isCombineEligible(byPath.get('index.html')!)).toBe(true);
    expect(isCombineEligible(byPath.get('hero.png')!)).toBe(false);
    expect(isCombineEligible(byPath.get('notes.md')!)).toBe(false);
    // Prompts: both sides recorded through the F13e run trailers.
    expect(byPath.get('index.html')!.prompts.mine?.runId).toBe('run-u');
    expect(byPath.get('index.html')!.prompts.theirs?.runId).toBe('run-v');
    expect(byPath.get('index.html')!.prompts.theirs?.excerpt).toContain('Prompt for run-v');
    // R-12: `--merge-base` "unknown option" downgrades once, never to TOO_OLD; a plain unknown option → TOO_OLD.
    const realRun = p.h.git.run.bind(p.h.git);
    let downgraded = 0;
    (p.h.git as { run: typeof realRun }).run = async (sub, args, opts) => {
      if (sub === 'merge-tree' && args.includes('--merge-base')) {
        downgraded += 1;
        const { GitCommandError } = await import('../../src/services/project-history/git.js');
        throw new GitCommandError('merge-tree', 129, "error: unknown option `merge-base'\nusage: git merge-tree", undefined);
      }
      return realRun(sub, args, opts);
    };
    const again = await computeMergeTree(p.h.git, repo, ownHead, teamHead, mergeBase);
    expect(downgraded).toBe(1);
    expect(again.clashes.sort()).toEqual(mt.clashes.sort());
    (p.h.git as { run: typeof realRun }).run = async (sub, args, opts) => {
      if (sub === 'merge-tree') {
        const { GitCommandError } = await import('../../src/services/project-history/git.js');
        throw new GitCommandError('merge-tree', 129, "error: unknown option `write-tree'\nusage: git merge-tree", undefined);
      }
      return realRun(sub, args, opts);
    };
    await expect(computeMergeTree(p.h.git, repo, ownHead, teamHead, mergeBase)).rejects.toMatchObject({ code: 'GITLAB_CONFLICTS_GIT_TOO_OLD', status: 501 });
    (p.h.git as { run: typeof realRun }).run = realRun;
  }, 60_000);

  it('R-03 / R-01: picks reproduce exact blob ids and modes (no hash-object); a planted marker fails the K1 scan', async () => {
    p = await resolveHarness();
    // Executable on V's side; U deletes old-hero.svg while V changes it; U adds a file V also adds differently.
    await p.run(p.h.actorU, { 'index.html': '<h1>u</h1>', 'notes.md': 'u notes\n' }, 'run-u');
    await rm(path.join(p.cloneRoot(p.h.actorU).root, 'tokens.js'));
    const del = await p.history.commitNow({ project: p.project(), actor: p.h.actorU, path: 'tokens.js', title: 'remove tokens', kind: 'chore' });
    expect(del.kind).toBe('committed');
    await p.ownLine.push(p.h.actorU, p.project(), { versionId: null, trigger: 'edit' });
    const vRoot = p.cloneRoot(p.h.actorV).root;
    await p.h.clones.ensureUserClone(p.h.actorV, p.project());
    await writeFile(path.join(vRoot, 'run.sh'), '#!/bin/sh\necho v\n', { mode: 0o755 });
    const v = await p.run(p.h.actorV, { 'index.html': '<h1>v</h1>', 'notes.md': 'v notes\n', 'tokens.js': 'export const a = 9;\n' }, 'run-v');
    // run.sh (100755) only on V — not a clash; add a both-added page instead.
    void v;
    await writeFile(path.join(vRoot, 'run.sh'), '#!/bin/sh\necho v2\n', { mode: 0o755 });
    const v2 = await p.run(p.h.actorV, { 'run.sh': '#!/bin/sh\necho v2\n', 'new.html': '<p>v</p>' }, 'run-v2');
    await p.run(p.h.actorU, { 'new.html': '<p>u</p>' }, 'run-u2');
    expect((await p.publish.publish(p.h.actorV, p.project(), p.ctx, { expectedOwnHead: v2 })).kind).toBe('merged');
    await p.h.clones.fetchUserClone(p.h.actorU, p.project(), { force: true });
    const { repo, ownHead, teamHead, mergeBase, readDeps } = await heads(p);
    const mt = await computeMergeTree(p.h.git, repo, ownHead, teamHead, mergeBase);
    expect(mt.clashes.sort()).toEqual(['index.html', 'new.html', 'notes.md', 'tokens.js']);
    const clashes = await classifyClashes(readDeps, repo, { mergeBase, ownHead, teamHead }, mt.clashes);
    const byPath = new Map(clashes.map((c) => [c.path, c]));
    expect(byPath.get('tokens.js')!.kind).toBe('mine-deleted');
    expect(byPath.get('new.html')!.kind).toBe('both-added');
    expect(byPath.get('index.html')!.kind).toBe('both-changed');
    const theirsRunSh = (await treeEntry(p.h.git, repo, teamHead, 'run.sh'))!;
    expect(theirsRunSh.mode).toBe('100755');
    const calls = p.h.spawned.length;
    // All theirs.
    const picks = Object.fromEntries(mt.clashes.map((c) => [c, { choice: 'theirs' as const }]));
    const tree = await buildStagingTree(p.h.git, repo, { rawMergedTree: mt.tree, clashes, picks, indexTag: 'resolve-test' });
    for (const c of clashes) {
      const e = await treeEntry(p.h.git, repo, tree, c.path);
      expect(e?.sha, c.path).toBe(c.theirs!.blob);
      expect(e?.mode, c.path).toBe(c.theirs!.mode);
    }
    // run.sh (auto-merged from theirs) keeps its executable bit through the raw tree.
    expect((await treeEntry(p.h.git, repo, tree, 'run.sh'))!.mode).toBe('100755');
    expect(p.h.spawned.slice(calls).some((s) => s.argv.includes('hash-object'))).toBe(false);
    // mine on mine-deleted removes the entry; mine elsewhere keeps ownHead's blob.
    const minePicks = Object.fromEntries(mt.clashes.map((c) => [c, { choice: 'mine' as const }]));
    const tree2 = await buildStagingTree(p.h.git, repo, { rawMergedTree: mt.tree, clashes, picks: minePicks, indexTag: 'resolve-test' });
    expect(await treeEntry(p.h.git, repo, tree2, 'tokens.js')).toBeNull();
    expect((await treeEntry(p.h.git, repo, tree2, 'notes.md'))!.sha).toBe(byPath.get('notes.md')!.mine!.blob);
    expect(await scanTreeForMarkers(p.h.git, repo, tree2)).toEqual([]);
    // K1: plant the raw (marker) notes.md entry → RESOLVE_ENGINE_INVARIANT.
    const rawNotes = (await treeEntry(p.h.git, repo, mt.tree, 'notes.md'))!;
    await expect(buildStagingTree(p.h.git, repo, {
      rawMergedTree: mt.tree, clashes, picks: minePicks, indexTag: 'resolve-test',
      tamper: (entries) => entries.map((e) => (e.path === 'notes.md' ? { ...e, sha: rawNotes.sha } : e)),
    })).rejects.toMatchObject({ code: 'RESOLVE_ENGINE_INVARIANT', status: 500 });
    // And a foreign blob (neither side) also fails set-membership.
    const foreign = (await treeEntry(p.h.git, repo, teamHead, 'run.sh'))!;
    await expect(buildStagingTree(p.h.git, repo, { rawMergedTree: mt.tree, clashes, picks: minePicks, indexTag: 't', tamper: (es) => es.map((e) => (e.path === 'index.html' ? { ...e, sha: foreign.sha } : e)) })).rejects.toMatchObject({ code: 'RESOLVE_ENGINE_INVARIANT' });
    // Strict K1: an entry that IS one of the allowed blobs but not the one the pick names is refused too
    // (theirs' blob under a `mine` pick).
    const theirsNotes = byPath.get('notes.md')!.theirs!;
    await expect(assertStagingTree(p.h.git, repo, tree, clashes, minePicks)).rejects.toMatchObject({ code: 'RESOLVE_ENGINE_INVARIANT', details: expect.objectContaining({ path: expect.any(String) }) });
    void theirsNotes;
    // Second K1 pass over arbitrary paths: the raw tree's notes.md carries a marker; the picked tree does not.
    await expect(assertNoMarkers(p.h.git, repo, mt.tree, ['notes.md', 'index.html'])).rejects.toMatchObject({ code: 'RESOLVE_ENGINE_INVARIANT', details: { path: 'notes.md' } });
    await assertNoMarkers(p.h.git, repo, tree2, ['notes.md', 'index.html', 'run.sh', 'missing.txt']);
    void ownRefU;
  }, 90_000);

  it('STAGING_REF_RE accepts only refs/od-staging/<uuid v4>', () => {
    expect(STAGING_REF_RE.test(`refs/od-staging/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`)).toBe(true);
    expect(STAGING_REF_RE.test('refs/od-staging/11111111-2222-4333-8444-555555555555')).toBe(true);
    expect(STAGING_REF_RE.test('refs/od-staging/11111111-2222-3333-8444-555555555555')).toBe(false); // not v4
    expect(STAGING_REF_RE.test('refs/od-staging/11111111-2222-4333-c444-555555555555')).toBe(false); // bad variant nibble
    expect(STAGING_REF_RE.test('refs/od-staging/x')).toBe(false);
    expect(STAGING_REF_RE.test('refs/heads/od/42-u/main')).toBe(false);
    expect(STAGING_REF_RE.test('refs/od-staging/../heads/main')).toBe(false);
    expect(STAGING_REF_RE.test('refs/od-staging/11111111-2222-4333-8444-555555555555/x')).toBe(false);
    expect(STAGING_REF_RE.test(' refs/od-staging/11111111-2222-4333-8444-555555555555')).toBe(false);
  });

  it('R-03: a mode change on both sides (100755 vs 100644, same or different bytes) classifies as both-changed and the pick reproduces the side\'s mode', async () => {
    p = await resolveHarness();
    const uRoot = p.cloneRoot(p.h.actorU).root;
    const vRoot = p.cloneRoot(p.h.actorV).root;
    // Base: run.sh 100644 on main (V lands and publishes it first).
    await p.h.clones.ensureUserClone(p.h.actorV, p.project());
    await writeFile(path.join(vRoot, 'run.sh'), '#!/bin/sh\necho base\n', { mode: 0o644 });
    const v0 = await p.run(p.h.actorV, { 'run.sh': '#!/bin/sh\necho base\n' }, 'run-v0');
    expect((await p.publish.publish(p.h.actorV, p.project(), p.ctx, { expectedOwnHead: v0 })).kind).toBe('merged');
    await p.h.clones.fetchUserClone(p.h.actorU, p.project(), { force: true });
    await p.h.clones.fetchUserClone(p.h.actorV, p.project(), { force: true });
    // Move U's (still unused) line to the team version so run.sh exists at the merge base (test-side plumbing).
    await p.h.clones.ensureUserClone(p.h.actorU, p.project());
    const uLine = (await p.ownLine.ensure(p.h.actorU, p.project())).ref.ref;
    const team = p.local(p.h.actorU, ['rev-parse', 'refs/remotes/origin/main']);
    p.local(p.h.actorU, ['update-ref', uLine, team]);
    await writeFile(path.join(uRoot, 'run.sh'), '#!/bin/sh\necho base\n', { mode: 0o644 });
    // U: exec bit + text change; V: text change only.
    await writeFile(path.join(uRoot, 'run.sh'), '#!/bin/sh\necho mine\n');
    await chmod(path.join(uRoot, 'run.sh'), 0o755);
    await p.run(p.h.actorU, { 'run.sh': '#!/bin/sh\necho mine\n' }, 'run-u');
    await writeFile(path.join(vRoot, 'run.sh'), '#!/bin/sh\necho team\n', { mode: 0o644 });
    const v1 = await p.run(p.h.actorV, { 'run.sh': '#!/bin/sh\necho team\n' }, 'run-v1');
    expect((await p.publish.publish(p.h.actorV, p.project(), p.ctx, { expectedOwnHead: v1 })).kind).toBe('merged');
    await p.h.clones.fetchUserClone(p.h.actorU, p.project(), { force: true });
    const { repo, ownHead, teamHead, mergeBase, readDeps } = await heads(p);
    const mt = await computeMergeTree(p.h.git, repo, ownHead, teamHead, mergeBase);
    expect(mt.clashes).toEqual(['run.sh']);
    const [c] = await classifyClashes(readDeps, repo, { mergeBase, ownHead, teamHead }, mt.clashes);
    expect(c).toMatchObject({ kind: 'both-changed', mine: { mode: '100755' }, theirs: { mode: '100644' } });
    const t1 = await buildStagingTree(p.h.git, repo, { rawMergedTree: mt.tree, clashes: [c!], picks: { 'run.sh': { choice: 'mine' } }, indexTag: 't' });
    expect(await treeEntry(p.h.git, repo, t1, 'run.sh')).toMatchObject({ sha: c!.mine!.blob, mode: '100755' });
    const t2 = await buildStagingTree(p.h.git, repo, { rawMergedTree: mt.tree, clashes: [c!], picks: { 'run.sh': { choice: 'theirs' } }, indexTag: 't' });
    expect(await treeEntry(p.h.git, repo, t2, 'run.sh')).toMatchObject({ sha: c!.theirs!.blob, mode: '100644' });
  }, 90_000);

  it('R-09 (parse): resolve kind + multi-valued OD-Resolve-Pick (path containing "=") + OD-Resolve-Pending round-trip; summaryFor → chore', async () => {
    const msg = formatCommitMessage({
      type: 'chore', scope: 'pages', title: 'combine with team version', kind: 'resolve', actor: 'user-u', work: 'main',
      mergeBase: 'b'.repeat(40), resolveSession: '00000000-0000-4000-8000-000000000000',
      resolvePicks: [{ path: 'index.html', pick: 'combined', runId: 'run-9' }, { path: 'a=b/tokens.css', pick: 'mine' }, { path: 'x.md', pick: 'theirs' }],
      resolvePending: 0, parentRunId: 'run-9',
    });
    expect(msg).toContain('OD-Kind: resolve\n');
    expect(msg).toContain('OD-Resolve-Pick: index.html=combined:run-9\n');
    expect(msg).toContain('OD-Resolve-Pick: a=b/tokens.css=mine\n');
    expect(msg).not.toMatch(/OD-Resolve-Pick: .*;/u);
    const parsed = parseCommitMessage(msg);
    expect(parsed.kind).toBe('resolve');
    expect(parsed.resolveSession).toBe('00000000-0000-4000-8000-000000000000');
    expect(parsed.resolvePicks).toEqual([{ path: 'index.html', pick: 'combined', runId: 'run-9' }, { path: 'a=b/tokens.css', pick: 'mine' }, { path: 'x.md', pick: 'theirs' }]);
    expect(parsed.resolvePending).toBe(0);
    expect(parsed.parentRunId).toBe('run-9');
    const { summaryFor } = await import('../../src/services/project-history/read.js');
    const summary = summaryFor({ sha: 'c'.repeat(40), parents: [], authorTime: 1, authorName: 'U', authorEmail: 'u@x', message: msg, parsed }, [], null, { git: null as never, productName: 'x', productEmail: 'y' });
    expect(summary.kind).toBe('chore');
  });
});
