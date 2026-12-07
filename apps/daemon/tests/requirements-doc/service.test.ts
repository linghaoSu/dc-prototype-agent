// Document-first lifecycle (part 1) — the requirements-document service:
// state transitions, both confirm paths, the Reporter refusal, immutability
// of confirmed versions, starting a draft from a version, and page stale
// detection. Project files live in a temp dir; GitLab (team version, publish,
// member level) is faked at the service's own seams.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REQUIREMENTS_DOC_PATH,
  encodeRequirementsVersionFile,
  parseRequirementSections,
  decodeRequirementsVersionFile,
  isRequirementsVersionPath,
  pageDesignedFromRecord,
  requirementsContentSha,
  requirementsDraftPath,
  requirementsMetaPath,
  requirementsVersionPath,
  type PublishResult,
} from '@open-design/contracts';

import { createRequirementsDocService, RequirementsDocError, type RequirementsDocContext, type RequirementsDocServiceDeps, type RequirementsGitLabDeps } from '../../src/services/requirements-doc/index.js';
import { isProjectSpecOwnedPath } from '../../src/services/project-spec/paths.js';

const V1 = '# 订单审批\n\n## 背景与目标\n让主管在线审批订单。\n\n## 业务规则\n金额超过 1 万需要二级审批。\n';
const V2 = '# 订单审批\n\n## 背景与目标\n让主管在线审批订单。\n\n## 业务规则\n金额超过 5 千需要二级审批。\n';
const V3 = '# 订单审批\n\n## 背景与目标\n让主管在线审批订单。\n\n## 业务规则\n金额超过 3 千需要二级审批。\n';

function encodeTeamVersion(n: number, content: string): string {
  return encodeRequirementsVersionFile({
    schema: 1, version: n, contentSha256: requirementsContentSha(content), sections: parseRequirementSections(content),
    basedOn: null, submittedBy: { id: 'lead-1', name: 'Lead' }, submittedAt: '2026-11-16T07:00:00.000Z', request: 'direct', openAnnotations: 0,
  }, content);
}

const DEV = { hubUserId: 'dev-1', username: 'dev', displayName: 'Dev', gitlab: { id: 11, username: 'dev' } } as never;
const REPORTER = { hubUserId: 'rep-1', username: 'rep', displayName: 'Reporter', gitlab: { id: 12, username: 'rep' } } as never;

let root: string;
let dir: string;
const pageMeta = new Map<string, Record<string, unknown>>();
const historyTitles: string[] = [];
// The fake team version: which version files it holds (set by "merging").
let teamFiles = new Map<string, string>();

function service(opts: {
  team: boolean;
  beforeWrite?: (name: string) => void;
  files?: Pick<RequirementsDocServiceDeps, 'readProjectFile' | 'writeProjectFile'>;
}) {
  return createRequirementsDocService({
    projectsRoot: root,
    multiUser: opts.team,
    readProjectFile: async (_root, _id, name) => ({ buffer: await readFile(path.join(dir, name)) }),
    writeProjectFile: async (_root, _id, name, body) => {
      opts.beforeWrite?.(name);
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
    openAnnotations: () => 2,
    ...opts.files,
  });
}

function ctx(actor: unknown, team: boolean): RequirementsDocContext {
  return {
    projectId: 'p1',
    metadata: team ? { gitlab: { provider: 'gitlab', pathWithNamespace: 'team/p1', defaultBranch: 'main', projectId: 5 } } : {},
    actor: actor as never,
    workspace: null,
  };
}

function fakeGitLab(level: number | null, policy: 'direct_merge' | 'requires_approval' = 'direct_merge', unpublished: string[] = []) {
  const calls: Array<{ requireReview: boolean; title: string }> = [];
  const gitlab: RequirementsGitLabDeps = {
    memberLevel: async () => level,
    unpublishedChanges: async () => unpublished,
    publish: async (_actor, _project, input) => {
      calls.push({ requireReview: input.requireReview, title: input.title });
      // A merge brings the line's version files onto the team version.
      const merges = !input.requireReview && policy === 'direct_merge';
      if (merges) {
        for (const n of [1, 2, 3]) {
          const rel = requirementsVersionPath(n);
          try { teamFiles.set(rel, await readFile(path.join(dir, rel), 'utf8')); } catch { /* absent */ }
        }
        return { kind: 'merged', iid: 1, mergeCommit: 'c'.repeat(40), webUrl: 'https://gitlab/x', pagesUrl: null } satisfies PublishResult;
      }
      return { kind: 'in_review', iid: 2, webUrl: 'https://gitlab/mr/2', approvals: { required: 1, current: 0 }, pagesUrl: null } satisfies PublishResult;
    },
  };
  return { gitlab, calls };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function writeDoc(text: string) {
  await mkdir(path.join(dir, 'docs'), { recursive: true });
  await writeFile(path.join(dir, REQUIREMENTS_DOC_PATH), text);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'od-req-'));
  dir = path.join(root, 'p1');
  await mkdir(dir, { recursive: true });
  pageMeta.clear();
  historyTitles.length = 0;
  teamFiles = new Map();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('Feishu group intake drafts', () => {
  const message = { id: 'a'.repeat(64), text: '增加订单导出\n需要支持按状态筛选。' };
  const reqId = 'feishu-' + message.id.slice(0, 32);

  it('resumes an interrupted draft creation and preserves subsequent edits on retry', async () => {
    const c = ctx(null, false);
    const draftPath = requirementsDraftPath(reqId);
    let interrupt = true;
    const svc = service({ team: false, beforeWrite: (name) => {
      if (interrupt && name === draftPath) throw new Error('fixture interrupted draft write');
    } });
    await expect(svc.createFeishuIntakeDraft(c, message)).rejects.toThrow('fixture interrupted');
    const meta = JSON.parse(await readFile(path.join(dir, requirementsMetaPath(reqId)), 'utf8'));
    expect(meta.feishuIntakeId).toBe(message.id);
    expect(historyTitles).toHaveLength(0);

    interrupt = false;
    await expect(svc.createFeishuIntakeDraft(c, message)).resolves.toMatchObject({ id: reqId, title: '增加订单导出' });
    expect(await readFile(path.join(dir, draftPath), 'utf8')).toContain('需要支持按状态筛选。');
    await writeFile(path.join(dir, draftPath), '# 订单导出\n已补充 CSV 格式。\n');

    await expect(svc.createFeishuIntakeDraft(c, message)).resolves.toMatchObject({ id: reqId });
    expect(await readFile(path.join(dir, draftPath), 'utf8')).toContain('已补充 CSV 格式。');
    expect((await svc.list(c)).requirements.filter((row) => row.id === reqId)).toHaveLength(1);
  });

  it('refuses to replace a requirement already using the receipt-derived id', async () => {
    const c = ctx(null, false);
    const svc = service({ team: false });
    await svc.create(c, { id: reqId, title: 'Existing requirement', content: V1 });
    await expect(svc.createFeishuIntakeDraft(c, message)).rejects.toMatchObject({ code: 'REQ_EXISTS' });
    expect(await readFile(path.join(dir, requirementsDraftPath(reqId)), 'utf8')).toBe(V1);
  });
});

describe('local project (no team version)', () => {
  it('clears legacy feature group membership through both requirement editors', async () => {
    const svc = service({ team: false });
    const project = ctx(null, false);
    const reqId = 'order-routing';
    const requirement = { ...project, reqId };
    await svc.create(project, { id: reqId, title: 'Order routing', group: 'orders', content: V1 });
    expect(await svc.status(requirement)).toMatchObject({ groupId: 'orders' });
    await svc.update(requirement, { groupId: null });
    expect((await svc.status(requirement)).groupId).toBeUndefined();

    await svc.update(requirement, { group: 'routing' });
    expect(await svc.status(requirement)).toMatchObject({ groupId: 'routing' });
    await svc.saveDraft(requirement, { groupId: null });
    const { requirements } = await svc.list(project);
    expect(requirements.find(({ id }) => id === reqId)).toBeDefined();
    expect(requirements.find(({ id }) => id === reqId)?.groupId).toBeUndefined();
  });

  it('commits only one change when a rich draft save and PATCH share the same starting SHA', async () => {
    // Keep main discoverable on disk while file I/O resolves in memory.
    await writeDoc(V1);
    const files = new Map<string, string>([[REQUIREMENTS_DOC_PATH, V1]]);
    const writing = deferred();
    const finishWrite = deferred();
    let firstWrite = true;
    const svc = service({
      team: false,
      files: {
        readProjectFile: async (_root, _id, name) => {
          const body = files.get(name);
          if (body === undefined) throw new Error('Missing fixture file');
          return { buffer: Buffer.from(body) };
        },
        writeProjectFile: async (_root, _id, name, body) => {
          if (firstWrite) {
            firstWrite = false;
            writing.resolve();
            await finishWrite.promise;
          }
          files.set(name, typeof body === 'string' ? body : body.toString('utf8'));
        },
      },
    });
    const context = ctx(null, false);
    const expectedContentSha256 = requirementsContentSha(V1);
    const save = svc.saveDraft(context, {
      content: V2,
      draftPrototypeData: { 'index.html': { limit: 5000 } },
      expectedContentSha256,
    });
    await Promise.race([writing.promise, save]);
    const patch = svc.update(context, {
      content: V3,
      draftPrototypeData: { 'index.html': { limit: 3000 } },
      expectedContentSha256,
    });
    const results = Promise.allSettled([save, patch]);
    // Let an unguarded PATCH reach its own write before the paused writer resumes.
    await nextTurn();
    finishWrite.resolve();

    const [saved, rejected] = await results;
    expect(saved).toMatchObject({ status: 'fulfilled', value: { contentSha256: requirementsContentSha(V2) } });
    expect(rejected).toMatchObject({ status: 'rejected', reason: { code: 'REQ_DOC_CHANGED', status: 409 } });
    expect(files.get(REQUIREMENTS_DOC_PATH)).toBe(V2);
    expect(await svc.status(context)).toMatchObject({
      contentSha256: requirementsContentSha(V2),
      draftPrototypeData: { 'index.html': { limit: 5000 } },
    });
    expect(historyTitles).toEqual(['Update requirements draft']);
  });

  it('authored before any page: none → draft → confirm directly → edit → v2 supersedes v1', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    expect((await svc.status(c)).status).toBe('none');
    await writeDoc(V1);
    const draft = await svc.status(c);
    expect(draft).toMatchObject({ status: 'draft', current: null, openAnnotations: 2 });

    const first = await svc.confirm(c, { mode: 'direct', expectedContentSha256: draft.contentSha256! }, null);
    expect(first).toMatchObject({ version: 1, outcome: 'confirmed', publish: null });
    expect(first.status).toMatchObject({ status: 'confirmed', current: 1 });
    expect(historyTitles).toEqual(['Confirm requirements v1']);
    const record = decodeRequirementsVersionFile(await readFile(path.join(dir, requirementsVersionPath(1)), 'utf8'), 1)!;
    expect(record.record).toMatchObject({ version: 1, request: 'local', openAnnotations: 2, basedOn: null });
    expect(record.content).toBe(V1);

    await writeDoc(V2);
    const editing = await svc.status(c);
    expect(editing).toMatchObject({ status: 'draft', basedOn: 1 });
    const second = await svc.confirm(c, { mode: 'direct', expectedContentSha256: editing.contentSha256! }, null);
    expect(second.version).toBe(2);
    expect(second.status.versions.map((v) => [v.version, v.state])).toEqual([[2, 'current'], [1, 'superseded']]);
    // Confirming v2 never rewrote v1.
    expect(await readFile(path.join(dir, requirementsVersionPath(1)), 'utf8')).toContain('金额超过 1 万');
  });

  it('refuses a stale sha, an already-confirmed text, an empty document and a review without a team', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await expect(svc.confirm(c, { mode: 'direct', expectedContentSha256: 'a'.repeat(64) }, null)).rejects.toMatchObject({ code: 'REQ_DOC_NOT_FOUND' });
    await writeDoc(V1);
    await expect(svc.confirm(c, { mode: 'direct', expectedContentSha256: 'a'.repeat(64) }, null)).rejects.toMatchObject({ code: 'REQ_DOC_CHANGED', status: 409 });
    const sha = requirementsContentSha(V1);
    await expect(svc.confirm(c, { mode: 'review', expectedContentSha256: sha }, null)).rejects.toMatchObject({ code: 'REQ_CONFIRM_UNAVAILABLE' });
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: sha }, null);
    await expect(svc.confirm(c, { mode: 'direct', expectedContentSha256: sha }, null)).rejects.toMatchObject({ code: 'REQ_DOC_ALREADY_CONFIRMED' });
  });

  it('starts a new draft from a confirmed version without touching the version file', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await writeDoc(V1);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, null);
    await writeDoc(V2);
    const restored = await svc.restoreDraft(c, { fromVersion: 1, expectedContentSha256: requirementsContentSha(V2) });
    expect(restored.status).toBe('confirmed');
    expect(await readFile(path.join(dir, REQUIREMENTS_DOC_PATH), 'utf8')).toBe(V1);
    await expect(svc.restoreDraft(c, { fromVersion: 9 })).rejects.toBeInstanceOf(RequirementsDocError);
  });

  it('a version file edited outside Design Loom is tampered and never current', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await writeDoc(V1);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, null);
    const file = path.join(dir, requirementsVersionPath(1));
    await writeFile(file, (await readFile(file, 'utf8')).replace('1 万', '9 万'));
    const st = await svc.status(c);
    expect(st.current).toBeNull();
    expect(st.versions[0]!.state).toBe('tampered');
  });
});

describe('team project (GitLab)', () => {
  it('Reporter is refused a direct confirm and nothing is written', async () => {
    const svc = service({ team: true });
    const c = ctx(REPORTER, true);
    await writeDoc(V1);
    const { gitlab, calls } = fakeGitLab(20);
    await expect(svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, gitlab)).rejects.toMatchObject({ code: 'REQ_CONFIRM_FORBIDDEN', status: 403 });
    expect(calls).toEqual([]);
    await expect(readFile(path.join(dir, requirementsVersionPath(1)), 'utf8')).rejects.toThrow();
  });

  it('an unreadable member level is 503, never an allow', async () => {
    const svc = service({ team: true });
    await writeDoc(V1);
    await expect(svc.confirm(ctx(DEV, true), { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, fakeGitLab(null).gitlab)).rejects.toMatchObject({ code: 'REQ_CONFIRM_UNAVAILABLE', status: 503 });
  });

  it('Developer confirms directly: publish merges and the version is the team’s current one, confirmed by the merger', async () => {
    const svc = service({ team: true });
    const c = ctx(DEV, true);
    await writeDoc(V1);
    const { gitlab, calls } = fakeGitLab(30);
    const result = await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, gitlab);
    expect(calls).toEqual([{ requireReview: false, title: 'Requirements v1' }]);
    expect(result.outcome).toBe('confirmed');
    expect(result.status).toMatchObject({ status: 'confirmed', current: 1, pending: null, team: true });
    expect(result.status.versions[0]!.confirmed).toEqual({ by: { id: 'lead-1', name: 'Lead' }, at: '2026-11-16T09:00:00.000Z' });
  });

  it('confirm through a review: pending until the review merges; changes requested → re-confirm REPLACES the pending version', async () => {
    const svc = service({ team: true });
    const c = ctx(DEV, true);
    await writeDoc(V1);
    const { gitlab, calls } = fakeGitLab(30);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, gitlab);
    await writeDoc(V2);
    const review = await svc.confirm(c, { mode: 'review', expectedContentSha256: requirementsContentSha(V2) }, gitlab);
    expect(calls.at(-1)).toEqual({ requireReview: true, title: 'Requirements v2' });
    expect(review.outcome).toBe('in_review');
    expect(review.status).toMatchObject({ status: 'in-review', current: 1, pending: 2 });
    // The reviewer asks for changes; the author edits and submits again: still v2, never v3.
    await writeDoc(V3);
    const again = await svc.confirm(c, { mode: 'review', expectedContentSha256: requirementsContentSha(V3) }, gitlab);
    expect(again.version).toBe(2);
    expect(historyTitles.at(-1)).toBe('Resubmit requirements v2');
    expect(again.status.versions.map((v) => [v.version, v.state])).toEqual([[2, 'pending'], [1, 'current']]);
    // A Developer merges the review: the file reaches the team version and is confirmed with v3's text under v2.
    teamFiles.set(requirementsVersionPath(2), await readFile(path.join(dir, requirementsVersionPath(2)), 'utf8'));
    const after = await svc.status(c);
    expect(after).toMatchObject({ status: 'confirmed', current: 2, pending: null });
    expect(after.versions.map((v) => [v.version, v.state])).toEqual([[2, 'current'], [1, 'superseded']]);
  });

  it('a pending version can be withdrawn; a confirmed one cannot', async () => {
    const svc = service({ team: true });
    const c = ctx(DEV, true);
    await writeDoc(V1);
    const { gitlab } = fakeGitLab(30, 'requires_approval');
    await svc.confirm(c, { mode: 'review', expectedContentSha256: requirementsContentSha(V1) }, gitlab);
    const withdrawn = await svc.withdraw(c, { version: 1 }, gitlab);
    expect(withdrawn).toMatchObject({ status: 'draft', pending: null, current: null });
    await expect(readFile(path.join(dir, requirementsVersionPath(1)), 'utf8')).rejects.toThrow();
    expect(historyTitles.at(-1)).toBe('Withdraw requirements v1');
    // Confirm directly and merge, then try to withdraw the confirmed version.
    const merged = fakeGitLab(30);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, merged.gitlab);
    await expect(svc.withdraw(c, { version: 1 }, merged.gitlab)).rejects.toMatchObject({ code: 'REQ_NOT_PENDING', status: 409 });
  });

  it('a teammate behind the team version is told to update first; the draft is measured against what the line has', async () => {
    const svc = service({ team: true });
    const c = ctx(DEV, true);
    await writeDoc(V1);
    // A teammate confirmed v1 (V1 text) on the team version; this line never took it in.
    teamFiles.set(requirementsVersionPath(1), encodeTeamVersion(1, V2));
    const st = await svc.status(c);
    expect(st).toMatchObject({ teamAhead: 1, basedOn: null, current: 1, status: 'draft', changesSinceBase: [] });
    const { gitlab, calls } = fakeGitLab(30);
    await expect(svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, gitlab)).rejects.toMatchObject({ code: 'REQ_TEAM_AHEAD', status: 409 });
    await expect(svc.confirm(c, { mode: 'review', expectedContentSha256: requirementsContentSha(V1) }, gitlab)).rejects.toMatchObject({ code: 'REQ_TEAM_AHEAD' });
    expect(calls).toEqual([]);
  });

  it('other unpublished changes on the line must be opted into', async () => {
    const svc = service({ team: true });
    const c = ctx(DEV, true);
    await writeDoc(V1);
    const { gitlab, calls } = fakeGitLab(30, 'direct_merge', ['pages/list.html', 'pages/list.html.artifact.json', REQUIREMENTS_DOC_PATH]);
    const preview = await svc.preview(c, gitlab);
    expect(preview).toMatchObject({ version: 1, otherChanges: ['pages/list.html', 'pages/list.html.artifact.json'], permissions: { canConfirm: true } });
    await expect(svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, gitlab)).rejects.toMatchObject({ code: 'REQ_OTHER_CHANGES', extra: { otherChanges: ['pages/list.html', 'pages/list.html.artifact.json'] } });
    expect(calls).toEqual([]);
    const ok = await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1), includeOtherChanges: true }, gitlab);
    expect(ok.outcome).toBe('confirmed');
  });

  it('Reporter is refused every mutation (review confirm, new draft, withdraw) and sees why in the status', async () => {
    const svc = service({ team: true });
    const c = ctx(REPORTER, true);
    await writeDoc(V1);
    const { gitlab } = fakeGitLab(20);
    await expect(svc.confirm(c, { mode: 'review', expectedContentSha256: requirementsContentSha(V1) }, gitlab)).rejects.toMatchObject({ code: 'REQ_CONFIRM_FORBIDDEN', status: 403 });
    await expect(svc.restoreDraft(c, { fromVersion: 1 }, gitlab)).rejects.toMatchObject({ code: 'REQ_CONFIRM_FORBIDDEN' });
    await expect(svc.withdraw(c, { version: 1 }, gitlab)).rejects.toMatchObject({ code: 'REQ_CONFIRM_FORBIDDEN' });
    expect((await svc.status(c, { level: 20 })).permissions).toEqual({ canConfirm: false, reason: 'role' });
    expect((await svc.status(c, { level: null })).permissions).toEqual({ canConfirm: false, reason: 'unknown' });
    expect((await svc.status(ctx(DEV, true), { level: 30 })).permissions).toEqual({ canConfirm: true, reason: null });
  });

  it('a direct confirm on a workspace that requires approvals becomes a review (GitLab’s rule wins)', async () => {
    const svc = service({ team: true });
    await writeDoc(V1);
    const result = await svc.confirm(ctx(DEV, true), { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, fakeGitLab(30, 'requires_approval').gitlab);
    expect(result.outcome).toBe('in_review');
    expect(result.status.status).toBe('in-review');
  });

  it('a failed publish leaves the version pending on the line and reports why', async () => {
    const svc = service({ team: true });
    await writeDoc(V1);
    const gitlab: RequirementsGitLabDeps = {
      memberLevel: async () => 40,
      unpublishedChanges: async () => [],
    publish: async () => { throw Object.assign(new Error('some pages changed on both sides'), { code: 'PUBLISH_HAS_CLASHES', status: 409 }); },
    };
    const result = await svc.confirm(ctx(DEV, true), { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, gitlab);
    expect(result).toMatchObject({ outcome: 'pending', publishError: { code: 'PUBLISH_HAS_CLASHES' } });
    expect(result.status).toMatchObject({ status: 'in-review', pending: 1, current: null });
  });
});

describe('page linkage', () => {
  it('pages designed from v1 turn stale once v2 changes a section', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await writeDoc(V1);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, null);
    pageMeta.set('pages/list.html', { designedFrom: { ...pageDesignedFromRecord({ docVersion: 1, content: V1, at: '2026-11-16T10:00:00.000Z' }), version: 1 } });
    pageMeta.set('pages/other.html', {});
    expect((await svc.pages(c)).pages).toEqual([expect.objectContaining({ file: 'pages/list.html', state: 'current', latest: 1 })]);
    await writeDoc(V2);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V2) }, null);
    const pages = await svc.pages(c);
    expect(pages.current).toBe(2);
    expect(pages.pages[0]).toMatchObject({ state: 'stale', latest: 2, changedSections: [{ id: '业务规则', change: 'changed' }] });
  });

  it('"mark as aligned" moves a stale page onto the current version', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await writeDoc(V1);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, null);
    pageMeta.set('pages/list.html', { designedFrom: { ...pageDesignedFromRecord({ docVersion: 1, content: V1, at: '2026-11-16T10:00:00.000Z' }), version: 1 } });
    await writeDoc(V2);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V2) }, null);
    expect((await svc.pages(c)).pages[0]!.state).toBe('stale');
    const aligned = await svc.align(c, { file: 'pages/list.html' });
    expect(aligned).toMatchObject({ state: 'current', latest: 2 });
    expect((await svc.pages(c)).pages[0]!.state).toBe('current');
    expect(historyTitles.at(-1)).toBe('Mark pages/list.html aligned with requirements v2');
    await expect(svc.align(c, { file: 'pages/missing.html' })).rejects.toMatchObject({ code: 'REQ_PAGE_NOT_LINKED' });
  });

  it('a design run is designed from the text fixed when it was created', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await writeDoc(V1);
    const snapshot = await svc.designedFromSnapshot(c, { mode: 'design', version: 'draft' });
    expect(snapshot).toMatchObject({ record: { version: 2, requirements: { main: { docVersion: null, contentSha256: requirementsContentSha(V1) } } }, draftTexts: { main: V1 } });
    // Editing the draft afterwards changes neither the record nor the text the prompt is built from.
    await writeDoc(V2);
    const prompt = await svc.promptContext(c, { mode: 'design', version: 'draft' }, { draftTexts: snapshot!.draftTexts });
    expect(prompt?.prompt.content).toContain('1 万');
    expect(prompt?.prompt.content).not.toContain('5 千');
    expect(snapshot!.record.requirements.main!.contentSha256).toBe(requirementsContentSha(V1));
    expect(await svc.designedFromSnapshot(c, { mode: 'author' })).toBeNull();
    expect(await svc.designedFromSnapshot(c, { mode: 'design', version: 4 })).toBeNull();
  });

  it('a design run receives the confirmed text, a draft run the working draft, and a missing version nothing', async () => {
    const svc = service({ team: false });
    const c = ctx(null, false);
    await writeDoc(V1);
    await svc.confirm(c, { mode: 'direct', expectedContentSha256: requirementsContentSha(V1) }, null);
    await writeDoc(V2);
    const confirmed = await svc.promptContext(c, { mode: 'design', version: 1 });
    expect(confirmed?.prompt).toMatchObject({ mode: 'design', version: 1, sourcePath: 'docs/requirements/v1.md' });
    expect(confirmed?.sources).toEqual([{ reqId: 'main', docVersion: 1, content: V1 }]);
    const draft = await svc.promptContext(c, { mode: 'design', version: 'draft' });
    expect(draft?.sources).toEqual([{ reqId: 'main', docVersion: null, content: V2 }]);
    expect(await svc.promptContext(c, { mode: 'design', version: 7 })).toBeNull();
    const author = await svc.promptContext(c, { mode: 'author' });
    expect(author).toMatchObject({ prompt: { mode: 'author', version: null, reqId: 'main', sourcePath: 'docs/requirements.md' }, sources: [] });
  });
});

describe('immutability guards', () => {
  it('confirmed version paths are owned by the daemon (file API + run-end revert share this predicate)', () => {
    expect(isRequirementsVersionPath('docs/requirements/v1.md')).toBe(true);
    expect(isRequirementsVersionPath(REQUIREMENTS_DOC_PATH)).toBe(false);
    // The working draft stays an ordinary, editable file.
    expect(isProjectSpecOwnedPath(REQUIREMENTS_DOC_PATH, true)).toBe(false);
  });
});
