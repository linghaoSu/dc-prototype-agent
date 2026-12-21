import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { figBoardRefs } from '../../src/services/fig-prototype/summary.js';
import { computeRequirementFeishuDrift } from '../../src/services/feishu-gate.js';
import { registerFigUploadParser } from '../../src/routes/fig-upload.js';
import { installRouteLibraryFixture } from '../fig-prototype/public-fixture.js';
import * as sketchAssembly from '../../src/services/fig-prototype/sketch-assembly.js';
import frames from '../../src/services/fig-prototype/dce6-frames.json' with { type: 'json' };
import type {
  DraftCheckpointDto,
  FeatureGroupRecord,
  ProjectFile,
  ShareLinkDto,
  ShareLinkResolveResponse,
  WorkbenchPinDto,
} from '@open-design/contracts';

import { closeDatabase, getProject, insertProject, openDatabase } from '../../src/db.js';
import { sendApiError } from '../../src/http/api-errors.js';
import { registerProjectWorkbenchRoutes } from '../../src/routes/project/workbench.js';
import { registerShareRoutes } from '../../src/routes/share.js';
import { createRequirementsDocService } from '../../src/services/requirements-doc/index.js';
import { includeFigSummaries } from '../../src/services/fig-prototype/summary.js';
import { captureWorkbenchShareSnapshot } from '../../src/services/workbench-public-share.js';
import { createShareLink, MAX_CHECKPOINTS_PER_REQ } from '../../src/storage/workbench-store.js';

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDatabase();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); })));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setupHarness(opts: {
  figFeishu?: Parameters<typeof registerProjectWorkbenchRoutes>[1]["figFeishu"];
  multiUser?: boolean;
  allowProjectRead?: (req: express.Request, projectId: string) => boolean;
  sharePages?: string[];
  enableShareSnapshots?: boolean;
} = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'od-workbench-routes-'));
  tempDirs.push(dataDir);
  const projectsRoot = path.join(dataDir, 'projects');
  await mkdir(projectsRoot, { recursive: true });

  const db = openDatabase(dataDir, { dataDir });
  const projectId = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  insertProject(db, { id: projectId, name: 'Workbench Test Project', createdAt: Date.now(), updatedAt: Date.now() });
  const projectDir = path.join(projectsRoot, projectId);
  await mkdir(path.join(projectDir, 'pages'), { recursive: true });
  await writeFile(path.join(projectDir, 'pages', 'orders.html'), '<html><body>Orders</body></html>');

  const events: Array<{ projectId: string; payload: Record<string, unknown> }> = [];

  const requirementsDoc = createRequirementsDocService({
    projectsRoot,
    multiUser: opts.multiUser ?? false,
    readProjectFile: async (_root, id, rel) => ({ buffer: await readFile(path.join(projectsRoot, id, ...rel.split('/'))) }),
    writeProjectFile: async (_root, id, rel, body) => {
      const full = path.join(projectsRoot, id, ...rel.split('/'));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, body);
    },
    deleteProjectFile: async (_root, id, rel) => {
      await rm(path.join(projectsRoot, id, ...rel.split('/')), { force: true });
    },
    resolveProjectDir: (_root, id) => path.join(projectsRoot, id),
    listFiles: async (ctx) => [
      { name: 'pages/orders.html', kind: 'html', artifactManifest: { metadata: null } },
      { name: `docs/requirements/${ctx.reqId ?? 'main'}/requirements.md`, kind: 'document', artifactManifest: null },
    ],
    patchPageMetadata: async () => null,
    projectHistory: null,
    recordHistory: async () => {},
    openAnnotations: () => 0,
    emitProjectEvent: (pid, payload) => {
      events.push({ projectId: pid, payload });
    },
  });

  const app = express();
  registerFigUploadParser(app);
  app.use(express.json({ limit: '4mb' }));

  // Supply the principal and workspace pair that the native selector would verify.
  app.use((req, _res, next) => {
    const testUser = req.get('x-test-user');
    if (testUser) {
      (req as unknown as { principal?: unknown }).principal = {
        kind: 'user',
        hubUserId: testUser,
        user: { id: testUser, displayName: `User ${testUser}`, username: testUser },
      };
      req.headers['x-od-workspace-id'] = 'team-test';
      req.headers['x-od-workspace-member-id'] = `member-${testUser}`;
    }
    next();
  });

  const authorizeProjectRequest = async (req: express.Request, res: express.Response, id: string, authOpts: { mode: string; capability?: string }) => {
    if (authOpts.mode === 'read' && opts.allowProjectRead && !opts.allowProjectRead(req, id)) {
      sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'forbidden');
      return false;
    }
    if (authOpts.capability === 'rename' && req.get('x-test-user') !== 'project-owner') {
      sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'project management permission required');
      return false;
    }
    return true;
  };

  const commonDeps = {
    db,
    http: {
      sendApiError,
      createSseResponse: () => { throw new Error('Unexpected streaming response'); },
      isLocalSameOrigin: () => true,
      requireLocalDaemonRequest: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
      resolvedPortRef: { current: 0 },
      sendLiveArtifactRouteError: () => { throw new Error('Unexpected artifact error'); },
      sendMulterError: () => { throw new Error('Unexpected upload error'); },
    },
    projectStore: {
      getProject: (database: typeof db, id: string) => getProject(database, id),
    },
    authorizeProjectRequest: authorizeProjectRequest as never,
    authorizeProjectToolRequest: async () => ({ workspace: null }),
    runActorForRequest: (req: express.Request) => {
      const p = (req as unknown as { principal?: { hubUserId?: string; user?: { displayName?: string; username?: string } } }).principal;
      return p ? ({ hubUserId: p.hubUserId, displayName: p.user?.displayName, username: p.user?.username } as never) : null;
    },
    requirementsDoc,
  };

  const walkProjectRevision = async () => {
    const files: ProjectFile[] = [];
    const walk = async (dir: string, relBase = '') => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile()) {
          const info = await stat(abs);
          const isHtml = /\.html?$/iu.test(rel);
          files.push({
            name: rel,
            kind: isHtml ? 'html' : 'document',
            mime: isHtml ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
            mtime: info.mtimeMs,
            size: info.size,
          });
        }
      }
    };
    await walk(projectDir);
    return {
      files,
      blob: async (name: string) => {
        const buffer = await readFile(path.join(projectDir, ...name.split('/')));
        return { buffer, size: buffer.length };
      },
    };
  };

  const noopHistory = {
    list: async () => ({ available: false as const, reason: 'not-enabled' as const, versions: [], nextCursor: null, current: null }),
    files: async () => {
      throw new Error('Unexpected history.files call');
    },
    blob: async () => ({ buffer: Buffer.alloc(0), size: 0 }),
    openSavedOwnRevision: async () => null,
  };

  registerProjectWorkbenchRoutes(app, {
    ...(opts.figFeishu ? { figFeishu: opts.figFeishu } : {}),
    ...commonDeps,
    multiUser: opts.multiUser ?? false,
    emitProjectEvent: (pid, payload) => {
      events.push({ projectId: pid, payload });
    },
    callerDisplayName: (req) => {
      const p = (req as unknown as { principal?: { user?: { displayName?: string } } }).principal;
      return p?.user?.displayName ?? 'PM Alice';
    },
    callerUserId: (req) => {
      const p = (req as unknown as { principal?: { hubUserId?: string } }).principal;
      return p?.hubUserId ?? (opts.multiUser ? null : 'member-1');
    },
    ...(opts.enableShareSnapshots ? {
      captureShareSnapshot: async (context, project, access, page, lockedVersion, documentOnly) => {
        const status = context.reqId ? await requirementsDoc.status(context) : null;
        return captureWorkbenchShareSnapshot({
          history: noopHistory,
          ...(documentOnly ? { documentOnly } : {}),
          context,
          project,
          status,
          access,
          ...(page ? { page } : {}),
          ...(lockedVersion !== undefined ? { lockedVersion } : {}),
          openWorkingRevision: walkProjectRevision,
        });
      },
    } : {}),
  });

  registerShareRoutes(app, {
    ...commonDeps,
    multiUser: opts.multiUser ?? false,
    listProjectPages: async () => opts.sharePages ?? ['pages/orders.html'],
    mintPreviewUrl: async (_req, project, page) => `/api/projects/${project.id}/preview/scope1/${page}`,
    ...(opts.enableShareSnapshots ? {
      resolveLivePublicSnapshot: async (project, reqId, page, documentOnly) => {
        const context = { projectId: project.id, metadata: project.metadata ?? null, actor: null, workspace: null, reqId };
        const status = await requirementsDoc.status(context);
        return captureWorkbenchShareSnapshot({
          history: noopHistory,
          ...(documentOnly ? { documentOnly } : {}),
          context,
          project,
          status,
          access: 'public',
          ...(page ? { page } : {}),
          openWorkingRevision: walkProjectRevision,
        });
      },
    } : {}),
  });

  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const reqJson = async <T = any>(method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return {
      status: res.status,
      headers: res.headers,
      body: (await res.json().catch(() => null)) as T,
    };
  };

  return { dataDir, db, projectId, projectDir, baseUrl, events, requirementsDoc, reqJson };
}

describe('workbench routes & persistence', () => {
  it('supports feature groups CRUD, bulk reorder, SSE events, and SQLite persistence', async () => {
    const { dataDir, projectId, events, reqJson } = await setupHarness();

    const empty = await reqJson<{ groups: FeatureGroupRecord[] }>('GET', `/api/projects/${projectId}/feature-groups`);
    expect(empty.status).toBe(200);
    expect(empty.body.groups).toEqual([]);

    const created1 = await reqJson<{ group: FeatureGroupRecord }>('POST', `/api/projects/${projectId}/feature-groups`, {
      id: 'grp-orders',
      name: { zh: '订单中心', en: 'Order Center' },
      order: 1,
    });
    expect(created1.status).toBe(201);
    expect(created1.body.group).toMatchObject({
      id: 'grp-orders',
      projectId,
      name: { zh: '订单中心', en: 'Order Center' },
      order: 1,
    });

    const created2 = await reqJson<{ group: FeatureGroupRecord }>('POST', `/api/projects/${projectId}/feature-groups`, {
      name: { zh: '支付模块', en: 'Payments' },
    });
    expect(created2.status).toBe(201);
    expect(created2.body.group.order).toBe(2);

    const patched = await reqJson<{ group: FeatureGroupRecord }>('PATCH', `/api/projects/${projectId}/feature-groups/grp-orders`, {
      name: { zh: '订单管理', en: 'Order Management' },
      order: 0,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.group.name.en).toBe('Order Management');

    const bulk = await reqJson<{ groups: FeatureGroupRecord[] }>('PUT', `/api/projects/${projectId}/feature-groups`, {
      groups: [
        { id: created2.body.group.id, name: { zh: '支付中心', en: 'Payment Hub' }, order: 0 },
        { id: 'grp-orders', name: { zh: '订单管理', en: 'Order Management' }, order: 1 },
      ],
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.groups.map((g) => g.id)).toEqual([created2.body.group.id, 'grp-orders']);

    const del = await reqJson('DELETE', `/api/projects/${projectId}/feature-groups/grp-orders`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });

    const missing = await reqJson('PATCH', `/api/projects/${projectId}/feature-groups/nope`, { order: 9 });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('FEATURE_GROUP_NOT_FOUND');

    expect(events.filter((e) => e.payload.type === 'feature-groups-changed')).toHaveLength(5);

    // Verify persistence across database reopen
    closeDatabase();
    const reopenedDb = openDatabase(dataDir, { dataDir });
    const rows = reopenedDb.prepare('SELECT id, name_en FROM feature_groups WHERE project_id = ?').all(projectId) as Array<{ id: string; name_en: string }>;
    expect(rows).toEqual([{ id: created2.body.group.id, name_en: 'Payment Hub' }]);
  });

  it('manages checkpoints with 30-item cap and atomic rollback', async () => {
    const { projectId, events, requirementsDoc, reqJson } = await setupHarness();

    await requirementsDoc.create(
      { projectId, metadata: null, actor: null, workspace: null },
      {
        id: 'orders',
        title: 'Orders',
        content: '# Orders\n\n## Initial\nOriginal text.\n',
      },
    );

    const cp1Res = await reqJson<{ checkpoint: DraftCheckpointDto }>('POST', `/api/projects/${projectId}/requirements/orders/checkpoints`, {
      label: 'CP 1',
      summary: 'Before AI edit',
      trigger: 'manual_edit',
      sectionsSnapshot: [
        { id: 's1', key: 'init', title: { zh: '初始', en: 'Initial' }, body: { zh: '初始内容', en: 'Initial content' } },
      ],
      prototypeDataSnapshot: { 'screen-orders': { pageSize: 10 } },
      draftMarkdown: '# Orders\n\n## 初始\n初始内容\n',
      feishuSynced: true,
    });
    expect(cp1Res.status).toBe(201);
    const cp1 = cp1Res.body.checkpoint;
    expect(cp1.trigger).toBe('manual_edit');
    expect(cp1.feishuSynced).toBe(true);

    // Update draft to newer content before rollback
    await requirementsDoc.saveDraft(
      { projectId, metadata: null, actor: null, workspace: null, reqId: 'orders' },
      {
        content: '# Orders\n\n## 变更\n已被修改。\n',
        sections: [{ id: 's2', key: 'changed', title: { zh: '变更', en: 'Changed' }, body: { zh: '已被修改', en: 'Changed' } }],
        draftPrototypeData: { 'screen-orders': { pageSize: 50 } },
      },
    );

    const rollbackRes = await reqJson<{
      checkpoint: DraftCheckpointDto;
      rollbackCheckpoint: DraftCheckpointDto;
      status: { contentSha256: string; draftSections: unknown[]; draftPrototypeData: Record<string, unknown> };
    }>('POST', `/api/projects/${projectId}/requirements/orders/checkpoints/${cp1.id}/rollback`);
    expect(rollbackRes.status).toBe(200);
    expect(rollbackRes.body.rollbackCheckpoint.trigger).toBe('rollback');
    expect(rollbackRes.body.rollbackCheckpoint.rolledBack).toBe(true);
    expect(rollbackRes.body.status.draftSections).toEqual(cp1.sectionsSnapshot);
    expect(rollbackRes.body.status.draftPrototypeData).toEqual({ 'screen-orders': { pageSize: 10 } });

    // Retention cap at MAX_CHECKPOINTS_PER_REQ (30)
    for (let i = 0; i < MAX_CHECKPOINTS_PER_REQ + 5; i += 1) {
      const res = await reqJson('POST', `/api/projects/${projectId}/requirements/orders/checkpoints`, {
        label: `CP-${i}`,
        sectionsSnapshot: [],
      });
      expect(res.status).toBe(201);
    }
    const listRes = await reqJson<{ checkpoints: DraftCheckpointDto[] }>('GET', `/api/projects/${projectId}/requirements/orders/checkpoints`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.checkpoints).toHaveLength(MAX_CHECKPOINTS_PER_REQ);
    expect(listRes.body.checkpoints[0]!.label).toBe(`CP-${MAX_CHECKPOINTS_PER_REQ + 4}`);

    const checkpointEvents = events.filter((e) => e.payload.type === 'checkpoint-changed');
    expect(checkpointEvents.some((e) => e.payload.action === 'created')).toBe(true);
    expect(checkpointEvents.some((e) => e.payload.action === 'rolled_back')).toBe(true);
  });

  it('persists pins with atomic pin_number, reply threads, resolve toggle, and SSE events', async () => {
    const { projectId, events, requirementsDoc, reqJson } = await setupHarness();
    await requirementsDoc.create(
      { projectId, metadata: null, actor: null, workspace: null },
      { id: 'orders', title: 'Orders', content: '# Orders\n' },
    );

    const p1 = await reqJson<{ pin: WorkbenchPinDto }>('POST', `/api/projects/${projectId}/pins`, {
      reqId: 'orders',
      screenId: 'screen-list',
      layerId: 'btn-create',
      layerLabel: { zh: '新建按钮', en: 'Create Button' },
      uiState: { tab: 'list', openRowIndex: null, variantOpen: false },
      xPct: 42.5,
      yPct: 18.2,
      body: 'Make button primary',
    });
    expect(p1.status).toBe(201);
    expect(p1.body.pin.pinNumber).toBe(1);
    expect(p1.body.pin.author).toBe('PM Alice');
    expect(p1.body.pin.resolved).toBe(false);

    const p2 = await reqJson<{ pin: WorkbenchPinDto }>('POST', `/api/projects/${projectId}/pins`, {
      reqId: 'orders',
      screenId: 'screen-list',
      layerLabel: 'Filter Bar',
      xPct: 12,
      yPct: 8,
      body: 'Add date picker',
    });
    expect(p2.status).toBe(201);
    expect(p2.body.pin.pinNumber).toBe(2);

    const pOtherScreen = await reqJson<{ pin: WorkbenchPinDto }>('POST', `/api/projects/${projectId}/pins`, {
      reqId: 'orders',
      screenId: 'screen-detail',
      layerLabel: 'Header',
      xPct: 50,
      yPct: 10,
      body: 'Show badge',
    });
    expect(pOtherScreen.status).toBe(201);
    expect(pOtherScreen.body.pin.pinNumber).toBe(1);

    const replyRes = await reqJson<{ reply: { body: string; author: string }; pin: WorkbenchPinDto }>(
      'POST',
      `/api/projects/${projectId}/pins/${p1.body.pin.id}/replies`,
      { body: 'Updated to primary blue' },
    );
    expect(replyRes.status).toBe(201);
    expect(replyRes.body.reply.body).toBe('Updated to primary blue');
    expect(replyRes.body.pin.replies).toHaveLength(1);

    const resolveRes = await reqJson<{ pin: WorkbenchPinDto }>(
      'PATCH',
      `/api/projects/${projectId}/pins/${p1.body.pin.id}`,
      { resolved: true },
    );
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.pin.resolved).toBe(true);
    expect(resolveRes.body.pin.replies).toHaveLength(1);

    const filtered = await reqJson<{ pins: WorkbenchPinDto[] }>(
      'GET',
      `/api/projects/${projectId}/pins?reqId=orders&screenId=screen-list`,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.pins).toHaveLength(2);
    expect(filtered.body.pins[0]!.replies).toHaveLength(1);

    const del = await reqJson('DELETE', `/api/projects/${projectId}/pins/${p2.body.pin.id}`);
    expect(del.status).toBe(200);

    const pinEvents = events.filter((e) => e.payload.type === 'pin-changed');
    expect(pinEvents.map((e) => e.payload.action)).toEqual(['created', 'created', 'created', 'replied', 'updated', 'deleted']);
  });

  it('allows project members to reply and resolve while authors and project managers can change pin content', async () => {
    const { projectId, requirementsDoc, reqJson } = await setupHarness({ multiUser: true });
    await requirementsDoc.create(
      { projectId, metadata: null, actor: null, workspace: null },
      { id: 'orders', title: 'Orders', content: '# Orders\n' },
    );
    const pins = `/api/projects/${projectId}/pins`;
    const author = { 'x-test-user': 'author' };
    const commenter = { 'x-test-user': 'commenter' };
    const manager = { 'x-test-user': 'project-owner' };
    const created = await reqJson<{ pin: WorkbenchPinDto }>('POST', pins, {
      reqId: 'orders', screenId: 'pages/orders.html', layerLabel: 'Header', xPct: 20, yPct: 30,
      body: 'Clarify the status', author: 'Display label supplied by the client',
    }, author);
    expect(created.status).toBe(201);
    expect(created.body.pin).toMatchObject({ author: 'User author', authorMemberId: 'author' });
    const target = `${pins}/${created.body.pin.id}`;
    const reply = await reqJson('POST', `${target}/replies`, { body: 'Updated the status' }, commenter);
    expect(reply.status).toBe(201);
    expect(reply.body.reply).toMatchObject({ author: 'User commenter', authorMemberId: 'commenter' });
    const resolved = await reqJson('PATCH', target, { resolved: true }, commenter);
    expect(resolved.body.pin).toMatchObject({ resolved: true, body: 'Clarify the status' });
    expect((await reqJson('PATCH', target, { body: 'Edited' }, commenter)).status).toBe(403);
    expect((await reqJson('DELETE', target, undefined, commenter)).status).toBe(403);
    const edited = await reqJson('PATCH', target, { body: 'Explain the status' }, author);
    expect(edited.body.pin).toMatchObject({ resolved: true, body: 'Explain the status' });
    expect((await reqJson('DELETE', target, undefined, manager)).status).toBe(200);
  });

  it('scopes imported group and pin IDs to their project', async () => {
    const { db, projectId, requirementsDoc, reqJson } = await setupHarness();
    const otherProjectId = `${projectId}-second`;
    const timestamp = Date.now();
    insertProject(db, { id: otherProjectId, name: 'Second project', createdAt: timestamp, updatedAt: timestamp });

    const group = { id: 'orders-group', name: { zh: '订单', en: 'Orders' }, order: 0 };
    const pin = {
      id: 'saved-pin',
      reqId: 'orders',
      screenId: 'order-list',
      layerLabel: 'Order list',
      xPct: 20,
      yPct: 40,
      body: 'Keep the filter',
    };
    for (const id of [projectId, otherProjectId]) {
      await requirementsDoc.create(
        { projectId: id, metadata: null, actor: null, workspace: null },
        { id: 'orders', title: 'Orders', content: '# Orders\n' },
      );
      expect((await reqJson('POST', `/api/projects/${id}/feature-groups`, group)).status).toBe(201);
      const created = await reqJson<{ pin: WorkbenchPinDto }>('POST', `/api/projects/${id}/pins`, pin);
      expect(created.status).toBe(201);
      expect(created.body.pin.projectId).toBe(id);
      expect((await reqJson('POST', `/api/projects/${id}/pins/${pin.id}/replies`, { body: id })).status).toBe(201);
    }
    expect((await reqJson('PUT', `/api/projects/${projectId}/feature-groups`, {
      groups: [group, { ...group, id: ` ${group.id} ` }],
    })).status).toBe(409);
    expect((await reqJson('DELETE', `/api/projects/${projectId}/pins/${pin.id}`)).status).toBe(200);
    const remaining = await reqJson<{ pins: WorkbenchPinDto[] }>('GET', `/api/projects/${otherProjectId}/pins`);
    expect(remaining.body.pins.map((item) => item.id)).toEqual([pin.id]);
    expect(remaining.body.pins[0]?.replies.map((reply) => reply.body)).toEqual([otherProjectId]);
  });

  it('creates and deletes private project memories without touching another user’s entries', async () => {
    const { projectId, reqJson } = await setupHarness({ multiUser: true });
    const path = `/api/projects/${projectId}/workbench-memories`;
    const owner = { 'x-test-user': 'owner' };
    const other = { 'x-test-user': 'other' };
    const input = {
      title: { zh: '表格规范', en: 'Table rules' },
      description: { zh: '保留筛选条件。', en: 'Keep the filters.' },
    };

    const response = await reqJson<{ memory: { id: string } }>('POST', path, input, owner);
    expect(response.status).toBe(201);
    expect((await reqJson('GET', path, undefined, owner)).body.memories).toEqual([response.body.memory]);
    expect((await reqJson('GET', path, undefined, other)).body.memories).toEqual([]);
    expect((await reqJson('DELETE', `${path}/${response.body.memory.id}`, undefined, other)).status).toBe(404);
    expect((await reqJson('DELETE', `${path}/${response.body.memory.id}`, undefined, owner)).status).toBe(200);
    expect((await reqJson('GET', path, undefined, owner)).body.memories).toEqual([]);
  });

  it('keeps draft checkpoints private to their creator on multi-user projects', async () => {
    const { projectId, events, reqJson } = await setupHarness({ multiUser: true });
    const path = `/api/projects/${projectId}/requirements/main/checkpoints`;
    const owner = { 'x-test-user': 'author-a' };
    const other = { 'x-test-user': 'author-b' };
    const input = { label: 'Private checkpoint', draftMarkdown: '# Private work', sectionsSnapshot: [] };

    expect((await reqJson('POST', path, input)).status).toBe(401);
    const created = await reqJson<{ checkpoint: DraftCheckpointDto }>('POST', path, input, owner);
    expect(created.status).toBe(201);
    expect((await reqJson<{ checkpoints: DraftCheckpointDto[] }>('GET', path, undefined, owner)).body.checkpoints)
      .toEqual([created.body.checkpoint]);
    expect((await reqJson<{ checkpoints: DraftCheckpointDto[] }>('GET', path, undefined, other)).body.checkpoints)
      .toEqual([]);
    const rollbackPath = `${path}/${created.body.checkpoint.id}/rollback`;
    expect((await reqJson('POST', rollbackPath, {}, other)).status).toBe(404);
    expect((await reqJson('POST', rollbackPath, { expectedContentSha256: 'a'.repeat(64) }, owner)).status).toBe(409);
    expect(events.filter((event) => event.payload.type === 'checkpoint-changed')).toEqual([]);
  });

  it('creates/deletes share links and enforces public vs team access and expiry on GET /api/share/:token', async () => {
    const { db, projectId, events, requirementsDoc, reqJson } = await setupHarness({
      multiUser: true,
      allowProjectRead: (req) => req.get('x-test-user') === 'member-ok',
      sharePages: ['pages/orders.html', 'pages/reports.html'],
    });

    await requirementsDoc.create(
      { projectId, metadata: null, actor: null, workspace: null },
      { id: 'orders', title: 'Orders PRD', content: '# Orders PRD\n\n## Scope\nRead-only share.\n' },
    );

    const publicRes = await reqJson<{ shareLink: ShareLinkDto }>('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders',
      screenId: 'pages/orders.html',
      access: 'public',
      ttlHours: 24,
    });
    expect(publicRes.status).toBe(201);
    expect(publicRes.body.shareLink.access).toBe('public');
    expect(publicRes.body.shareLink.token.length).toBeGreaterThanOrEqual(24);

    const teamRes = await reqJson<{ shareLink: ShareLinkDto }>('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders',
      screenId: 'pages/orders.html',
      access: 'team',
    });
    expect(teamRes.status).toBe(201);
    for (const screenId of ['pages/orders.html', 'pages/reports.html']) {
      const response = await reqJson('POST', `/api/projects/${projectId}/pins`, {
        reqId: 'orders', screenId, layerLabel: 'Content', xPct: 20, yPct: 20, body: screenId,
      }, { 'x-test-user': 'member-ok' });
      expect(response.status).toBe(201);
    }

    const expiredLink = createShareLink(db, projectId, {
      reqId: 'orders',
      access: 'public',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    // Bad format -> 400
    expect((await reqJson('GET', '/api/share/bad!')).status).toBe(400);
    // Missing -> 404
    const notFound = await reqJson('GET', '/api/share/nonexistent_token_123456');
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('SHARE_LINK_NOT_FOUND');
    // Expired -> 410
    const expired = await reqJson('GET', `/api/share/${expiredLink.token}`);
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe('SHARE_LINK_EXPIRED');

    // Public metadata is resolvable without accessing the creator's working tree.
    const pubResolved = await reqJson<ShareLinkResolveResponse>('GET', `/api/share/${publicRes.body.shareLink.token}`);
    expect(pubResolved.status).toBe(200);
    expect(pubResolved.headers.get('cache-control')).toBe('no-store');
    expect(pubResolved.body.project).toEqual({ id: projectId, name: 'Workbench Test Project' });
    expect(pubResolved.body.requirement).toBeNull();
    expect(pubResolved.body.status).toBeNull();
    expect(pubResolved.body.previewUrl).toBeNull();
    expect(pubResolved.body.pages).toEqual([]);
    expect(pubResolved.body.pins).toBeUndefined();

    // Team share link requires principal + project read authorization
    const teamAnon = await reqJson('GET', `/api/share/${teamRes.body.shareLink.token}`);
    expect(teamAnon.status).toBe(401);
    expect(teamAnon.body.error.code).toBe('PRINCIPAL_REQUIRED');

    const teamDenied = await reqJson('GET', `/api/share/${teamRes.body.shareLink.token}`, undefined, { 'x-test-user': 'outsider' });
    expect(teamDenied.status).toBe(403);

    const teamAllowed = await reqJson<ShareLinkResolveResponse>(
      'GET',
      `/api/share/${teamRes.body.shareLink.token}`,
      undefined,
      { 'x-test-user': 'member-ok' },
    );
    expect(teamAllowed.status).toBe(200);
    expect(teamAllowed.body.shareLink.id).toBe(teamRes.body.shareLink.id);
    expect(teamAllowed.body.status?.reqId).toBe('orders');
    expect(teamAllowed.body.previewUrl).toBe(`/api/projects/${projectId}/preview/scope1/pages/orders.html`);
    expect(teamAllowed.body.pages).toEqual(['pages/orders.html']);
    expect(teamAllowed.body.selectedPage).toBe('pages/orders.html');
    expect(teamAllowed.body.pins?.map(({ body }) => body)).toEqual(['pages/orders.html']);
    const outsideTarget = await reqJson('GET', `/api/share/${teamRes.body.shareLink.token}?screen=pages%2Freports.html`,
      undefined, { 'x-test-user': 'member-ok' });
    expect(outsideTarget.status).toBe(404);

    const listLinks = await reqJson<{ shareLinks: ShareLinkDto[] }>(
      'GET',
      `/api/projects/${projectId}/share-links`,
      undefined,
      { 'x-test-user': 'member-ok' },
    );
    expect(listLinks.status).toBe(200);
    expect(listLinks.body.shareLinks).toHaveLength(3);

    const delLink = await reqJson('DELETE', `/api/projects/${projectId}/share-links/${publicRes.body.shareLink.id}`);
    expect(delLink.status).toBe(200);

    const afterDel = await reqJson('GET', `/api/share/${publicRes.body.shareLink.token}`);
    expect(afterDel.status).toBe(404);

    expect(events.filter((e) => e.payload.type === 'share-link-changed').map((e) => e.payload.action)).toEqual([
      'created',
      'created',
      'deleted',
    ]);
  });

  it('keeps anonymous preview files scoped to an unexpired, unrevoked public snapshot', async () => {
    const { baseUrl, db, projectId, reqJson } = await setupHarness({ multiUser: true });
    const link = createShareLink(db, projectId, {
      reqId: 'orders', screenId: 'pages/orders.html', access: 'public', createdBy: 'workspace-member',
      snapshot: {
        version: 1,
        title: 'Confirmed requirement',
        markdown: '# Confirmed requirement\n\n## Summary\nPublished text.',
        pages: ['pages/orders.html'],
        files: [
          { name: 'pages/orders.html', mime: 'text/html', bytes: Buffer.from('<link rel="stylesheet" href="/layout.css"><h1>Shared HTML</h1>') },
          { name: 'layout.css', mime: 'text/css', bytes: Buffer.from('h1 { font-style: italic; }') },
        ],
      },
    });
    const publicPath = `/api/share/${link.token}`;
    const resolved = await reqJson<ShareLinkResolveResponse>('GET', publicPath);
    expect(resolved.body.status).toBeNull();
    expect(resolved.body.shareLink.createdBy).toBeUndefined();
    expect(resolved.body.publicRequirement).toMatchObject({ title: 'Confirmed requirement', version: 1 });
    expect(resolved.body.previewUrl).toBe(`${publicPath}/files/pages/orders.html`);
    const file = await fetch(`${baseUrl}${resolved.body.previewUrl}`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(file.headers.get('content-security-policy')).toContain('font-src data:');
    expect(file.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await file.text()).toContain(`href="${publicPath}/files/layout.css"`);
    expect((await reqJson('GET', `${publicPath}/files/pages/private.html`)).status).toBe(404);
    expect((await reqJson('GET', `${publicPath}?screen=unshared.html`)).status).toBe(404);

    const expired = createShareLink(db, projectId, {
      reqId: 'orders', access: 'public', expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect((await reqJson('GET', `/api/share/${expired.token}/files/pages/orders.html`)).status).toBe(410);
    expect((await reqJson('DELETE', `/api/projects/${projectId}/share-links/${link.id}`)).status).toBe(200);
    expect((await reqJson('GET', `${publicPath}/files/layout.css`)).status).toBe(404);
  });

  it('supports always-latest vs locked-version (specific version and snapshot) share modes', async () => {
    const { baseUrl, projectId, projectDir, requirementsDoc, reqJson } = await setupHarness({
      enableShareSnapshots: true,
      sharePages: ['pages/orders.html'],
    });
    const ctx = { projectId, metadata: null, actor: null, workspace: null };

    // 1. Create v1 requirement & prototype v1, then confirm v1.
    await requirementsDoc.create(ctx, {
      id: 'orders',
      title: 'Orders PRD',
      content: '# Orders PRD\n\n## Scope\nv1 confirmed baseline.\n',
    });
    await writeFile(path.join(projectDir, 'pages', 'orders.html'), '<html><body>Prototype V1</body></html>');
    const st1 = await requirementsDoc.status({ ...ctx, reqId: 'orders' });
    await requirementsDoc.confirm({ ...ctx, reqId: 'orders' }, { mode: 'direct', expectedContentSha256: st1.contentSha256! }, null);

    // 2. Create v2 draft + edit prototype to v2.
    const savedV2 = await requirementsDoc.saveDraft({ ...ctx, reqId: 'orders' }, {
      content: '# Orders PRD\n\n## Scope\nv2 updated draft content.\n',
    });
    await writeFile(path.join(projectDir, 'pages', 'orders.html'), '<html><body>Prototype V2</body></html>');

    // Validation guards for versionMode / lockedVersion.
    expect((await reqJson('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders', access: 'team', versionMode: 'invalid',
    })).status).toBe(400);
    expect((await reqJson('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders', access: 'team', versionMode: 'latest', lockedVersion: 1,
    })).status).toBe(400);

    // A) Team "always latest" link (no frozen snapshot).
    const teamLatestRes = await reqJson<{ shareLink: ShareLinkDto }>('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders',
      screenId: 'pages/orders.html',
      access: 'team',
      versionMode: 'latest',
    });
    expect(teamLatestRes.status).toBe(201);
    expect(teamLatestRes.body.shareLink.versionMode).toBe('latest');
    expect(teamLatestRes.body.shareLink.lockedVersion).toBeUndefined();

    // B) Team "locked version" pinned specifically to v1 while working tree is on draft v2.
    const teamLockedV1Res = await reqJson<{ shareLink: ShareLinkDto }>('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders',
      screenId: 'pages/orders.html',
      access: 'team',
      versionMode: 'locked',
      lockedVersion: 1,
    });
    expect(teamLockedV1Res.status).toBe(201);
    expect(teamLockedV1Res.body.shareLink.versionMode).toBe('locked');
    expect(teamLockedV1Res.body.shareLink.lockedVersion).toBe(1);

    // C) Public "always latest" with preview enabled.
    const publicLatestRes = await reqJson<{ shareLink: ShareLinkDto }>('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders',
      screenId: 'pages/orders.html',
      access: 'public',
      versionMode: 'latest',
      publishPreview: true,
    });
    expect(publicLatestRes.status).toBe(201);
    expect(publicLatestRes.body.shareLink.versionMode).toBe('latest');

    // D) Public "locked version" pinned specifically to v1.
    const publicLockedV1Res = await reqJson<{ shareLink: ShareLinkDto }>('POST', `/api/projects/${projectId}/share-links`, {
      reqId: 'orders',
      screenId: 'pages/orders.html',
      access: 'public',
      versionMode: 'locked',
      lockedVersion: 1,
      publishPreview: true,
    });
    expect(publicLockedV1Res.status).toBe(201);
    expect(publicLockedV1Res.body.shareLink.versionMode).toBe('locked');
    expect(publicLockedV1Res.body.shareLink.lockedVersion).toBe(1);

    // Confirm v2 and write v3 draft + prototype v3 AFTER links were created.
    await requirementsDoc.confirm({ ...ctx, reqId: 'orders' }, { mode: 'direct', expectedContentSha256: savedV2.contentSha256! }, null);
    await requirementsDoc.saveDraft({ ...ctx, reqId: 'orders' }, {
      content: '# Orders PRD\n\n## Scope\nv3 working draft content.\n',
    });
    await writeFile(path.join(projectDir, 'pages', 'orders.html'), '<html><body>Prototype V3</body></html>');

    // Resolve A: Team latest reflects live v3 draft + live working tree.
    const resolvedTeamLatest = await reqJson<ShareLinkResolveResponse>('GET', `/api/share/${teamLatestRes.body.shareLink.token}`);
    expect(resolvedTeamLatest.status).toBe(200);
    expect(resolvedTeamLatest.body.shareLink.versionMode).toBe('latest');
    expect(resolvedTeamLatest.body.teamRequirement).toBeUndefined();
    expect(resolvedTeamLatest.body.status?.current).toBe(2);

    // Resolve B: Team locked v1 remains frozen on v1 markdown & prototype snapshot v2.
    const resolvedTeamLocked = await reqJson<ShareLinkResolveResponse>('GET', `/api/share/${teamLockedV1Res.body.shareLink.token}`);
    expect(resolvedTeamLocked.status).toBe(200);
    expect(resolvedTeamLocked.body.shareLink.versionMode).toBe('locked');
    expect(resolvedTeamLocked.body.shareLink.lockedVersion).toBe(1);
    expect(resolvedTeamLocked.body.teamRequirement?.version).toBe(1);
    expect(resolvedTeamLocked.body.teamRequirement?.markdown).toContain('v1 confirmed baseline.');
    const lockedTeamProto = await fetch(`${baseUrl}${resolvedTeamLocked.body.previewUrl}`);
    expect(await lockedTeamProto.text()).toContain('Prototype V2');

    // Resolve C: Public latest automatically moves forward to newly confirmed v2 and Prototype V3.
    const resolvedPublicLatest = await reqJson<ShareLinkResolveResponse>('GET', `/api/share/${publicLatestRes.body.shareLink.token}`);
    expect(resolvedPublicLatest.status).toBe(200);
    expect(resolvedPublicLatest.body.shareLink.versionMode).toBe('latest');
    expect(resolvedPublicLatest.body.publicRequirement?.version).toBe(2);
    expect(resolvedPublicLatest.body.publicRequirement?.markdown).toContain('v2 updated draft content.');
    const livePubProto = await fetch(`${baseUrl}${resolvedPublicLatest.body.previewUrl}`);
    expect(await livePubProto.text()).toContain('Prototype V3');

    // Resolve D: Public locked v1 stays frozen on v1 + Prototype V2.
    const resolvedPublicLocked = await reqJson<ShareLinkResolveResponse>('GET', `/api/share/${publicLockedV1Res.body.shareLink.token}`);
    expect(resolvedPublicLocked.status).toBe(200);
    expect(resolvedPublicLocked.body.shareLink.versionMode).toBe('locked');
    expect(resolvedPublicLocked.body.shareLink.lockedVersion).toBe(1);
    expect(resolvedPublicLocked.body.publicRequirement?.version).toBe(1);
    expect(resolvedPublicLocked.body.publicRequirement?.markdown).toContain('v1 confirmed baseline.');
    const lockedPubProto = await fetch(`${baseUrl}${resolvedPublicLocked.body.previewUrl}`);
    expect(await lockedPubProto.text()).toContain('Prototype V2');
  });

  it('shares just the confirmed text before a FIG exists, keeps later pages private and honors revocation', async () => {
    const { projectId, projectDir, requirementsDoc, reqJson } = await setupHarness({ enableShareSnapshots: true });
    const ctx = { projectId, metadata: null, actor: null, workspace: null, reqId: 'orders' };
    await rm(path.join(projectDir, 'pages', 'orders.html'));
    await requirementsDoc.create(ctx, { id: 'orders', title: 'Orders', content: '# Orders\n\n## Scope\nVersion one' });
    const links = '/api/projects/' + projectId + '/share-links';
    const body = { reqId: 'orders', access: 'public', publishPreview: true, documentOnly: true };
    const lock = async () => {
      const { contentSha256 } = await requirementsDoc.status(ctx);
      await requirementsDoc.confirm(ctx, { mode: 'direct', expectedContentSha256: contentSha256! }, null);
    };
    expect((await reqJson('POST', links, { ...body, versionMode: 'latest' })).status).toBe(409);
    await lock();
    expect((await reqJson('POST', links, { ...body, screenId: 'index.html' })).status).toBe(400);
    const fixed = await reqJson('POST', links, { ...body, versionMode: 'locked', lockedVersion: 1 });
    const live = await reqJson('POST', links, { ...body, versionMode: 'latest' });
    expect(fixed.status).toBe(201);
    expect(live.status).toBe(201);
    const frozenPath = '/api/share/' + fixed.body.shareLink.token;
    const latestPath = '/api/share/' + live.body.shareLink.token;
    await requirementsDoc.saveDraft(ctx, { content: '# Orders\n\n## Scope\nVersion two' });
    await lock();
    await requirementsDoc.saveDraft(ctx, { content: '# Orders\n\nDraft secret' });
    await writeFile(path.join(projectDir, 'pages', 'orders.html'), '<html>Private prototype</html>');
    const team = { reqId: 'orders', access: 'team', documentOnly: true };
    expect((await reqJson('POST', links, { ...team, screenId: 'pages/orders.html' })).status).toBe(400);
    for (const versionMode of ['latest', 'locked']) {
      const created = await reqJson('POST', links, { ...team, versionMode });
      expect(created.status).toBe(201);
      const path = '/api/share/' + created.body.shareLink.token;
      const read = await reqJson('GET', path);
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ pages: [], previewUrl: null, shareLink: { documentOnly: true } });
      expect((await reqJson('GET', path + '?screen=pages%2Forders.html')).status).toBe(404);
      expect((await reqJson('GET', path + '/files/pages/orders.html')).status).toBe(404);
    }
    const frozen = (await reqJson('GET', frozenPath)).body;
    const latest = (await reqJson('GET', latestPath)).body;
    expect(frozen.publicRequirement.markdown).toContain('Version one');
    expect(latest.publicRequirement.markdown).toContain('Version two');
    for (const result of [frozen, latest]) {
      expect(result).toMatchObject({ pages: [], previewUrl: null, shareLink: { documentOnly: true } });
      expect(JSON.stringify(result)).not.toMatch(/Draft secret|Private prototype/);
    }
    expect((await reqJson('GET', latestPath + '/files/pages/orders.html')).status).toBe(404);
    await reqJson('DELETE', links + '/' + live.body.shareLink.id);
    expect((await reqJson('GET', latestPath)).status).toBe(404);
  });
});

// The HTTP lifecycle tests exercise small, deterministic planner fixtures.
// The real reader still has to open a valid Sketch input on every generation.
// Only isolate assembly here, where the authored pages are intentionally
// synthetic. Native symbol and source tests run the real assembly separately.
async function sketchFixture(isolateAssembly: boolean) {
  await installRouteLibraryFixture();
  const id = frames.symbolsPage;
  const dir = mkdtempSync(path.join(tmpdir(), 'design-loom-source-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'Fixture.sketch');
  const zip = new JSZip();
  zip.file('meta.json', JSON.stringify({ pagesAndArtboards: { [id]: { artboards: {} } } }));
  zip.file('pages/' + id + '.json', JSON.stringify({ _class: 'page', layers: [], do_objectID: id }));
  await writeFile(file, await zip.generateAsync({type: 'nodebuffer'}));
  vi.stubEnv('OD_FIG_SKETCH_FILE',file);
  if (isolateAssembly) vi.spyOn(sketchAssembly,'assembleFromSource').mockResolvedValue(undefined);
  return file;
}

it('inspects current Sketch samples without writing a FIG or trusting missing assets', async () => {
  const {projectId, requirementsDoc, reqJson} = await setupHarness();
  await requirementsDoc.create({ projectId, metadata:null, actor:null, workspace:null },
    { id:'samples', title:'Samples', content:'## 清单\n展示分页表格' });
  const url = '/api/projects/'+projectId+'/requirements/samples/fig';
  const file = await sketchFixture(false);
  expect((await reqJson('GET',url+'/samples?source=file')).status).toBe(400);
  expect((await reqJson('GET',url+'/samples/toolbars?include=source')).status).toBe(400);
  const result = await reqJson('GET',url+'/samples?source=draft');
  expect(result.status).toBe(200);
  expect(result.body.samples.length).toBeGreaterThan(0);
  expect(result.body.samples.every((s: {unavailable?:string})=>!!s.unavailable)).toBe(true);
  expect(result.body.pages[0].selections).toEqual([]);
  expect(result.body.pages[0].blockers.length).toBeGreaterThan(0);
  vi.stubEnv('OD_FIG_TOOLBAR_FILE', file);
  vi.stubEnv('OD_FIG_TOOLBAR_URL', '');
  const toolbar = await reqJson('GET',url+'/samples/toolbars?include=fig');
  expect(toolbar.status).toBe(422);
  expect(toolbar.body).not.toHaveProperty('fileBase64');
  await writeFile(file,'broken archive');
  expect((await reqJson('GET',url+'/samples')).status).toBe(422);
  expect((await reqJson('GET',url)).body.document).toBeNull();
});

it('refuses to publish a freehand draft without a verified Sketch precedent', async () => {
  const { projectId, requirementsDoc, reqJson } = await setupHarness();
  await requirementsDoc.create({ projectId, metadata:null, actor:null, workspace:null },
    { id:'orders', title:'Orders', content:'## 订单列表' });
  const url='/api/projects/'+projectId+'/requirements/orders/fig';
  const generate=()=>reqJson('POST',url,{ action:'generate',source:'draft',expected:0 });
  vi.stubEnv('OD_FIG_SKETCH_FILE','');
  vi.stubEnv('OD_FIG_SKETCH_URL','');
  expect((await generate()).status).toBe(422);
  const file=await sketchFixture(false);
  const missing=await generate();
  expect(missing.status).toBe(422);
  expect(missing.body.error.message).toMatch(/样板/);
  await writeFile(file,'broken archive');
  expect((await generate()).body.error.message).toMatch(/不是有效的设计文件/);
  expect((await reqJson('GET',url)).body.document).toBeNull();
});

it('round trips editable FIG, checks source, isolates versions and refuses stale saves', { timeout: 180_000 }, async () => {
  await sketchFixture(true);
  const { db, projectId, projectDir, requirementsDoc, reqJson } = await setupHarness();
  await requirementsDoc.create(
    { projectId, metadata: null, actor: null, workspace: null },
    { id: 'orders', title: 'Orders', content: '# Orders\n## 订单列表\n## 新建订单\n' },
  );
  const url = '/api/projects/' + projectId + '/requirements/orders/fig';
  const post = (body: unknown) => reqJson('POST', url, body);
  expect((await post({ action: 'generate', expected: 0, source: 'feishu' })).status).toBe(400);
  const gen = { action: 'generate', source: 'draft', expected: 0 };
  const first = await post(gen);
  expect(first.status).toBe(200);
  expect(Buffer.from(first.body.document.fileBase64, 'base64').subarray(0, 2).toString()).toBe('PK');
  const screens = first.body.document.screens;
  expect(screens).toHaveLength(2);
  const refs = figBoardRefs(db, projectId, 'orders')!;
  expect(refs.map(ref => ref.file)).toEqual(screens.map((screen: {name:string}) => screen.name));
  const section = refs[0]!.sectionIds[0]!;
  expect(section).toBeTruthy();
  const drift = await computeRequirementFeishuDrift({
    projectsRoot: path.dirname(projectDir),
    readFigRefs: async (pid, req) => figBoardRefs(db, pid, req),
    listFiles: async () => { throw Error('FIG drift must not discover HTML files'); },
  }, {projectId, reqId:'orders', actor:null, metadata:null}, [section]);
  expect(drift.affectedPages).toEqual([screens[0].name]);
  expect(drift.unaffectedPages).toEqual([screens[1].name]);
  expect((await post(gen)).status).toBe(409);
  const id = screens[0].elements[1].id;
  const edit = (text: string) => post({ action: 'edit', expected: 1, changes: [{ id, attributes: { text } }] });
  expect((await edit('')).status).toBe(400);
  expect((await edit('Orders revised')).status).toBe(200);
  const regenerated = await post({ ...gen, expected: 2 });
  expect(regenerated.body.document.screens[0].elements[1].text).toBe('Orders revised');
  expect((await reqJson('GET', url + '?revision=1')).body.document.screens).toEqual(screens);
  expect((await post({ action: 'restore', expected: 3, revision: 1 })).body.document.screens).toEqual(screens);
  // Simulate another member whose GitLab line does not have this author's PRD.
  await rm(path.join(projectDir, 'docs/requirements/orders'), { recursive: true });
  expect((await reqJson('GET', url + '?revision=1')).body.document.screens).toEqual(screens);
  const pin = {
    reqId: 'orders',
    screenId: 'fig/1/' + screens[0].id,
    layerId: id,
    layerLabel: 'title',
    xPct: 10,
    yPct: 24,
    body: 'review',
  };
  const pins = '/api/projects/' + projectId + '/pins';
  expect((await reqJson('POST', pins, { ...pin, layerId: 'missing' })).status).toBe(404);
  expect((await reqJson('POST', pins, { ...pin, screenId: 'fig/9/missing' })).status).toBe(404);
  expect((await reqJson('POST', pins, pin)).body.pin.body).toBe('review');
  expect((await post({ ...gen, expected: 4 })).status).toBe(404);
  const native = { action: 'native', expected: 4, fileBase64: regenerated.body.document.fileBase64 };
  expect((await post({ ...native, fileBase64: 'UEsDBAAA' })).status).toBe(400);
  const saved = await post(native);
  expect(saved.status).toBe(200);
  expect(saved.body.document.screens).toEqual(regenerated.body.document.screens);
  expect((await reqJson('GET', url)).body.document.fileBase64).toBe(native.fileBase64);
  expect((await post(native)).status).toBe(409);
});

it('keeps measured FIG revisions scoped to the selected prototype page', async () => {
  await installRouteLibraryFixture();
  const { projectId, requirementsDoc, reqJson } = await setupHarness();
  await requirementsDoc.create(
    { projectId, metadata: null, actor: null, workspace: null },
    { id: 'orders', title: 'Orders', content: '# Orders' },
  );
  const url = '/api/projects/' + projectId + '/requirements/orders/fig';
  const page = url + '?screen=orders.html';
  const layer = {
    id: 'dom/title', name: 'Orders', kind: 'text', text: 'Orders',
    x: 1250, y: 15, width: 120, height: 24, fontSize: 14, fontWeight: 400,
    radius: 0, fill: 'transparent', color: '#123456',
  };
  const capture = (elements: unknown[]) => reqJson('POST', page, {
    action: 'capture', expected: 0, screen: { width: 1440, height: 900, elements },
  });
  expect((await capture([layer, layer])).status).toBe(400);
  expect((await capture([{ ...layer, parent: layer.id }])).status).toBe(400);
  const created = await capture([{ ...layer, component: 'unknown', action: 'submit' }]);
  expect(created.status).toBe(200);
  const doc = created.body.document;
  expect(doc.screens[0].elements).toEqual([layer]);
  expect(doc.screens[0].name).toBe('orders.html');
  expect((await capture([layer])).status).toBe(409);
  const native = await reqJson('POST', page, {action:'native',expected:1,fileBase64:doc.fileBase64});
  expect(native.body.document.revision).toBe(2);
  expect((await reqJson('GET',url)).body.document).toBeNull();
  expect((await reqJson('GET',url+'?screen=other.html')).body.document).toBeNull();
});

it('derives the DCE handoff and preview from the selected native FIG revision', { timeout: 180_000 }, async () => {
  await installRouteLibraryFixture();
  const { projectId, requirementsDoc, reqJson } = await setupHarness();
  await requirementsDoc.create(
    { projectId, metadata: null, actor: null, workspace: null },
    { id: 'tasks', title: 'Tasks', content: '# Tasks' },
  );
  const url = '/api/projects/' + projectId + '/requirements/tasks/fig?screen=tasks.html';
  const base = {
    name: 'Action', x: 4, y: 8, width: 120, height: 30, fontSize: 14, fontWeight: 400,
    radius: 4, fill: '#226bdb', color: '#ffffff',
  };
  const elements = [
    { ...base, id: 'dom/bar', kind: 'panel', text: '', designKey: 'core/toolbar' },
    { ...base, id: 'dom/action', parent: 'dom/bar', kind: 'button', text: 'New task',
      designKey: 'core/button', component: 'other', props: { unsafe: true },
      hints: { type: 'primary', disabled: true, size: 'sm', nativeType: 'invalid' } },
    { ...base, id: 'dom/field', kind: 'input', text: 'Filter', designKey: 'core/input',
      hints: { type: 'search', value: 'private' } },
    { ...base, id: 'dom/status', kind: 'panel', text: '', designKey: 'extend/state-icon', hints: { type: 'success' } },
  ];
  const created = await reqJson('POST', url, { action: 'capture', expected: 0, screen: { width: 900, height: 600, elements } });
  expect(created.status).toBe(200);
  const { encode, decode } = await import('../../src/services/fig-prototype/codec.js');
  const screens = await decode(Buffer.from(created.body.document.fileBase64, 'base64'));
  const button = screens[0]!.elements.find(e => e.id === 'dom/action')!;
  expect(button.props).toEqual({ type: 'primary', disabled: true, size: 'sm', nativeType: 'button' });
  const save = async () => reqJson('POST', url, {
    action: 'native', expected: 1, fileBase64: (await encode(screens)).toString('base64'),
  });
  button.props!.type = 'danger';
  expect((await save()).status).toBe(400);
  button.props!.type = 'primary';
  button.text = 'Add task';
  expect((await save()).status).toBe(200);
  const { document } = (await reqJson('GET', url)).body;
  expect(document.screens).toEqual(await decode(Buffer.from(document.fileBase64, 'base64')));
  expect(document.handoff).toContainEqual(expect.objectContaining({
    package: '@dao-style/core', component: 'dao-button', slots: { default: 'Add task' }, nativeEvents: ['click'],
  }));
  expect(document.handoff).toContainEqual(expect.objectContaining({
    package: '@dao-style/extend', component: 'dao-state-icon', props: { type: 'success' },
  }));
  expect(JSON.stringify(document.handoff)).not.toMatch(/dom\/|private|unsafe/);
  expect(document.previewChanges).toHaveLength(elements.length);
  expect(document.previewChanges.find((e: { id: string }) => e.id === button.id).attributes.text).toBe('Add task');
  const restored = await reqJson('POST', url, { action: 'restore', expected: 2, revision: 1 });
  expect(restored.body.document.handoff).toEqual(created.body.document.handoff);
});

it('generates and edits the latest locked FIG without reading a newer draft, and keeps prior versions immutable', { timeout: 180_000 }, async () => {
  await sketchFixture(true);
  const { db, projectId, requirementsDoc, reqJson } = await setupHarness();
  const ctx = { projectId, metadata: null, actor: null, workspace: null, reqId: 'tests' };
  const content = '# 模型测试\n## 模型测试列表\n## 新建测试\n- 测试任务名称：输入\n- 目标服务：选择';
  await requirementsDoc.create(ctx, { id: 'tests', title: '模型测试', content });
  const url = '/api/projects/' + projectId + '/requirements/tests/fig';
  const source = () => reqJson('GET', url + '/source?source=confirmed');
  const lock = async () => {
    const draft = await requirementsDoc.status(ctx);
    await requirementsDoc.confirm(ctx, { mode: 'direct', expectedContentSha256: draft.contentSha256! }, null);
    return draft.contentSha256!;
  };
  expect((await source()).status).toBe(409);
  const v1 = await lock();
  const one = url + '?sourceHash=' + v1;
  expect((await reqJson('GET', one)).body).toMatchObject({ headRevision: 0, document: null });
  await requirementsDoc.saveDraft(ctx, { content: content + '\n## 测试详情' });
  expect((await source()).body).toMatchObject({ digest: v1, source: 'confirmed' });
  const make = { action: 'generate', source: 'confirmed', expected: 0 };
  expect((await reqJson('POST', one, make)).status).toBe(400);
  const first = await reqJson('POST', one, { ...make, expectedDigest: v1 });
  expect(first.body.document).toMatchObject({ revision: 1, source: 'confirmed', requirement: { digest: v1 } });
  expect(first.body.document.screens).toHaveLength(2);
  const id = '新建测试/submit';
  const edit = { action: 'edit', expected: 1, changes: [{ id, attributes: { text: '提交测试' } }] };
  expect((await reqJson('POST', one, edit)).status).toBe(200);
  const v2 = await lock();
  const two = url + '?sourceHash=' + v2;
  expect(v2).not.toBe(v1);
  expect((await reqJson('GET', two)).body).toMatchObject({ headRevision: 2, document: null });
  expect((await reqJson('POST', one, { ...edit, expected: 2 })).status).toBe(409);
  expect((await reqJson('POST', two, { ...make, expectedDigest: v1, expected: 2 })).status).toBe(409);
  const next = await reqJson('POST', two, {
    action: 'assistant', expected: 2, scope: { source: 'confirmed', expectedDigest: v2 }, plan: '{"action":"generate"}',
  });
  expect(next.body.document).toMatchObject({ revision: 3, requirement: { digest: v2 } });
  expect(next.body.document.screens).toHaveLength(3);
  expect(next.body.document.screens[1].elements).toContainEqual(expect.objectContaining({ id, text: '提交测试' }));
  expect((await reqJson('POST', two, { action: 'restore', expected: 3, revision: 2 })).status).toBe(409);
  expect((await reqJson('GET', one)).body).toMatchObject({ headRevision: 3, document: { revision: 2 } });
  const { requirements } = await requirementsDoc.list(ctx);
  includeFigSummaries(db, projectId, requirements);
  const row = requirements.find(item => item.id === ctx.reqId);
  expect(row?.confirmedDigest).toBe(v2);
  expect(row?.fig).toEqual({
    revision: 3, digest: v2, count: 3, firstScreen: next.body.document.screens[0].id,
    pages: next.body.document.screens.map(({ id, name }: { id: string; name: string }) =>
      ({ id, name, links: expect.any(Array) })),
  });
  expect(JSON.stringify(row?.fig)).not.toMatch(/fileBase64|nativePreview|elements/);
});

it('compiles linked Feishu content without prototype files and preserves the last FIG on read failure', { timeout: 180_000 }, async () => {
  await sketchFixture(true);
  const doc = { spaceId: 'sp_1', nodeToken: 'wikcn_1', docToken: 'doxcn_1', url: null, title: '模型测试', revision: 1, hasChild: false };
  let markdown = '# 模型测试\n## 模型测试列表\n## 新建测试\n- 测试任务名称：输入\n- 目标服务：选择';
  const { projectId, requirementsDoc, reqJson } = await setupHarness({
    figFeishu: () => ({
      readDoc: async (token) => {
        expect(token).toBe(doc.nodeToken);
        if (!markdown) throw new Error('offline');
        return { markdown, doc, revision: 1, sections: [], blockCount: 5, statusBlockId: null };
      },
      snapshotDoc: async () => { throw new Error('unexpected write'); },
      updateStatus: async () => { throw new Error('unexpected write'); },
    }),
  });
  const ctx = { projectId, metadata: null, actor: null, workspace: null };
  await requirementsDoc.create(ctx, { id: 'tests', title: '模型测试', content: '## 无关的订单列表' });
  await requirementsDoc.saveFeishuBinding({ ...ctx, reqId: 'tests' }, { ...doc, versions: [] });
  const url = '/api/projects/' + projectId + '/requirements/tests/fig';
  const generate = (expected: number) => reqJson('POST', url, { action: 'generate', source: 'feishu', expected });
  const read = await reqJson('GET', url+'/source?source=feishu');
  expect(read.body).toMatchObject({source:'feishu',markdown,digest:expect.stringMatching(/^[0-9a-f]{64}$/)});
  expect((await reqJson('GET', url+'/source?source=draft')).body.markdown).toContain('无关的订单列表');
  expect((await reqJson('POST', url, { action:'generate', expected:0, source:'feishu',expectedDigest:'0'.repeat(64) })).status).toBe(409);
  const first = await generate(0);
  expect(first.status).toBe(200);
  const fig = first.body.document;
  expect(fig.requirement).toMatchObject({markdown,digest:read.body.digest});
  const freeze={revision:1,requirementVersion:null,requirementDigest:read.body.digest,libraryRevision:fig.library.current};
  const endpoint=url+'/deliveries';
  expect((await reqJson('GET',endpoint)).body).toEqual({deliveries:[],confirmed:[]});
  expect((await reqJson('POST',endpoint,{...freeze,requirementVersion:1})).status).toBe(409);
  expect((await reqJson('POST',endpoint,{...freeze,libraryRevision:'wrong'})).status).toBe(409);
  expect((await reqJson('POST',endpoint,{...freeze,requirementDigest:'f'.repeat(64)})).status).toBe(409);
  expect((await reqJson('POST',endpoint,{revision:1})).status).toBe(400);
  const frozen=await reqJson('POST',endpoint,{...freeze,components:['untrusted'],author:'not-the-caller'});
  expect(frozen.status).toBe(200);
  expect(frozen.body).toMatchObject({...freeze,source:'feishu',componentCount:fig.handoff.length});
  expect(frozen.body.author).not.toBe('not-the-caller');
  const pinned=endpoint+'/'+frozen.body.id;
  const download=(await reqJson('GET',pinned)).body;
  expect(download).toEqual({...frozen.body,components:fig.handoff});
  expect(JSON.stringify(download)).not.toMatch(/handoffIndex|fileBase64|markdown|nodeToken|screenId|layerId/);
  expect((await reqJson('GET',pinned.replace('/tests/','/other/'))).status).toBe(404);
  expect((await reqJson('POST',endpoint,freeze)).body).toEqual(frozen.body);
  expect(fig.source).toBe('feishu');
  expect(fig.screens.map((s: { name: string }) => s.name)).toEqual(['模型测试列表', '新建测试']);
  expect(fig.screens[0].elements).toContainEqual(expect.objectContaining({ action: 'navigate', target: '新建测试' }));
  expect(fig.screens[1].elements).toContainEqual(expect.objectContaining({
    parent: '新建测试/item-测试任务名称', component: 'dao-input', required: true,
  }));
  expect(fig.handoff).toContainEqual(expect.objectContaining({
    component: 'dao-select',
    bindings: ['modelValue'],
    children: [{ package: '@dao-style/core', component: 'dao-option', props: {}, bindings: ['label', 'value'] }],
  }));
  const id = '新建测试/submit';
  expect((await reqJson('POST', url, { action: 'edit', expected: 1, changes: [{ id, attributes: { text: '提交测试' } }] })).status).toBe(200);
  markdown += '\n## 测试详情';
  expect((await reqJson('POST',endpoint,{...freeze,revision:2})).status).toBe(409);
  const updated = await generate(2);
  expect(updated.body.document.screens[1].elements).toContainEqual(expect.objectContaining({ id, text: '提交测试' }));
  markdown = '## 模型测试列表';
  expect((await generate(3)).body.document.conflicts).toEqual([id]);
  markdown = '';
  expect((await generate(4)).status).toBeGreaterThanOrEqual(400);
  expect((await reqJson('GET', url)).body.document.revision).toBe(4);
  expect((await reqJson('GET', url + '?revision=1')).body.document).toMatchObject({ fileBase64: fig.fileBase64, screens: fig.screens });
  const diff = await reqJson('GET',url+'/diff?from=1&to=2');
  expect(diff.status).toBe(200);
  expect(diff.body.changes).toContainEqual(expect.objectContaining({node:id,properties:expect.arrayContaining([expect.objectContaining({property:'text',after:'提交测试'})])}));
  expect(diff.body.beforeMarkdown).toBeUndefined();
  expect((await reqJson('GET',endpoint)).body.deliveries).toEqual([frozen.body]);
  expect((await reqJson('GET',pinned)).body).toEqual(download);
  expect((await reqJson('GET',pinned+'?include=fig')).body).toEqual({...download,fileBase64:fig.fileBase64});
  const nextDiff=await reqJson('GET',url+'/diff?from=2&to=3');
  expect(nextDiff.body.beforeMarkdown).toEqual(read.body.markdown);
  expect((await reqJson('GET',url+'/diff?from=3&to=1')).status).toBe(400);
  const previous = await reqJson('GET',url+'?sourceHash='+read.body.digest);
  expect(previous.body.document.revision).toBe(2);
  expect((await reqJson('GET',url+'?sourceHash='+'a'.repeat(64))).body.document).toBeNull();
  expect((await reqJson('GET',url+'?revision=2&sourceHash='+read.body.digest)).status).toBe(400);
  const back = await reqJson('POST',url,{action:'restore',expected:4,revision:1});
  const link={section:'新建测试',screen:'新建测试',node:id};
  const save = await reqJson('POST',url,{action:'link',expected:5,link});
  expect(save.body.document.requirement.links[0]).toMatchObject({...link,origin:'manual'});
  expect(save.body.document.fileBase64).toBe(back.body.document.fileBase64);
  expect(save.body.document.revisionInfo.action).toBe('link');
  const anchors=await reqJson('GET',url+'/diff?from=5&to=6');
  expect(anchors.body.changes).toEqual([expect.objectContaining({node:id,properties:[expect.objectContaining({property:'anchors'})]})]);
  expect((await reqJson('POST',url,{action:'link',expected:5,link,remove:true})).status).toBe(409);
  const unlinked = await reqJson('POST',url,{action:'link',expected:6,link,remove:true});
  expect(unlinked.body.document.requirement.links).not.toContainEqual(expect.objectContaining(link));
  expect((await reqJson('GET',url+'?revision=6')).body.document.requirement.links[0]).toMatchObject(link);
  const plan = (scope:Record<string,string>, value:unknown, expected=7) =>
    reqJson('POST',url,{action:'assistant',expected,scope:{source:'feishu',...scope},plan:JSON.stringify(value)});
  const scope={screen:'新建测试',node:id};
  const rename={action:'edit', changes:[{id,attributes:{text:'验证任务'}}]};
  expect((await plan(scope,{action:'generate'})).status).toBe(422);
  expect((await plan(scope,{action:'clarify',question:'哪个按钮？'})).status).toBe(422);
  expect((await plan({...scope,screen:'模型测试列表'},rename)).status).toBe(422);
  expect((await plan(scope,{...rename,changes:[{id,attributes:{text:'测试',action:'delete'}}]})).status).toBe(422);
  expect((await plan(scope,rename,6)).status).toBe(409);
  expect((await reqJson('GET',url)).body.document.revision).toBe(7);
  const saved=(await plan(scope,rename)).body.document;
  expect(saved).toMatchObject({revision:8,revisionInfo:{action:'edit',assistant:true}});
  expect(saved.screens[1].elements).toContainEqual(expect.objectContaining({id,text:'验证任务'}));
  expect(saved.requirement.digest).toBe(read.body.digest);
  expect((await plan(scope,rename,8)).status).toBe(422);
  expect((await reqJson('POST',url,{action:'restore',expected:8,revision:7})).body.document.fileBase64).toBe(unlinked.body.document.fileBase64);
  markdown=read.body.markdown;
  const refresh={action:'generate',source:'feishu',expected:9,onlyScreen:'新建测试'};
  expect((await reqJson('POST',url,{...refresh,onlyScreen:'missing'})).status).toBe(409);
  markdown+='\n## 测试详情';
  expect((await reqJson('POST',url,refresh)).status).toBe(409);
  expect((await reqJson('GET',url)).body.document.revision).toBe(9);
  markdown=read.body.markdown;
  expect((await reqJson('POST',url,refresh)).body.document.revisionInfo.onlyScreen).toBe('新建测试');
});

it('keeps FIG component overrides across updates and revokes locked and live review links', { timeout: 180_000 }, async () => {
  await sketchFixture(true);
  const { projectId, requirementsDoc, reqJson } = await setupHarness();
  await requirementsDoc.create({projectId,metadata:null,actor:null,workspace:null},
    {id:'tests',title:'模型测试',content:'## 模型测试列表\n## 新建测试\n- 测试任务名称：输入'});
  const base='/api/projects/'+projectId;
  const url=base+'/requirements/tests/fig';
  let expected=0;
  const save=async(body:object)=>{
    const r=await reqJson('POST',url,{...body,expected});
    expect(r.status,JSON.stringify(r.body.error)).toBe(200);
    expected++;
    return r.body.document;
  };
  const generate={action:'generate',source:'draft'};
  const generated=await save(generate);
  expect(generated.library.current).toBe(generated.library.available);
  expect((await reqJson('POST',url,{action:'upgrade',expected,libraryRevision:'old'})).status).toBe(409);
  expect((await reqJson('POST',url,{action:'upgrade',expected,libraryRevision:generated.library.available})).status).toBe(409);
  const links=base+'/share-links';
  const create=(access:string,versionMode:string)=>reqJson('POST',links,{fig:true,access,versionMode,reqId:'tests'});
  expect((await create('public','latest')).status).toBe(400);
  const locked=(await create('public','locked')).body.shareLink;
  const live=(await create('team','latest')).body.shareLink;
  expect(locked.fig).toBe(true);
  const masterId='模型测试列表/create',id='新建测试/submit';
  await save({action:'component',operation:'derive',id:masterId,name:'主操作'});
  await save({action:'component',operation:'attach',id,masterId});
  const edit=(id:string,attributes:object)=>save({action:'edit',changes:[{id,attributes}]});
  await edit(id,{radius:9});
  await edit(masterId,{radius:12,fill:'#223344'});
  const regenerated=await save(generate);
  const instance=(d:typeof regenerated)=>d.screens[1].elements.find((e:{id:string})=>e.id===id);
  expect(instance(regenerated)).toMatchObject({variant:'主操作',masterId,fill:'#223344',radius:9,text:'保存测试'});
  expect(regenerated.handoff).toContainEqual(expect.objectContaining({component:"dao-button",variant:"主操作"}));
  expect(instance(await save({action:'component',operation:'reset',id})).radius).toBe(12);
  await save({action:'component',operation:'detach',id});
  expect(instance(await edit(masterId,{radius:15})).radius).toBe(12);
  for(const l of [locked,live]){
    const path='/api/share/'+l.token;
    const result=await reqJson('GET',path);
    expect(result.status).toBe(200);
    expect(result.body.fig.revision).toBe(l===locked?1:expected);
    expect(result.body.fig.fileBase64).toBeUndefined();
    expect(result.body.fig.requirement).toBeUndefined();
    const headers = { 'If-None-Match': result.headers.get('ETag')! };
    expect(headers['If-None-Match']).toBe(`W/"fig-${result.body.fig.revision}"`);
    expect((await reqJson('GET', path, undefined, headers)).status).toBe(304);
    expect((await reqJson('GET', path, undefined, { 'If-None-Match': 'W/"fig-0"' })).status).toBe(200);
    expect(result.body.requirement).toBeNull();
    expect((await reqJson('DELETE',links+'/'+l.id)).status).toBe(200);
    expect((await reqJson('GET',path,undefined,headers)).status).toBe(404);
  }
});

it('expands grouped Feishu page names in source order and links resource rows to resource details', async () => {
  const {composeScreens}=await import('../../src/services/fig-prototype/compose.js');
  const screens=composeScreens('- `service.html`（模型服务详情）\n- `resources.html` / `resource.html`（资源列表与详情）\n- `monitor.html`（运行监控）','模型服务');
  expect(screens.map(s=>s.name)).toEqual(['模型服务详情','资源列表','资源详情','运行监控']);
  expect(screens[1]?.elements).toContainEqual(expect.objectContaining({action:'navigate',target:'resource'}));
});
