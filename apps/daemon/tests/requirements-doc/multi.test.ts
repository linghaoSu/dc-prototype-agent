// Many requirements per project (`specs/current/multi-requirements.md`) — the
// requirements service with two (and more) requirements in one project:
// independent confirmation and version numbers, a legacy single-document
// project read in place as `main` (versions byte-identical, never moved), page
// links to several requirements flagged stale only by the relevant change, the
// Reporter refusal per requirement, the run write scope across requirements,
// and requirement ids that try to escape the project. Project files live in a
// temp dir; GitLab is faked at the service's own seams; no agent CLI is used.

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REQUIREMENTS_DOC_PATH,
  encodeRequirementsVersionFile,
  parseRequirementSections,
  pageDesignedFromRecord,
  requirementsContentSha,
  requirementsDraftPath,
  requirementsVersionPath,
  type PublishResult,
} from '@open-design/contracts';

import { deleteProjectFile, readProjectFile, resolveProjectDir, writeProjectFile } from '../../src/projects.js';
import { createProjectSpecService } from '../../src/services/project-spec/index.js';
import { relocateRequirementWrites, requirementsRunWriteScope } from '../../src/runtimes/run-end-hooks.js';
import { createRequirementsDocService, type RequirementsDocContext, type RequirementsGitLabDeps } from '../../src/services/requirements-doc/index.js';
import { createResolveService } from '../../src/services/gitlab/resolve.js';
import { __resetGitLabCloneResolverForTests } from '../../src/projects.js';
import { decodeRequirementsVersionFile } from '@open-design/contracts';
import { gitAvailable } from '../project-history/helpers.js';
import { ownRefU, ownRefV, resolveHarness, type ResolveHarness } from '../gitlab/resolve-helpers.js';
import { folderHoldsProtectedRequirements, isProtectedRequirementsPath } from '../../src/services/requirements-doc/protected.js';

const A1 = '# 订单列表\n\n## 列表\n显示订单。\n\n## 导出\n导出 CSV。\n';
const A2_EXPORT = '# 订单列表\n\n## 列表\n显示订单。\n\n## 导出\n导出 Excel。\n';
const A3_LIST = '# 订单列表\n\n## 列表\n显示订单和金额。\n\n## 导出\n导出 Excel。\n';
const B1 = '# 订单详情\n\n## 详情\n显示明细。\n';
const B2 = '# 订单详情\n\n## 详情\n显示明细和物流。\n';

const DEV = { hubUserId: 'dev-1', username: 'dev', displayName: 'Dev', gitlab: { id: 11, username: 'dev' } } as never;
const REPORTER = { hubUserId: 'rep-1', username: 'rep', displayName: 'Reporter', gitlab: { id: 12, username: 'rep' } } as never;

let root: string;
let dir: string;
const pageMeta = new Map<string, Record<string, unknown>>();
const historyTitles: string[] = [];
let teamFiles = new Map<string, string>();

function service(opts: { team: boolean; extra?: Partial<Parameters<typeof createRequirementsDocService>[0]> }) {
  return createRequirementsDocService({
    projectsRoot: root,
    multiUser: opts.team,
    readProjectFile: async (_root, _id, name) => ({ buffer: await readFile(path.join(dir, name)) }),
    writeProjectFile: async (_root, _id, name, body) => {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), body);
    },
    deleteProjectFile: async (_root, _id, name) => { await rm(path.join(dir, String(name)), { force: true }); },
    resolveProjectDir: () => dir,
    listFiles: async () => [...pageMeta.entries()].map(([name, metadata]) => ({ name, kind: 'html', artifactManifest: { metadata } })),
    patchPageMetadata: async (_ctx, file, patch) => {
      const current = pageMeta.get(file);
      if (!current) return null;
      pageMeta.set(file, { ...current, ...(typeof patch === 'function' ? patch(current) : patch) });
      return pageMeta.get(file);
    },
    projectHistory: opts.team ? {
      list: async (_p: unknown, o?: { ref?: string | null }) => ({ versions: [], nextCursor: null, current: (o?.ref ? 'b'.repeat(40) : 'a'.repeat(40)) as never }),
      files: async () => ({ version: {} as never, files: [...teamFiles.keys()].map((name) => ({ name })) as never }),
      fileHistory: async () => ({ path: '', nextCursor: null, versions: [{ actor: { kind: 'user', displayName: 'Lead', hubUserId: 'lead-1' }, createdAt: Date.parse('2026-11-16T09:00:00Z') }] as never }),
      blob: async (_p: unknown, _v: string, rel: string) => ({ buffer: Buffer.from(teamFiles.get(rel) ?? ''), size: 0 }),
    } as never : null,
    recordHistory: async (_ctx, _paths, title) => { historyTitles.push(title); },
    openAnnotations: (_projectId, filePath) => (/^docs\/requirements\/req-[a-z0-9]+\/requirements\.md$/.test(filePath) ? 3 : 0),
    ...(opts.extra ?? {}),
  });
}

function ctx(actor: unknown, team: boolean, reqId?: string): RequirementsDocContext {
  return {
    projectId: 'p1',
    metadata: team ? { gitlab: { provider: 'gitlab', pathWithNamespace: 'team/p1', defaultBranch: 'main', projectId: 5 } } : {},
    actor: actor as never,
    workspace: null,
    ...(reqId ? { reqId } : {}),
  };
}

function fakeGitLab(level: number | null): RequirementsGitLabDeps {
  return {
    memberLevel: async () => level,
    unpublishedChanges: async () => [],
    publish: async () => ({ kind: 'merged', iid: 1, mergeCommit: 'c'.repeat(40), webUrl: 'https://gitlab/x', pagesUrl: null }) satisfies PublishResult,
  };
}

async function write(rel: string, text: string) {
  await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
  await writeFile(path.join(dir, rel), text);
}

function legacyVersionFile(n: number, content: string): string {
  // Written by the single-document daemon: no `reqId` in the record.
  return encodeRequirementsVersionFile({
    schema: 1, version: n, contentSha256: requirementsContentSha(content), sections: parseRequirementSections(content),
    basedOn: n > 1 ? n - 1 : null, submittedBy: { id: 'pm', name: 'PM' }, submittedAt: '2026-11-10T08:00:00.000Z', request: 'local', openAnnotations: 0,
  }, content);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'od-req-multi-'));
  dir = path.join(root, 'p1');
  await mkdir(dir, { recursive: true });
  pageMeta.clear();
  historyTitles.length = 0;
  teamFiles = new Map();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('two requirements in one project', () => {
  it('retries history recording for an already written draft after a GitLab lease burst', async () => {
    const base = ctx(DEV, true);
    const id = 'lease-draft';
    let attempts = 0;
    const outcomes: string[] = [];
    const svc = service({ team: true, extra: {
      recordHistory: async () => {
        attempts += 1;
        expect(await readFile(path.join(dir, requirementsDraftPath(id)), 'utf8')).toBe(A1);
        if (attempts === 1) throw Object.assign(new Error('GitLab lease rate limited'), {
          code: 'GITLAB_LEASE_RATE_LIMITED', status: 429, details: { retryAfterSec: 1 },
        });
      },
      emitProjectEvent: (_id, event) => {
        if (event.type === 'requirements-changed' && typeof event.outcome === 'string') outcomes.push(event.outcome);
      },
    } });
    expect(await svc.create(base, { id, title: 'Orders', content: A1 })).toMatchObject({ id, status: 'draft' });
    expect(attempts).toBe(2);
    expect(outcomes).toEqual(['created']);
    await expect(svc.create(base, { id, title: 'Duplicate' })).rejects.toMatchObject({ code: 'REQ_EXISTS' });
  });

  it('are created, confirmed and versioned independently', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    expect((await svc.list(base)).requirements).toEqual([]);

    const a = await svc.create(base, { title: 'Order list', content: A1 });
    const b = await svc.create(base, { title: '订单详情', group: '订单', content: B1 });
    // Minted ids carry a random suffix (readable part from the ASCII title, else `req`).
    expect(a.id).toMatch(/^order-list-[a-z0-9]{6}$/);
    expect(b.id).toMatch(/^req-[a-z0-9]{6}$/);
    const aId = a.id;
    const bId = b.id;
    expect(a).toMatchObject({ status: 'draft', order: 1, draftPath: `docs/requirements/${aId}/requirements.md`, lastConfirmed: null });
    expect(b).toMatchObject({ title: '订单详情', group: '订单', order: 2, openAnnotations: 3 });
    expect(a.createdAt).toEqual(expect.any(String));
    // Two requirements with the same (non-ASCII) title never share an id.
    const twin = await svc.create(base, { title: '订单详情' });
    expect(twin.id).not.toBe(bId);
    await svc.update(ctx(null, false, twin.id), { archived: true });
    await expect(svc.create(base, { title: 'x', id: aId })).rejects.toMatchObject({ code: 'REQ_EXISTS' });
    await expect(svc.create(base, { title: 'x', id: 'main' })).rejects.toMatchObject({ code: 'REQ_INVALID_ID' });

    const ca = ctx(null, false, aId);
    const cb = ctx(null, false, bId);
    await svc.confirm(ca, { mode: 'direct', expectedContentSha256: requirementsContentSha(A1) }, null);
    await svc.confirm(cb, { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, null);
    await write(requirementsDraftPath(aId), A2_EXPORT);
    const a2 = await svc.confirm(ca, { mode: 'direct', expectedContentSha256: requirementsContentSha(A2_EXPORT) }, null);
    expect(a2).toMatchObject({ version: 2, outcome: 'confirmed', status: { reqId: aId, current: 2 } });
    expect((await svc.status(cb))).toMatchObject({ reqId: bId, status: 'confirmed', current: 1, versions: [{ version: 1, path: `docs/requirements/${bId}/v1.md` }] });
    expect(await readdir(path.join(dir, 'docs/requirements', aId))).toEqual(expect.arrayContaining(['v1.md', 'v2.md', 'requirements.md', 'requirement.json']));
    // Nothing leaked into requirement main's places.
    await expect(readFile(path.join(dir, REQUIREMENTS_DOC_PATH))).rejects.toThrow();
    await expect(readFile(path.join(dir, requirementsVersionPath(1)))).rejects.toThrow();
    expect(historyTitles).toEqual(expect.arrayContaining([`Confirm requirement ${aId} v1`, `Confirm requirement ${bId} v1`, `Confirm requirement ${aId} v2`]));

    const list = await svc.list(base);
    expect(list.requirements.filter((r) => !r.archived).map((r) => [r.id, r.status, r.current])).toEqual([[aId, 'confirmed', 2], [bId, 'confirmed', 1]]);
    expect(list.requirements.find((r) => r.id === aId)!.lastConfirmed).toMatchObject({ version: 2, by: { id: 'local' } });

    // Rename / regroup / reorder / archive: the id never changes, nothing is deleted.
    const renamed = await svc.update(cb, { title: '订单详情页', group: null, order: 0, archived: true });
    expect(renamed).toMatchObject({ id: bId, title: '订单详情页', group: null, order: 0, archived: true, current: 1 });
    expect((await svc.list(base)).requirements.filter((r) => r.id !== twin.id).map((r) => r.id)).toEqual([bId, aId]);
    expect(await readFile(path.join(dir, 'docs/requirements', bId, 'v1.md'), 'utf8')).toContain('显示明细');
    await expect(svc.status(ctx(null, false, 'nope'))).rejects.toMatchObject({ code: 'REQ_NOT_FOUND', status: 404 });
  });

  it('a version file of one requirement is never read as another’s', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    await svc.create(base, { title: 'A', id: 'a', content: A1 });
    await svc.confirm(ctx(null, false, 'a'), { mode: 'direct', expectedContentSha256: requirementsContentSha(A1) }, null);
    await svc.create(base, { title: 'B', id: 'b', content: B1 });
    // Someone copies A's v1 into B's directory by hand: B still has no version.
    await write('docs/requirements/b/v1.md', await readFile(path.join(dir, 'docs/requirements/a/v1.md'), 'utf8'));
    expect(await svc.status(ctx(null, false, 'b'))).toMatchObject({ status: 'draft', current: null, versions: [] });
  });
});

describe('a project from before many requirements', () => {
  it('is requirement main, read in place: versions stay byte-identical and are never moved', async () => {
    const v1 = legacyVersionFile(1, A1);
    const v2 = legacyVersionFile(2, A2_EXPORT);
    await write(REQUIREMENTS_DOC_PATH, A3_LIST);
    await write(requirementsVersionPath(1), v1);
    await write(requirementsVersionPath(2), v2);
    pageMeta.set('pages/list.html', { designedFrom: { version: 1, docVersion: 1, contentSha256: requirementsContentSha(A1), sections: Object.fromEntries(parseRequirementSections(A1).map((s) => [s.id, s.sha])), at: 't' } });

    const svc = service({ team: false });
    const base = ctx(null, false);
    const list = await svc.list(base);
    expect(list.requirements).toEqual([expect.objectContaining({ id: 'main', title: '订单列表', status: 'draft', current: 2, draftPath: REQUIREMENTS_DOC_PATH, hasDraftChanges: true, linkedPages: 1, pagesNeedingUpdate: 1, createdAt: '2026-11-10T08:00:00.000Z', lastConfirmed: { version: 2, at: '2026-11-10T08:00:00.000Z', by: { id: 'pm', name: 'PM' } } })]);
    // The old single-document record is read as a link to main (all sections recorded).
    expect((await svc.projectPages(base)).pages[0]).toMatchObject({ file: 'pages/list.html', state: 'stale', links: [{ reqId: 'main', designedFrom: { scope: 'all', docVersion: 1 }, latest: 2 }] });

    // Working with another requirement and confirming main again never touches the old files.
    await svc.create(base, { title: 'B', id: 'b', content: B1 });
    await svc.confirm(ctx(null, false, 'b'), { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, null);
    const v3 = await svc.confirm(base, { mode: 'direct', expectedContentSha256: requirementsContentSha(A3_LIST) }, null);
    expect(v3).toMatchObject({ version: 3, status: { reqId: 'main', current: 3, path: REQUIREMENTS_DOC_PATH } });
    expect(await readFile(path.join(dir, requirementsVersionPath(1)), 'utf8')).toBe(v1);
    expect(await readFile(path.join(dir, requirementsVersionPath(2)), 'utf8')).toBe(v2);
    expect(await readFile(path.join(dir, 'docs/requirements/v3.md'), 'utf8')).toContain('"reqId":"main"');
    expect(historyTitles).toContain('Confirm requirements v3');
    expect((await readdir(path.join(dir, 'docs/requirements'))).sort()).toEqual(['b', 'v1.md', 'v2.md', 'v3.md']);

    // Giving main a title writes only its metadata.
    await svc.update(base, { title: '订单列表需求' });
    expect((await svc.status(base)).title).toBe('订单列表需求');
    expect(await readFile(path.join(dir, requirementsVersionPath(1)), 'utf8')).toBe(v1);
  });
});

describe('a page linked to two requirements', () => {
  it('is flagged only by the requirement whose used sections changed, naming requirement, versions and sections', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    await svc.create(base, { title: 'A', id: 'a', content: A1 });
    await svc.create(base, { title: 'B', id: 'b', content: B1 });
    const ca = ctx(null, false, 'a');
    const cb = ctx(null, false, 'b');
    await svc.confirm(ca, { mode: 'direct', expectedContentSha256: requirementsContentSha(A1) }, null);
    await svc.confirm(cb, { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, null);

    // The design run's record, fixed at creation: A's 列表 section only, all of B.
    const snapshot = await svc.designedFromSnapshot(base, { mode: 'design', reqId: 'a', version: 1, sections: ['列表'], also: [{ reqId: 'b', version: 1 }] });
    expect(snapshot!.record.requirements.a).toMatchObject({ scope: 'used', docVersion: 1 });
    expect(Object.keys(snapshot!.record.requirements.a!.sections)).toEqual(['列表']);
    expect(snapshot!.record.requirements.b).toMatchObject({ scope: 'all', docVersion: 1 });
    pageMeta.set('pages/orders.html', { designedFrom: snapshot!.record });
    pageMeta.set('pages/detail.html', { designedFrom: { version: 2, requirements: { b: pageDesignedFromRecord({ reqId: 'b', docVersion: 1, content: B1, at: 't' }) } } });

    // A v2 changes only 导出 — not used by the page.
    await write(requirementsDraftPath('a'), A2_EXPORT);
    await svc.confirm(ca, { mode: 'direct', expectedContentSha256: requirementsContentSha(A2_EXPORT) }, null);
    expect((await svc.projectPages(base)).stale).toBe(0);

    // A v3 changes 列表 — the orders page is stale for A only; the detail page is untouched.
    await write(requirementsDraftPath('a'), A3_LIST);
    await svc.confirm(ca, { mode: 'direct', expectedContentSha256: requirementsContentSha(A3_LIST) }, null);
    const orders = (await svc.projectPages(base, { file: 'pages/orders.html' })).pages[0]!;
    expect(orders.state).toBe('stale');
    expect(orders.links).toEqual([
      expect.objectContaining({ reqId: 'a', state: 'stale', latest: 3, designedFrom: expect.objectContaining({ docVersion: 1 }), changedSections: [{ id: '列表', title: '列表', change: 'changed' }] }),
      expect.objectContaining({ reqId: 'b', state: 'current', latest: 1 }),
    ]);
    expect((await svc.pages(cb)).pages.map((p) => [p.file, p.state])).toEqual([['pages/detail.html', 'current'], ['pages/orders.html', 'current']]);
    expect((await svc.pages(ca)).pages.map((p) => [p.file, p.state])).toEqual([['pages/orders.html', 'stale']]);
    const summaries = (await svc.list(base)).requirements;
    expect(summaries.find((r) => r.id === 'a')).toMatchObject({ linkedPages: 1, pagesNeedingUpdate: 1 });
    expect(summaries.find((r) => r.id === 'b')).toMatchObject({ linkedPages: 2, pagesNeedingUpdate: 0 });

    // A new B version flags both B pages; aligning orders with A keeps its B link and A's used-section scope.
    await write(requirementsDraftPath('b'), B2);
    await svc.confirm(cb, { mode: 'direct', expectedContentSha256: requirementsContentSha(B2) }, null);
    const aligned = await svc.align(ca, { file: 'pages/orders.html' });
    expect(aligned).toMatchObject({ reqId: 'a', state: 'current', latest: 3, designedFrom: { scope: 'used', alignedBy: { id: 'local' } } });
    const after = (await svc.projectPages(base, { file: 'pages/orders.html' })).pages[0]!;
    expect(after.links.map((l) => [l.reqId, l.state])).toEqual([['a', 'current'], ['b', 'stale']]);
  });
});

describe('authorization and protection per requirement', () => {
  it('a Reporter cannot confirm any requirement on a team project; a Developer can', async () => {
    const svc = service({ team: true });
    await write('docs/requirements/checkout/requirements.md', B1);
    const asReporter = ctx(REPORTER, true, 'checkout');
    await expect(svc.confirm(asReporter, { mode: 'review', expectedContentSha256: requirementsContentSha(B1) }, fakeGitLab(20))).rejects.toMatchObject({ code: 'REQ_CONFIRM_FORBIDDEN', status: 403 });
    await expect(svc.confirm(asReporter, { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, fakeGitLab(20))).rejects.toMatchObject({ code: 'REQ_CONFIRM_FORBIDDEN' });
    expect(await readdir(path.join(dir, 'docs/requirements/checkout'))).toEqual(['requirements.md']);
    expect((await svc.status(asReporter, { level: 20 })).permissions).toEqual({ canConfirm: false, reason: 'role' });
    const asDev = ctx(DEV, true, 'checkout');
    const ok = await svc.confirm(asDev, { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, fakeGitLab(30));
    expect(ok).toMatchObject({ version: 1, outcome: 'confirmed' });
  });

  it('requirement ids that escape the project are refused before any path is built', async () => {
    const svc = service({ team: false });
    for (const bad of ['../x', '..', 'a/b', 'A', 'pages', 'v1']) {
      await expect(svc.status(ctx(null, false, bad)), bad).rejects.toMatchObject({ code: 'REQ_INVALID_ID', status: 400 });
    }
    await expect(svc.create(ctx(null, false), { title: 't', id: '../../etc' })).rejects.toMatchObject({ code: 'REQ_INVALID_ID' });
    expect(await svc.promptContext(ctx(null, false), { mode: 'author', reqId: '../x' })).toBeNull();
    expect(await svc.promptContext(ctx(null, false), { mode: 'design', reqId: 'a', version: 1, also: [{ reqId: '../b', version: 1 }] })).toBeNull();
  });

  it('every requirement’s versions and metadata are daemon-owned; folder delete sees versions of any requirement', async () => {
    expect(isProtectedRequirementsPath('docs/requirements/a/v1.md')).toBe(true);
    expect(isProtectedRequirementsPath('docs/requirements/a/requirement.json')).toBe(true);
    expect(isProtectedRequirementsPath('docs/requirements/a/requirements.md')).toBe(false);
    expect(await folderHoldsProtectedRequirements(dir, 'docs/requirements/a')).toBe(false);
    await write('docs/requirements/a/v1.md', 'x');
    for (const folder of ['docs', 'docs/requirements', 'docs/requirements/a', '']) expect(await folderHoldsProtectedRequirements(dir, folder), folder).toBe(true);
    expect(await folderHoldsProtectedRequirements(dir, 'docs/requirements/b')).toBe(false);
    // A requirement with only its record and a draft is archived, never deleted with its folder.
    await write('docs/requirements/c/requirement.json', '{}');
    await write('docs/requirements/c/requirements.md', '# c');
    expect(await folderHoldsProtectedRequirements(dir, 'docs/requirements/c')).toBe(true);
  });

  it('an agent run cannot overwrite a frozen version or another requirement’s draft', async () => {
    const committed = new Map<string, string>([
      ['docs/requirements/a/requirements.md', A1],
      ['docs/requirements/b/requirements.md', B1],
      ['docs/requirements/b/v1.md', legacyVersionFile(1, B1)],
      ['docs/requirements/a/requirement.json', '{"schema":1}\n'],
      [REQUIREMENTS_DOC_PATH, '# main\n'],
      ['pages/a.html', '<h1>a</h1>'],
    ]);
    for (const [rel, body] of committed) await write(rel, body);
    // The author run for A rewrote A's draft (allowed), B's draft, B's v1, A's metadata, main's draft and a page.
    for (const rel of ['docs/requirements/a/requirements.md', 'docs/requirements/b/requirements.md', 'docs/requirements/b/v1.md', 'docs/requirements/a/requirement.json', REQUIREMENTS_DOC_PATH, 'pages/a.html']) {
      await write(rel, 'written by the run');
    }
    const spec = createProjectSpecService({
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
    const runCtx = { projectId: 'p1', metadata: null, actor: null, workspace: null };
    const touched = [...committed.keys()];
    const author = await spec.revertUnmanagedWrites(runCtx, { touchedPaths: touched, alsoRevert: requirementsRunWriteScope({ mode: 'author', reqId: 'a' }) });
    expect(author.reverted.sort()).toEqual(['docs/requirements/a/requirement.json', 'docs/requirements/b/requirements.md', 'docs/requirements/b/v1.md', REQUIREMENTS_DOC_PATH, 'pages/a.html'].sort());
    expect(await readFile(path.join(dir, 'docs/requirements/a/requirements.md'), 'utf8')).toBe('written by the run');
    for (const rel of ['docs/requirements/b/requirements.md', 'docs/requirements/b/v1.md', 'docs/requirements/a/requirement.json', REQUIREMENTS_DOC_PATH, 'pages/a.html']) {
      expect(await readFile(path.join(dir, rel), 'utf8'), rel).toBe(committed.get(rel));
    }
    // A design run keeps its pages and puts every requirement's draft back.
    for (const rel of ['docs/requirements/a/requirements.md', 'pages/a.html']) await write(rel, 'designed');
    const design = await spec.revertUnmanagedWrites(runCtx, { touchedPaths: ['docs/requirements/a/requirements.md', 'pages/a.html'], alsoRevert: requirementsRunWriteScope({ mode: 'design', reqId: 'a', version: 1 }) });
    expect(design.reverted).toEqual(['docs/requirements/a/requirements.md']);
    expect(await readFile(path.join(dir, 'pages/a.html'), 'utf8')).toBe('designed');
  });
});

describe('links to archived and unknown requirements, digest, runs that would create a requirement', () => {
  it('archived requirements ask for no update; an unknown id is reported as such; links carry titles', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    await svc.create(base, { title: 'A', id: 'a', content: A1 });
    await svc.create(base, { title: '订单详情', id: 'b', content: B1 });
    await svc.confirm(ctx(null, false, 'a'), { mode: 'direct', expectedContentSha256: requirementsContentSha(A1) }, null);
    await svc.confirm(ctx(null, false, 'b'), { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, null);
    pageMeta.set('pages/p.html', { designedFrom: { version: 2, requirements: {
      a: pageDesignedFromRecord({ reqId: 'a', docVersion: 1, content: A1, at: 't' }),
      b: pageDesignedFromRecord({ reqId: 'b', docVersion: 1, content: B1, at: 't' }),
      gone: pageDesignedFromRecord({ reqId: 'gone', docVersion: 1, content: B1, at: 't' }),
    } } });
    await write(requirementsDraftPath('b'), B2);
    await svc.confirm(ctx(null, false, 'b'), { mode: 'direct', expectedContentSha256: requirementsContentSha(B2) }, null);
    let page = (await svc.projectPages(base, { file: 'pages/p.html' })).pages[0]!;
    expect(page.links.map((l) => [l.reqId, l.title, l.archived, l.state])).toEqual([['a', 'A', false, 'current'], ['b', '订单详情', false, 'stale'], ['gone', null, false, 'unknown-requirement']]);
    expect(page.state).toBe('stale');
    expect(await svc.digest(base)).toEqual({ requirements: 2, inReview: 0, requirementsWithStalePages: 1, stalePages: 1 });

    // Archiving B: its stale link stays visible but flagged and no longer counts.
    await svc.update(ctx(null, false, 'b'), { archived: true });
    page = (await svc.projectPages(base, { file: 'pages/p.html' })).pages[0]!;
    expect(page.links.find((l) => l.reqId === 'b')).toMatchObject({ archived: true, state: 'stale' });
    expect(page.state).toBe('unknown-requirement');
    expect((await svc.list(base)).requirements.find((r) => r.id === 'b')).toMatchObject({ archived: true, linkedPages: 1, pagesNeedingUpdate: 0 });
    expect(await svc.digest(base)).toEqual({ requirements: 1, inReview: 0, requirementsWithStalePages: 0, stalePages: 0 });
  });

  it('a writing run for a requirement that was never created gets nothing (main always exists)', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    expect(await svc.promptContext(base, { mode: 'author', reqId: 'never-made' })).toBeNull();
    expect(await svc.exists(base, 'never-made')).toBe(false);
    expect(await svc.promptContext(base, { mode: 'author' })).toMatchObject({ prompt: { reqId: 'main' } });
    await svc.create(base, { title: 'Made', id: 'made' });
    expect(await svc.promptContext(base, { mode: 'sync-from-pages', reqId: 'made' })).toMatchObject({ prompt: { reqId: 'made', sourcePath: 'docs/requirements/made/requirements.md' } });
  });
});

describe('renumbering a requirement (reid)', () => {
  it('moves draft, metadata and other files to a new id and relinks the pages designed from it; main and confirmed local requirements keep their ids', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    await svc.create(base, { title: 'Checkout', id: 'checkout', content: A1 });
    await write('docs/requirements/checkout/notes/extra.txt', 'kept');
    pageMeta.set('pages/c.html', { designedFrom: { version: 2, requirements: {
      checkout: pageDesignedFromRecord({ reqId: 'checkout', docVersion: null, content: A1, at: 't' }),
      other: pageDesignedFromRecord({ reqId: 'other', docVersion: null, content: B1, at: 't' }),
    } } });
    pageMeta.set('pages/x.html', { designedFrom: { version: 2, requirements: { checkout: pageDesignedFromRecord({ reqId: 'checkout', docVersion: null, content: B1, at: 't' }) } } });
    const out = await svc.reid(ctx(null, false, 'checkout'), { newId: 'checkout-2' });
    expect(out).toMatchObject({ from: 'checkout', to: 'checkout-2', relinkedPages: ['pages/c.html'], summary: { id: 'checkout-2', title: 'Checkout', status: 'draft' } });
    expect(out.moved.map((m) => m.to).sort()).toEqual(['docs/requirements/checkout-2/notes/extra.txt', 'docs/requirements/checkout-2/requirement.json', 'docs/requirements/checkout-2/requirements.md']);
    await expect(readdir(path.join(dir, 'docs/requirements/checkout'))).resolves.toEqual(['notes']); // empty directory left behind on disk only
    expect(await readFile(path.join(dir, 'docs/requirements/checkout-2/requirements.md'), 'utf8')).toBe(A1);
    expect(JSON.parse(await readFile(path.join(dir, 'docs/requirements/checkout-2/requirement.json'), 'utf8'))).toMatchObject({ id: 'checkout-2', title: 'Checkout' });
    const c = pageMeta.get('pages/c.html')!.designedFrom as { requirements: Record<string, { reqId: string }> };
    expect(Object.keys(c.requirements).sort()).toEqual(['checkout-2', 'other']);
    expect(c.requirements['checkout-2']!.reqId).toBe('checkout-2');
    // A page designed from other text keeps its link (it was not designed from this requirement).
    expect(Object.keys((pageMeta.get('pages/x.html')!.designedFrom as { requirements: object }).requirements)).toEqual(['checkout']);
    expect(historyTitles.at(-1)).toBe('Renumber requirement checkout to checkout-2');

    await expect(svc.reid(base, {})).rejects.toMatchObject({ code: 'REQ_INVALID_ID' });
    await svc.confirm(ctx(null, false, 'checkout-2'), { mode: 'direct', expectedContentSha256: requirementsContentSha(A1) }, null);
    await expect(svc.reid(ctx(null, false, 'checkout-2'), {})).rejects.toMatchObject({ code: 'REQ_REID_REFUSED' });
    await expect(svc.reid(ctx(null, false, 'nope'), {})).rejects.toMatchObject({ code: 'REQ_NOT_FOUND' });
  });
});

describe('renumbering: resumable, run-safe, annotations, routes', () => {
  it('a renumbering that stopped while removing the old files resumes into the same id; a failure while writing removes what it wrote', async () => {
    let failDeletes = 1;
    const annotationMoves: string[] = [];
    let lockSeen = false;
    const svc: ReturnType<typeof service> = service({ team: false, extra: {
      moveAnnotations: (_ctx, from, to) => { annotationMoves.push(`${from} -> ${to}`); return 0; },
      writeProjectFile: async (_root, _id, name, body) => {
        if (String(name).includes('/deep-')) lockSeen = lockSeen || svc.isRenumbering(ctx(null, false));
        await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
        await writeFile(path.join(dir, name), body);
      },
      deleteProjectFile: async (_root, _id, name) => {
        if (failDeletes > 0 && String(name).endsWith('requirements.md')) { failDeletes -= 1; throw new Error('disk went away'); }
        await rm(path.join(dir, String(name)), { force: true });
      },
    } });
    const base = ctx(null, false);
    await svc.create(base, { title: 'Deep', id: 'deep', content: A1 });
    await write('docs/requirements/deep/a/b/c/d/e/f/notes.txt', 'deep file');
    await expect(svc.reid(ctx(null, false, 'deep'), {})).rejects.toThrow('disk went away');
    // Half-way: the new directory is complete, the old draft is still there.
    const half = (await readdir(path.join(dir, 'docs/requirements'))).filter((d) => d !== 'deep');
    expect(half).toHaveLength(1);
    const to = half[0]!;
    expect(JSON.parse(await readFile(path.join(dir, 'docs/requirements', to, 'requirement.json'), 'utf8'))).toMatchObject({ id: to, renumberedFrom: 'deep' });
    expect(await readFile(path.join(dir, 'docs/requirements', to, 'a/b/c/d/e/f/notes.txt'), 'utf8')).toBe('deep file');
    // Old ids already resolve to it.
    expect(await svc.resolveRequirementId(base, 'deep')).toBe('deep'); // the old draft is still on the line
    const again = await svc.reid(ctx(null, false, 'deep'), {});
    expect(again).toMatchObject({ from: 'deep', to, resumed: true });
    expect((await readdir(path.join(dir, 'docs/requirements'))).filter((d) => d !== 'deep')).toEqual([to]);
    await expect(readFile(path.join(dir, 'docs/requirements/deep/requirements.md'))).rejects.toThrow();
    expect(await svc.resolveRequirementId(base, 'deep')).toBe(to);
    expect([...(await svc.retiredIds(base))]).toEqual(['deep']);
    // Runs were held off while files moved; annotations followed every moved file, including those
    // the interrupted call moved before it stopped.
    expect(lockSeen).toBe(true);
    expect(svc.isRenumbering(ctx(null, false))).toBe(false);
    for (const rel of ['requirement.json', 'requirements.md', 'a/b/c/d/e/f/notes.txt']) {
      expect(annotationMoves).toContain(`docs/requirements/deep/${rel} -> docs/requirements/${to}/${rel}`);
    }
    // Finished: no longer marked in progress, history kept.
    const finished = JSON.parse(await readFile(path.join(dir, 'docs/requirements', to, 'requirement.json'), 'utf8'));
    expect(finished).toMatchObject({ renumberedFrom: 'deep', renumberedAt: expect.any(String) });
    expect(finished.renumbering).toBeUndefined();
    // A later reid of the old id is not a resume: there is nothing named deep any more.
    await expect(svc.reid(ctx(null, false, 'deep'), {})).rejects.toMatchObject({ code: 'REQ_NOT_FOUND' });
    // A third call had nothing left to move and named the same id (checked before it finished):
    expect(again.resumed).toBe(true);

    let failWrites = false;
    const svc2 = service({ team: false, extra: {
      writeProjectFile: async (_root, _id, name, body) => {
        if (failWrites && String(name).endsWith('requirements.md')) throw new Error('quota');
        await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
        await writeFile(path.join(dir, name), body);
      },
    } });
    await svc2.create(base, { title: 'W', id: 'w', content: B1 });
    failWrites = true;
    await expect(svc2.reid(ctx(null, false, 'w'), { newId: 'w-2' })).rejects.toThrow('quota');
    await expect(readdir(path.join(dir, 'docs/requirements/w-2'))).resolves.toEqual([]); // written files removed again
    expect(await readFile(path.join(dir, 'docs/requirements/w/requirements.md'), 'utf8')).toBe(B1);
  });

  it('waits for a running task; annotations of the moved files follow them; a directory without a record is renumbered with one', async () => {
    let running = true;
    const moves: Array<[string, string]> = [];
    const svc = service({ team: false, extra: {
      hasActiveRun: () => running,
      moveAnnotations: (_ctx, from, to) => { moves.push([from, to]); return from.endsWith('requirements.md') ? 2 : 0; },
    } });
    await write('docs/requirements/bare/requirements.md', '# 裸需求\n');
    await expect(svc.reid(ctx(null, false, 'bare'), {})).rejects.toMatchObject({ code: 'REQ_REID_REFUSED', status: 409, extra: { reason: 'run' } });
    running = false;
    const out = await svc.reid(ctx(null, false, 'bare'), { newId: 'bare-2' });
    expect(out).toMatchObject({ to: 'bare-2', movedAnnotations: 2, summary: { id: 'bare-2', title: '裸需求' } });
    expect(moves).toEqual([['docs/requirements/bare/requirements.md', 'docs/requirements/bare-2/requirements.md']]);
    expect(JSON.parse(await readFile(path.join(dir, 'docs/requirements/bare-2/requirement.json'), 'utf8'))).toMatchObject({ id: 'bare-2', title: '裸需求', renumberedFrom: 'bare' });
  });

  it('routes: Reporter refused; 400 / 404 / 409 shapes; success', async () => {
    const express = (await import('express')).default;
    const { registerRequirementsDocRoutes } = await import('../../src/routes/project/requirements.js');
    const svc = service({ team: false });
    await svc.create(ctx(null, false), { title: 'R', id: 'r', content: A1 });
    await svc.create(ctx(null, false), { title: 'C', id: 'c', content: B1 });
    await svc.confirm(ctx(null, false, 'c'), { mode: 'direct', expectedContentSha256: requirementsContentSha(B1) }, null);
    const app = express();
    app.use(express.json());
    const sendApiError = (res: any, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
    registerRequirementsDocRoutes(app as never, {
      db: {} as never,
      http: { sendApiError } as never,
      projectStore: { getProject: (_db: unknown, id: string) => (id === 'p1' ? { id: 'p1', metadata: {} } : null) } as never,
      authorizeProjectRequest: (async (req: any, res: any, _id: string, options: { mode: string }) => {
        if (options.mode === 'write' && req.get('x-test-role') === 'reporter') { sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'GitLab Developer access to this project is required to change it'); return false; }
        return true;
      }) as never,
      authorizeProjectToolRequest: (async () => null) as never,
      runActorForRequest: () => null,
      requirementsDoc: svc,
    });
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
        const resp = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: resp.status, body: await resp.json() as any };
      };
      const reporter = await post('/api/projects/p1/requirements/r/reid', {}, { 'x-test-role': 'reporter' });
      expect(reporter).toMatchObject({ status: 403, body: { error: { code: 'WORKSPACE_PROJECT_PERMISSION_DENIED' } } });
      expect(await readdir(path.join(dir, 'docs/requirements'))).toEqual(expect.arrayContaining(['r', 'c']));
      expect(await post('/api/projects/p1/requirements/main/reid', {})).toMatchObject({ status: 400, body: { error: { code: 'REQ_INVALID_ID' } } });
      expect(await post('/api/projects/p1/requirements/R/reid', {})).toMatchObject({ status: 400, body: { error: { code: 'REQ_INVALID_ID' } } });
      expect(await post('/api/projects/p1/requirements/r/reid', { newId: 7 })).toMatchObject({ status: 400, body: { error: { code: 'REQ_INVALID_ID' } } });
      expect(await post('/api/projects/p1/requirements/r/reid', { newId: 'c' })).toMatchObject({ status: 409, body: { error: { code: 'REQ_EXISTS' } } });
      expect(await post('/api/projects/p1/requirements/nope/reid', {})).toMatchObject({ status: 404, body: { error: { code: 'REQ_NOT_FOUND' } } });
      expect(await post('/api/projects/p1/requirements/c/reid', {})).toMatchObject({ status: 409, body: { error: { code: 'REQ_REID_REFUSED' }, reason: 'confirmed' } });
      const ok = await post('/api/projects/p1/requirements/r/reid', { newId: 'r-2' });
      expect(ok).toMatchObject({ status: 200, body: { from: 'r', to: 'r-2', resumed: false, summary: { id: 'r-2' } } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('renumbering follow-ups: run-end relocation, proof for record-less resume, run arriving mid-way', () => {
  it('relocation copies an old conversation’s writes only onto an unchanged target, never over later work, and only for an id no requirement uses', async () => {
    const svc = service({ team: false });
    const base = ctx(null, false);
    await svc.create(base, { title: 'Deep', id: 'deep', content: A1 });
    const before = Date.now() - 1;
    await svc.reid(ctx(null, false, 'deep'), { newId: 'deep-x' });
    const meta = JSON.parse(await readFile(path.join(dir, 'docs/requirements/deep-x/requirement.json'), 'utf8'));
    expect(meta.renumberedDraftSha256).toMatch(/^[0-9a-f]{64}$/);
    const relocate = await svc.relocations(base, before);
    expect([...relocate.entries()]).toEqual([['deep', { to: 'deep-x', draftSha256: meta.renumberedDraftSha256 }]]);
    // An old conversation's run wrote the old draft and a note: both land in deep-x (draft unchanged so far).
    await write('docs/requirements/deep/requirements.md', A2_EXPORT);
    await write('docs/requirements/deep/notes.md', 'note');
    const first = await relocateRequirementWrites(dir, ['docs/requirements/deep/requirements.md', 'docs/requirements/deep/notes.md', 'docs/requirements/deep/v1.md'], relocate);
    expect(first).toEqual({ relocated: ['docs/requirements/deep-x/requirements.md', 'docs/requirements/deep-x/notes.md'], refused: [] });
    expect(await readFile(path.join(dir, 'docs/requirements/deep-x/requirements.md'), 'utf8')).toBe(A2_EXPORT);
    // Once deep-x was edited since the renumbering, an old conversation never overwrites it — and what it
    // wrote is not lost: it is kept beside the target for the user to merge. An identical file is no conflict.
    await write('docs/requirements/deep/requirements.md', A3_LIST);
    await write('docs/requirements/deep/other.md', 'theirs');
    await write('docs/requirements/deep-x/other.md', 'mine');
    const second = await relocateRequirementWrites(dir, ['docs/requirements/deep/requirements.md', 'docs/requirements/deep/notes.md', 'docs/requirements/deep/other.md'], relocate, 'run-42');
    expect(second.relocated).toEqual([]);
    expect(second.refused).toEqual([
      { path: 'docs/requirements/deep/requirements.md', target: 'docs/requirements/deep-x/requirements.md', reason: 'target-edited', savedAs: 'docs/requirements/deep-x/requirements.conflict-run-42.md' },
      { path: 'docs/requirements/deep/other.md', target: 'docs/requirements/deep-x/other.md', reason: 'target-exists', savedAs: 'docs/requirements/deep-x/other.conflict-run-42.md' },
    ]);
    expect(await readFile(path.join(dir, 'docs/requirements/deep-x/requirements.md'), 'utf8')).toBe(A2_EXPORT);
    expect(await readFile(path.join(dir, 'docs/requirements/deep-x/requirements.conflict-run-42.md'), 'utf8')).toBe(A3_LIST);
    expect(await readFile(path.join(dir, 'docs/requirements/deep-x/other.md'), 'utf8')).toBe('mine');
    expect(await readFile(path.join(dir, 'docs/requirements/deep-x/other.conflict-run-42.md'), 'utf8')).toBe('theirs');
    // A requirement created under the old id afterwards is a real one: no relocation, and an old
    // conversation naming the id is not sent to deep-x.
    await rm(path.join(dir, 'docs/requirements/deep'), { recursive: true, force: true });
    await svc.create(base, { title: 'New deep', id: 'deep', content: B1 });
    expect((await svc.relocations(base, before)).size).toBe(0);
    expect(await svc.resolveRequirementId(base, 'deep', { since: before })).toBe('deep');
    // A requirement under the old id whose record cannot be read (no provable creation time): the id stays.
    await write('docs/requirements/deep/requirement.json', '{ not json');
    expect(await svc.resolveRequirementId(base, 'deep', { since: before })).toBe('deep');
  });

  it('a source without a record resumes only when every remaining file is already in the target', async () => {
    let failDeletes = 1;
    const svc = service({ team: false, extra: {
      deleteProjectFile: async (_root, _id, name) => {
        if (failDeletes > 0 && String(name).endsWith('requirements.md')) { failDeletes -= 1; throw new Error('stopped'); }
        await rm(path.join(dir, String(name)), { force: true });
      },
    } });
    await write('docs/requirements/bare/requirements.md', '# 裸\n');
    await expect(svc.reid(ctx(null, false, 'bare'), { newId: 'bare-2' })).rejects.toThrow('stopped');
    // The source changed after the interrupted call: no proof it is the same requirement → no resume,
    // it is renumbered on its own (a new id), and bare-2 keeps what it had.
    await write('docs/requirements/bare/requirements.md', '# 裸（改过）\n');
    const out = await svc.reid(ctx(null, false, 'bare'), {});
    expect(out.resumed).toBe(false);
    expect(out.to).not.toBe('bare-2');
    expect(await readFile(path.join(dir, 'docs/requirements/bare-2/requirements.md'), 'utf8')).toBe('# 裸\n');

    // With the remaining files identical to the target's copies it resumes.
    failDeletes = 1;
    await write('docs/requirements/plain/requirements.md', '# plain\n');
    await expect(svc.reid(ctx(null, false, 'plain'), { newId: 'plain-2' })).rejects.toThrow('stopped');
    expect(await svc.reid(ctx(null, false, 'plain'), {})).toMatchObject({ to: 'plain-2', resumed: true });
  });

  it('a run that starts while files are copied makes the renumbering give up and remove the copies', async () => {
    let checks = 0;
    const svc = service({ team: false, extra: { hasActiveRun: () => (checks += 1) > 1 } });
    await svc.create(ctx(null, false), { title: 'R', id: 'r', content: A1 });
    await expect(svc.reid(ctx(null, false, 'r'), { newId: 'r-2' })).rejects.toMatchObject({ code: 'REQ_REID_REFUSED', extra: { reason: 'run' } });
    await expect(readdir(path.join(dir, 'docs/requirements/r-2'))).resolves.toEqual([]);
    expect(await readFile(path.join(dir, 'docs/requirements/r/requirements.md'), 'utf8')).toBe(A1);
    expect(svc.isRenumbering(ctx(null, false))).toBe(false);
  });
});

describe.skipIf(!gitAvailable())('two work lines and the team version', { timeout: 120_000 }, () => {
  let p: ResolveHarness | null = null;
  afterEach(async () => {
    __resetGitLabCloneResolverForTests();
    if (p) { await p.h.gitlab.close(); await rm(p.h.dataDir, { recursive: true, force: true }); }
    p = null;
  });

  const meta = (id: string, title: string) => `${JSON.stringify({ schema: 1, id, title, order: 1, createdAt: '2026-11-19T00:00:00.000Z' }, null, 2)}\n`;
  const resolver = (r: ResolveHarness) => createResolveService({
    db: r.h.db, git: r.h.git, remote: r.h.remote, lease: r.h.lease, clones: r.h.clones, ownLine: r.ownLine,
    limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 }, multiUser: true,
    hasActiveRun: () => false,
    combine: { reserve: async () => { throw new Error('never combined'); }, cancel: async () => undefined, isRunAlive: () => false, runPrompt: () => null, release: async () => undefined },
    emit: () => undefined,
    log: () => undefined,
  });

  it('a requirement created with the same id on two lines is refused at publish and in the resolver; different ids publish', async () => {
    p = await resolveHarness();
    const r = p;
    // Each line creates its own requirement; ids differ (minted) → both reach the team version.
    const u1 = await r.run(r.h.actorU, { 'docs/requirements/req-aaaaaa/requirement.json': meta('req-aaaaaa', 'U'), 'docs/requirements/req-aaaaaa/requirements.md': '# U\n' }, 'run-u1');
    const v1 = await r.run(r.h.actorV, { 'docs/requirements/req-bbbbbb/requirement.json': meta('req-bbbbbb', 'V'), 'docs/requirements/req-bbbbbb/requirements.md': '# V\n' }, 'run-v1');
    expect((await r.publish.publish(r.h.actorV, r.project(), r.ctx, { expectedOwnHead: v1 })).kind).toBe('merged');
    expect((await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: u1 })).kind).toBe('merged');

    // The same id on both lines (what "first free req-<n>" used to mint): never combined.
    const u2 = await r.run(r.h.actorU, { 'docs/requirements/req-1/requirement.json': meta('req-1', '订单列表'), 'docs/requirements/req-1/requirements.md': '# 订单列表\n' }, 'run-u2');
    const v2 = await r.run(r.h.actorV, { 'docs/requirements/req-1/requirement.json': meta('req-1', '订单详情'), 'docs/requirements/req-1/requirements.md': '# 订单详情\n' }, 'run-v2');
    expect((await r.publish.publish(r.h.actorV, r.project(), r.ctx, { expectedOwnHead: v2 })).kind).toBe('merged');
    await expect(r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: u2 })).rejects.toMatchObject({ code: 'REQ_ID_COLLISION', status: 409, details: { requirements: ['req-1'] } });
    await expect(r.publish.updateFromTeam(r.h.actorU, r.project(), r.ctx, {})).rejects.toMatchObject({ code: 'REQ_ID_COLLISION' });
    await expect(resolver(r).open(r.h.actorU, r.project(), r.ctx)).rejects.toMatchObject({ code: 'REQ_ID_COLLISION' });
  });

  const reqService = (r: ResolveHarness) => createRequirementsDocService({
    projectsRoot: path.join(r.h.dataDir, 'projects'),
    multiUser: true,
    readProjectFile: readProjectFile as never,
    writeProjectFile: writeProjectFile as never,
    deleteProjectFile: deleteProjectFile as never,
    resolveProjectDir: resolveProjectDir as never,
    listFiles: async () => [],
    patchPageMetadata: async () => null,
    projectHistory: r.history,
    recordHistory: async (c, paths, title) => {
      const done = await r.history.commitNow({ project: r.project(), path: paths[0]!, extraPaths: paths.slice(1), kind: 'edit', title, actor: c.actor! } as never);
      expect((done as { kind?: string } | null)?.kind ?? 'committed').not.toBe('failed');
    },
    openAnnotations: () => 0,
  });
  const actorCtx = (r: ResolveHarness, actor: unknown, reqId: string): RequirementsDocContext => ({ projectId: r.project().id, metadata: r.project().metadata, actor: actor as never, workspace: null, reqId });
  const headOf = (r: ResolveHarness, actor: never) => r.local(actor, ['rev-parse', actor === (r.h.actorU as never) ? ownRefU : ownRefV]);

  it('REQ_ID_COLLISION → renumber mine → publish merges; both requirements and my version arrive intact', async () => {
    p = await resolveHarness();
    const r = p;
    const myText = '# 订单列表\n\n## 列表\n显示订单。\n';
    const myV1 = encodeRequirementsVersionFile({ schema: 1, reqId: 'req-1', version: 1, contentSha256: requirementsContentSha(myText), sections: parseRequirementSections(myText), basedOn: null, submittedBy: { id: 'u', name: 'U' }, submittedAt: '2026-11-19T01:00:00.000Z', request: 'direct', openAnnotations: 0 }, myText);
    await r.run(r.h.actorU, { 'docs/requirements/req-1/requirement.json': meta('req-1', '订单列表'), 'docs/requirements/req-1/requirements.md': myText, 'docs/requirements/req-1/v1.md': myV1 }, 'run-u');
    const theirs = `${JSON.stringify({ schema: 1, id: 'req-1', title: '订单详情', order: 1, createdAt: '2026-11-19T02:00:00.000Z' }, null, 2)}\n`;
    const v = await r.run(r.h.actorV, { 'docs/requirements/req-1/requirement.json': theirs, 'docs/requirements/req-1/requirements.md': '# 订单详情\n' }, 'run-v');
    expect((await r.publish.publish(r.h.actorV, r.project(), r.ctx, { expectedOwnHead: v })).kind).toBe('merged');
    await expect(r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: headOf(r, r.h.actorU as never) })).rejects.toMatchObject({ code: 'REQ_ID_COLLISION', details: { action: 'reid' } });

    const out = await reqService(r).reid(actorCtx(r, r.h.actorU, 'req-1'), { newId: 'order-list-u1u1u1' });
    expect(out.moved.map((m) => m.to).sort()).toEqual(['docs/requirements/order-list-u1u1u1/requirement.json', 'docs/requirements/order-list-u1u1u1/requirements.md', 'docs/requirements/order-list-u1u1u1/v1.md']);
    const published = await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: headOf(r, r.h.actorU as never) });
    expect(published.kind).toBe('merged');
    const show = (rel: string) => r.local(r.h.actorU, ['show', `${ownRefU}:${rel}`]);
    expect(show('docs/requirements/req-1/requirements.md')).toBe('# 订单详情');
    expect(show('docs/requirements/order-list-u1u1u1/requirements.md')).toBe(myText.trimEnd());
    const moved = decodeRequirementsVersionFile(show('docs/requirements/order-list-u1u1u1/v1.md') + '\n', 1, 'order-list-u1u1u1')!;
    expect(moved).toMatchObject({ tampered: false, content: myText, record: { reqId: 'order-list-u1u1u1', version: 1, contentSha256: requirementsContentSha(myText), submittedAt: '2026-11-19T01:00:00.000Z' } });
  });

  it('after a finished renumbering, the team’s requirement under the old id (taken in) is never treated as a resume; old conversations resolve to mine', async () => {
    p = await resolveHarness();
    const r = p;
    const svc = reqService(r);
    const myMeta = `${JSON.stringify({ schema: 1, id: 'deep', title: '我的', order: 1, createdAt: '2026-11-19T01:00:00.000Z' }, null, 2)}\n`;
    await r.run(r.h.actorU, { 'docs/requirements/deep/requirement.json': myMeta, 'docs/requirements/deep/requirements.md': '# 我的\n' }, 'run-u');
    const teamMeta = `${JSON.stringify({ schema: 1, id: 'deep', title: '团队的', order: 1, createdAt: '2026-11-19T02:00:00.000Z' }, null, 2)}\n`;
    const v = await r.run(r.h.actorV, { 'docs/requirements/deep/requirement.json': teamMeta, 'docs/requirements/deep/requirements.md': '# 团队的\n' }, 'run-v');
    expect((await r.publish.publish(r.h.actorV, r.project(), r.ctx, { expectedOwnHead: v })).kind).toBe('merged');
    const before = Date.now() - 1;
    const out = await svc.reid(actorCtx(r, r.h.actorU, 'deep'), { newId: 'deep-x' });
    expect(out).toMatchObject({ to: 'deep-x', resumed: false });
    // Take in the team's own `deep`.
    expect((await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: headOf(r, r.h.actorU as never) })).kind).toBe('merged');
    await r.publish.updateFromTeam(r.h.actorU, r.project(), r.ctx, {}).catch(() => undefined);
    const show = (rel: string) => r.local(r.h.actorU, ['show', `${ownRefU}:${rel}`]);
    expect(show('docs/requirements/deep/requirements.md')).toBe('# 团队的');
    // `reid deep` now names the team's requirement: refused, nothing changes.
    await expect(svc.reid(actorCtx(r, r.h.actorU, 'deep'), {})).rejects.toMatchObject({ code: 'REQ_REID_REFUSED', extra: { reason: 'from-team' } });
    expect(show('docs/requirements/deep/requirements.md')).toBe('# 团队的');
    expect(show('docs/requirements/deep-x/requirements.md')).toBe('# 我的');
    expect(JSON.parse(show('docs/requirements/deep-x/requirement.json'))).toMatchObject({ id: 'deep-x', createdAt: '2026-11-19T01:00:00.000Z', renumberedFrom: 'deep' });
    // Old ids: a conversation from before the renumbering meant mine; a new one means the team's.
    const c = actorCtx(r, r.h.actorU, 'deep');
    expect(await svc.resolveRequirementId(c, 'deep', { since: before })).toBe('deep-x');
    expect(await svc.resolveRequirementId(c, 'deep', { since: Date.now() + 1000 })).toBe('deep');
    expect(await svc.resolveRequirementId(c, 'deep')).toBe('deep');
    // The old id names a real requirement again (the team's): an old conversation's writes there stay its own.
    expect((await svc.relocations(c, before)).size).toBe(0);
    expect([...(await svc.retiredIds(c))]).toEqual([]);
  });

  it('a requirement created on the team, taken in, edited on my line and published again is not a collision', async () => {
    p = await resolveHarness();
    const r = p;
    await r.run(r.h.actorV, { 'v-notes.md': 'my own work\n' }, 'run-v0');
    const u = await r.run(r.h.actorU, { 'docs/requirements/req-team/requirement.json': meta('req-team', 'T'), 'docs/requirements/req-team/requirements.md': '# T\n' }, 'run-u');
    expect((await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: u })).kind).toBe('merged');
    expect((await r.publish.updateFromTeam(r.h.actorV, r.project(), r.ctx, {})).kind).not.toBe('up_to_date');
    const v = await r.run(r.h.actorV, { 'docs/requirements/req-team/requirements.md': '# T\n\n## 范围\nV 的修改\n' }, 'run-v');
    // The team moves on meanwhile, so V's publish combines (where the collision check runs).
    const u2 = await r.run(r.h.actorU, { 'notes.md': 'team moved\n' }, 'run-u2');
    expect((await r.publish.publish(r.h.actorU, r.project(), r.ctx, { expectedOwnHead: u2 })).kind).toBe('merged');
    expect((await r.publish.publish(r.h.actorV, r.project(), r.ctx, { expectedOwnHead: v })).kind).toBe('merged');
    // And renumbering it is refused: it is the team's requirement, not a collision.
    await expect(reqService(r).reid(actorCtx(r, r.h.actorV, 'req-team'), {})).rejects.toMatchObject({ code: 'REQ_REID_REFUSED' });
  });
});
