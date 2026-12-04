// Document-first lifecycle — the protected-version invariant
// (`services/requirements-doc/protected.ts`) exercised through the REAL write
// paths, not just the path predicate: whole-project and single-file history
// restore, the run-end revert (plus the run write scope of design / author
// runs), copying pages from another work line, clash resolution, and the
// publish gate that keeps a review-requested version in review.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REQUIREMENTS_DOC_PATH,
  encodeRequirementsVersionFile,
  parseRequirementSections,
  requirementsContentSha,
  type CopyPagesResponse,
} from '@open-design/contracts';

import { __resetGitLabCloneResolverForTests, deleteProjectFile, readProjectFile, resolveProjectDir, writeProjectFile } from '../../src/projects.js';
import { createResolveService } from '../../src/services/gitlab/resolve.js';
import { createProjectSpecService } from '../../src/services/project-spec/index.js';
import { requirementsRunWriteScope } from '../../src/runtimes/run-end-hooks.js';
import { folderHoldsProtectedRequirements, withoutProtectedRequirementsPaths } from '../../src/services/requirements-doc/protected.js';
import { createFixture, gitAvailable, type Fixture } from '../project-history/helpers.js';
import { resolveHarness, type ResolveHarness } from '../gitlab/resolve-helpers.js';
import { V_LINE, workHarness, type WorkHarness } from '../gitlab/work-helpers.js';

const V1_PATH = 'docs/requirements/v1.md';

function versionFile(content: string, request: 'direct' | 'review' | 'local' = 'direct'): string {
  return encodeRequirementsVersionFile({
    schema: 1,
    version: 1,
    contentSha256: requirementsContentSha(content),
    sections: parseRequirementSections(content),
    basedOn: null,
    submittedBy: { id: 'pm', name: 'PM' },
    submittedAt: '2026-11-16T08:00:00.000Z',
    request,
    openAnnotations: 0,
  }, content);
}

describe.skipIf(!gitAvailable())('history restore keeps requirements versions', () => {
  let fx: Fixture | null = null;
  afterEach(async () => { await fx?.cleanup(); fx = null; });

  it('a whole-project restore to a version before the confirmation leaves v1 in place and reports nothing incomplete', async () => {
    fx = await createFixture();
    const project = { id: 'req-restore' };
    await fx.write('req-restore', 'index.html', '<h1>v1</h1>');
    const a = await fx.service.commitRun({ project, runId: 'run_1', prompt: 'first', paths: ['index.html'] });
    await fx.write('req-restore', 'index.html', '<h1>v2</h1>');
    await fx.write('req-restore', V1_PATH, versionFile('# R\n'));
    await fx.service.commitNow({ project, path: V1_PATH, extraPaths: ['index.html'], kind: 'edit' });
    if (a.kind !== 'committed') throw new Error('seed failed');
    const result = await fx.service.restore(project, a.versionId, {});
    expect(result.incomplete).toBeUndefined();
    expect(await readFile(path.join(fx.projectsDir, 'req-restore', 'index.html'), 'utf8')).toBe('<h1>v1</h1>');
    expect(await readFile(path.join(fx.projectsDir, 'req-restore', V1_PATH), 'utf8')).toContain('od-requirements-version');
    // Restoring the version file itself is refused.
    await expect(fx.service.restore(project, a.versionId, { path: V1_PATH })).rejects.toMatchObject({ status: 400 });
  });
});

describe('run-end revert', () => {
  let root: string | null = null;
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = null; });

  it('puts an agent-written version file back and enforces the requirements run write scope', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-req-revert-'));
    const dir = path.join(root, 'p1');
    await mkdir(path.join(dir, 'docs', 'requirements'), { recursive: true });
    const committed = new Map<string, string>([[V1_PATH, versionFile('# R\n')], [REQUIREMENTS_DOC_PATH, '# R\n'], ['pages/a.html', '<h1>a</h1>']]);
    // The agent rewrote v1, edited the document and the page, and created a new page.
    await writeFile(path.join(dir, V1_PATH), 'tampered');
    await writeFile(path.join(dir, REQUIREMENTS_DOC_PATH), '# changed by a design run\n');
    await mkdir(path.join(dir, 'pages'), { recursive: true });
    await writeFile(path.join(dir, 'pages/a.html'), '<h1>changed</h1>');
    await writeFile(path.join(dir, 'pages/new.html'), '<h1>new</h1>');
    const svc = createProjectSpecService({
      projectsRoot: root,
      readProjectFile: readProjectFile as never,
      writeProjectFile: writeProjectFile as never,
      deleteProjectFile: deleteProjectFile as never,
      resolveProjectDir: resolveProjectDir as never,
      flow: { status: async () => { throw new Error('not used'); } },
      projectHistory: {
        available: () => true,
        list: async () => ({ versions: [], nextCursor: null, current: 'a'.repeat(40), available: true }),
        blob: async (_p: unknown, _v: string, rel: string) => {
          const body = committed.get(rel);
          if (body === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          return { buffer: Buffer.from(body), size: body.length };
        },
      } as never,
      componentCatalog: async () => null,
    });
    const ctx = { projectId: 'p1', metadata: null, actor: null, workspace: null };
    const touched = [V1_PATH, REQUIREMENTS_DOC_PATH, 'pages/a.html', 'pages/new.html'];

    // A design run: version file and the document go back; pages stay.
    const design = await svc.revertUnmanagedWrites(ctx, { touchedPaths: touched, alsoRevert: requirementsRunWriteScope({ mode: 'design', version: 1 }) });
    expect(design.reverted.sort()).toEqual([REQUIREMENTS_DOC_PATH, V1_PATH].sort());
    expect(await readFile(path.join(dir, V1_PATH), 'utf8')).toBe(committed.get(V1_PATH));
    expect(await readFile(path.join(dir, 'pages/a.html'), 'utf8')).toBe('<h1>changed</h1>');

    // An author run: pages go back (a new page is dropped); the document stays.
    await writeFile(path.join(dir, REQUIREMENTS_DOC_PATH), '# written by the author run\n');
    const author = await svc.revertUnmanagedWrites(ctx, { touchedPaths: touched, alsoRevert: requirementsRunWriteScope({ mode: 'author' }) });
    expect(author.reverted).toEqual(expect.arrayContaining(['pages/a.html', 'pages/new.html']));
    expect(await readFile(path.join(dir, 'pages/a.html'), 'utf8')).toBe('<h1>a</h1>');
    await expect(readFile(path.join(dir, 'pages/new.html'), 'utf8')).rejects.toThrow();
    expect(await readFile(path.join(dir, REQUIREMENTS_DOC_PATH), 'utf8')).toBe('# written by the author run\n');

    // A version file the agent DELETED (e.g. `rm` in a shell) is written back, not only a modified one.
    await rm(path.join(dir, V1_PATH));
    const deleted = await svc.revertUnmanagedWrites(ctx, { touchedPaths: [V1_PATH] });
    expect(deleted.reverted).toEqual([V1_PATH]);
    expect(await readFile(path.join(dir, V1_PATH), 'utf8')).toBe(committed.get(V1_PATH));

    // Any other run: only the protected version file is put back.
    expect(requirementsRunWriteScope(null)).toBeUndefined();
  });
});

describe.skipIf(!gitAvailable())('copy-page never carries a requirements version', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  it('skips docs/requirements/v1.md from a teammate line as reserved', async () => {
    w = await workHarness();
    await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    await w.h.clones.ensureUserClone(w.h.actorV, w.project());
    const bRoot = w.h.clones.cloneRootFor('user-v', 'p1').root;
    await mkdir(path.join(bRoot, 'docs', 'requirements'), { recursive: true });
    await writeFile(path.join(bRoot, V1_PATH), versionFile('# B\n'));
    await writeFile(path.join(bRoot, 'pricing.html'), '<h1>b</h1>');
    const rb = await w.history.commitRun({ project: w.project(), runId: 'run-b1', paths: [V1_PATH, 'pricing.html'], actor: w.h.actorV, prompt: 'b' });
    expect(rb.kind).toBe('committed');
    await w.ownLine.push(w.h.actorV, w.project(), { versionId: (rb as { versionId: string }).versionId, trigger: 'run' });
    await w.settle();
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    const res = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html', V1_PATH] }, w.h.actorU);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as CopyPagesResponse;
    expect(body.copied).toEqual(['pricing.html']);
    expect(body.skipped).toEqual(expect.arrayContaining([{ path: V1_PATH, reason: 'reserved' }]));
  });
});

describe.skipIf(!gitAvailable())('clash resolution and publish keep the team’s confirmation', { timeout: 90_000 }, () => {
  let p: ResolveHarness | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (p) { await p.h.gitlab.close(); await rm(p.h.dataDir, { recursive: true, force: true }); }
    p = null;
  });

  it('a version file confirmed on both lines resolves to the team’s copy; mine and combine are refused', async () => {
    p = await resolveHarness();
    const r = p;
    await r.run(r.h.actorU, { [V1_PATH]: versionFile('# U\n') }, 'run-u');
    const v = await r.run(r.h.actorV, { [V1_PATH]: versionFile('# V\n') }, 'run-v');
    expect((await r.publish.publish(r.h.actorV, r.project(), r.ctx, { expectedOwnHead: v })).kind).toBe('merged');
    const resolve = createResolveService({
      db: r.h.db, git: r.h.git, remote: r.h.remote, lease: r.h.lease, clones: r.h.clones, ownLine: r.ownLine,
      limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true,
      hasActiveRun: () => false,
      combine: {
        reserve: async () => { throw new Error('a requirements version must never reach a combine run'); },
        cancel: async () => undefined,
        isRunAlive: () => false,
        runPrompt: () => null,
        release: async () => undefined,
      },
      emit: () => undefined,
      log: () => undefined,
    });
    const s = await resolve.open(r.h.actorU, r.project(), r.ctx);
    expect(s.clashes.map((c) => c.path)).toContain(V1_PATH);
    expect(s.picks[V1_PATH]).toEqual({ choice: 'theirs' });
    await expect(resolve.pick(r.h.actorU, r.project(), { path: V1_PATH, choice: 'mine' })).rejects.toMatchObject({ code: 'RESOLVE_PICK_UNSUPPORTED', status: 409 });
    await expect(resolve.combine(r.h.actorU, r.project(), { path: V1_PATH })).rejects.toMatchObject({ code: 'RESOLVE_PICK_UNSUPPORTED' });
  });

  it('a pending version submitted through a review keeps a plain publish in review on a direct-merge workspace', async () => {
    p = await resolveHarness();
    const r = p;
    const head = await r.run(r.h.actorU, { [V1_PATH]: versionFile('# U\n', 'review') }, 'run-u');
    const result = await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: head });
    expect(result.kind).toBe('in_review');
  });

  it('a pending version confirmed directly merges as before', async () => {
    p = await resolveHarness();
    const r = p;
    const head = await r.run(r.h.actorU, { [V1_PATH]: versionFile('# U\n', 'direct') }, 'run-u');
    expect((await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: head })).kind).toBe('merged');
  });
});

describe('folder delete and project duplicate', () => {
  let root: string | null = null;
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = null; });

  it('a folder that holds a version file is refused; other folders are not', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-req-folder-'));
    await mkdir(path.join(root, 'docs', 'requirements'), { recursive: true });
    await mkdir(path.join(root, 'pages'), { recursive: true });
    expect(await folderHoldsProtectedRequirements(root, 'docs')).toBe(false); // no version yet
    await writeFile(path.join(root, V1_PATH), versionFile('# R\n'));
    for (const folder of ['docs', 'docs/requirements', 'docs/requirements/', '/docs', '']) {
      expect(await folderHoldsProtectedRequirements(root, folder), folder).toBe(true);
    }
    expect(await folderHoldsProtectedRequirements(root, 'pages')).toBe(false);
    expect(await folderHoldsProtectedRequirements(root, 'docs/other')).toBe(false);
  });

  it('a duplicate copies the working draft but no confirmed version', () => {
    const files = [{ name: REQUIREMENTS_DOC_PATH }, { name: V1_PATH }, { name: 'pages/a.html' }];
    expect(withoutProtectedRequirementsPaths(files, (f) => [f.name]).map((f) => f.name)).toEqual([REQUIREMENTS_DOC_PATH, 'pages/a.html']);
  });
});
