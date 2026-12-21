// specs/current/feishu-requirements.md (§3a, §4, §5, §7) — Step 3:
// preview-before-write, explicit confirmed write, confirm freeze + snapshot +
// retryable warning, drift + lazy child snapshot drift, permission / local-mode
// refusals, and `od doc req <reqId> feishu preview|write|doc` CLI dual-track.

import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeRequirementMeta,
  decodeRequirementsVersionFile,
  parseRequirementSections,
  requirementsContentSha,
  type FeishuDocRead,
  type FeishuDocWriteResult,
} from '@open-design/contracts';

import type { HubClient, HubHttpResult } from '../../src/auth/hub-client.js';
import type { HubTargetOutcome } from '../../src/auth/hub-target.js';
import { runRequirementsCli } from '../../src/cli/requirements.js';
import { sendApiError } from '../../src/http/api-errors.js';
import {
  computeSnapshotDrift,
  createRequirementsFeishuDeps,
  feishuRequirementBodyParser,
  registerFeishuRequirementsRoutes,
} from '../../src/routes/project/feishu-requirements.js';
import { registerRequirementsDocRoutes } from '../../src/routes/project/requirements.js';
import { createRequirementsDocService } from '../../src/services/requirements-doc/index.js';

const CONTROL = 'odc_' + 'a'.repeat(40);
const DRAFT_MD = '# 订单审批\n\n## 背景与目标\n在线审批订单。\n\n## 业务规则\n金额超过 1 万需要二级审批。\n';

type HubCall = { key: string; method: string; path: string; body?: Record<string, unknown> };

let tmpRoot: string;
let projectDir: string;
const servers: http.Server[] = [];

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'feishu-req-step3-'));
  projectDir = path.join(tmpRoot, 'p1');
  await mkdir(projectDir, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await rm(tmpRoot, { recursive: true, force: true });
});

async function startHarness(opts: {
  multiUser?: boolean;
  readLocalFeishu?: (project:string,reqId:string)=>Promise<FeishuDocRead>;
  signedIn?: boolean;
  projectRole?: 'writer' | 'reader' | 'denied';
  respond: (req: Omit<HubCall, 'key'>) => HubHttpResult | Promise<HubHttpResult>;
}) {
  const multiUser = opts.multiUser ?? true;
  const hubCalls: HubCall[] = [];
  const historyCommits: Array<{ paths: string[]; title: string }> = [];

  const hub = { hubUrl: 'https://hub.test' } as unknown as HubClient;
  (hub as { feishu?: HubClient['feishu'] }).feishu = async (key, req) => {
    hubCalls.push({ key, method: req.method, path: req.path, ...(req.body ? { body: req.body } : {}) });
    return opts.respond({ method: req.method, path: req.path, ...(req.body ? { body: req.body } : {}) });
  };

  const hubTargetFor = (_req: express.Request): HubTargetOutcome => opts.signedIn === false
    ? { ok: false, status: 403, code: 'USER_PRINCIPAL_REQUIRED', message: 'signed-in user required' }
    : {
        ok: true,
        principal: { via: 'cookie', sessionId: 'sess-1' },
        target: { hub, controlKey: CONTROL, hubUserId: 'u1', onUnauthorized: vi.fn(), onSelfRevoked: vi.fn() },
      };

  const requirementsDoc = createRequirementsDocService({
    projectsRoot: tmpRoot,
    multiUser,
    ...(opts.readLocalFeishu?{localFeishuProject:'p1',readLocalFeishu:opts.readLocalFeishu}:{}),
    readProjectFile: async (_root, _id, name) => ({ buffer: await readFile(path.join(projectDir, name)) }),
    writeProjectFile: async (_root, _id, name, body) => {
      const target = path.join(projectDir, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body);
    },
    deleteProjectFile: async (_root, _id, name) => { await rm(path.join(projectDir, String(name)), { force: true }); },
    resolveProjectDir: () => projectDir,
    listFiles: async () => [],
    patchPageMetadata: async () => null,
    projectHistory: null,
    recordHistory: async (_ctx, paths, title) => { historyCommits.push({ paths, title }); },
    openAnnotations: () => 0,
    clock: () => Date.parse('2026-12-02T08:00:00.000Z'),
  });

  const app = express();
  app.use(feishuRequirementBodyParser);
  app.use(express.json({ limit: '4mb' }));

  const commonAuthority = {
    db: {} as never,
    http: { sendApiError } as never,
    projectStore: {
      getProject: (_db: unknown, id: string) => (id === 'p1' ? { id: 'p1', name: 'P1', metadata: {} } : null),
    } as never,
    authorizeProjectRequest: async (_req: unknown, res: express.Response, _id: string, options: { mode: 'read' | 'write' }) => {
      const role = opts.projectRole ?? 'writer';
      if (role === 'denied' || (role === 'reader' && options.mode === 'write')) {
        sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'forbidden');
        return false;
      }
      return true;
    },
    authorizeProjectToolRequest: async () => ({ workspace: null }),
    runActorForRequest: () => ({ hubUserId: 'u1', username: 'alice', displayName: 'Alice' } as never),
  };

  const feishuAuthDeps = {
    multiUser,
    hubTargetFor,
    clearSessionCookie: vi.fn(),
  };

  registerFeishuRequirementsRoutes(app, {
    ...commonAuthority,
    ...feishuAuthDeps,
    requirementsDoc,
    publicOrigin: 'https://app.test',
  });

  registerRequirementsDocRoutes(app, {
    ...commonAuthority,
    requirementsDoc,
    feishuForRequest: (req, res) => createRequirementsFeishuDeps(req, res, feishuAuthDeps),
  });

  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };

  return { baseUrl, hubCalls, historyCommits, call, requirementsDoc };
}

describe('Feishu Step 3: preview-before-write, write, confirm freeze + snapshot, drift', () => {
  it('preview runs dry-run planning with ZERO write mutations to Feishu (unbound and bound)', async () => {
    const h = await startHarness({
      respond: (req) => {
        if (req.method === 'GET' && req.path === '/projects/p1/target') {
          return { status: 200, body: { projectKey: 'p1', target: { spaceId: 'sp_1', parentNodeToken: 'nd_parent', setAt: '2026-12-01T00:00:00Z' } } };
        }
        if (req.path === '/docs/create') {
          expect(req.body?.dryRun).toBe(true);
          return { status: 200, body: { dryRun: true, plan: [{ action: 'create_node', spaceId: 'sp_1', parentNodeToken: 'nd_parent', title: '订单审批' }] } };
        }
        if (req.path === '/docs/write') {
          expect(req.body?.dryRun).toBe(true);
          const dry: FeishuDocWriteResult = {
            dryRun: true,
            plan: [{ action: 'insert_blocks', section: '业务规则', blocks: 3 }],
            doc: { spaceId: 'sp_1', nodeToken: 'wikcn_1', docToken: 'doxcn_1', title: '订单审批', url: 'https://feishu.cn/wiki/wikcn_1', revision: 4, hasChild: false },
            revision: 4,
            sections: [
              { key: 'blk_1', headingBlockId: 'blk_1', heading: '背景与目标', level: 2, fp: 'fp_bg' },
              { key: 'blk_2', headingBlockId: 'blk_2', heading: '业务规则', level: 2, fp: 'fp_old' },
            ],
            outcomes: [
              { key: 'blk_1', heading: '背景与目标', action: 'unchanged' },
              { key: 'blk_2', heading: '业务规则', action: 'replaced' },
            ],
            conflicts: [],
            warnings: [],
            partial: false,
            error: null,
          };
          return { status: 200, body: dry };
        }
        throw new Error(`unexpected Hub call: ${req.method} ${req.path}`);
      },
    });

    // Create a requirement with a git draft.
    const created = await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批', content: DRAFT_MD });
    expect(created.status).toBe(201);

    // 1. Unbound preview: dryRun create, zero write mutations.
    const unbound = await h.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', { fromDraft: true });
    expect(unbound.status, JSON.stringify(unbound.body)).toBe(200);
    expect(unbound.body).toMatchObject({
      willCreateDoc: true,
      doc: null,
      target: { spaceId: 'sp_1', parentNodeToken: 'nd_parent' },
      conflicts: [],
      currentSections: [],
    });
    expect(unbound.body.proposedSections.map((s: { title: string }) => s.title)).toEqual(['', '背景与目标', '业务规则']);
    expect(unbound.body.plan.some((p: { action: string }) => p.action === 'create_node')).toBe(true);
    expect(h.hubCalls.every((c) => c.method === 'GET' || c.body?.dryRun === true)).toBe(true);

    // Confirm requirement.json still has no feishu binding after preview.
    const metaAfterPreview = decodeRequirementMeta(await readFile(path.join(projectDir, 'docs/requirements/orders/requirement.json'), 'utf8'), 'orders');
    expect(metaAfterPreview?.feishu).toBeUndefined();

    // 2. Bind requirement manually in requirement.json, then test bound preview (dryRun write).
    await h.requirementsDoc.saveFeishuBinding(
      { projectId: 'p1', metadata: {}, actor: null, workspace: null, reqId: 'orders' },
      { spaceId: 'sp_1', nodeToken: 'wikcn_1', docToken: 'doxcn_1', url: 'https://feishu.cn/wiki/wikcn_1', title: '订单审批', versions: [] },
    );
    h.hubCalls.length = 0;

    const bound = await h.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', { markdown: DRAFT_MD });
    expect(bound.status).toBe(200);
    expect(bound.body).toMatchObject({
      willCreateDoc: false,
      revision: 4,
      outcomes: [
        { key: 'blk_1', heading: '背景与目标', action: 'unchanged' },
        { key: 'blk_2', heading: '业务规则', action: 'replaced' },
      ],
    });
    expect(bound.body.currentSections).toHaveLength(2);
    expect(h.hubCalls.every((c) => c.body?.dryRun === true)).toBe(true);
  });

  it('preview refuses when project has no Feishu target configured', async () => {
    const h = await startHarness({
      respond: (req) => {
        if (req.method === 'GET' && req.path === '/projects/p1/target') {
          return { status: 200, body: { projectKey: 'p1', target: null } };
        }
        throw new Error(`unexpected call ${req.path}`);
      },
    });
    await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批', content: DRAFT_MD });
    const res = await h.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FEISHU_PROJECT_TARGET_MISSING');
  });

  it('confirmed write creates doc, persists non-sensitive requirement.json.feishu, leaves git draft untouched, writes blocks & draft status', async () => {
    const h = await startHarness({
      respond: (req) => {
        if (req.method === 'GET' && req.path === '/projects/p1/target') {
          return { status: 200, body: { projectKey: 'p1', target: { spaceId: 'sp_1', parentNodeToken: 'nd_parent', setAt: '2026-12-01T00:00:00Z' } } };
        }
        if (req.path === '/docs/create') {
          return {
            status: 200,
            body: {
              spaceId: 'sp_1', nodeToken: 'wikcn_orders', docToken: 'doxcn_orders',
              title: '订单审批', url: 'https://feishu.cn/wiki/wikcn_orders', revision: 1, hasChild: false,
            },
          };
        }
        if (req.path === '/docs/write') {
          const res: FeishuDocWriteResult = {
            doc: { spaceId: 'sp_1', nodeToken: 'wikcn_orders', docToken: 'doxcn_orders', title: '订单审批', url: 'https://feishu.cn/wiki/wikcn_orders', revision: 2, hasChild: false },
            revision: 2,
            sections: [
              { key: 'blk_1', headingBlockId: 'blk_1', heading: '背景与目标', level: 2, fp: 'fp_1' },
              { key: 'blk_2', headingBlockId: 'blk_2', heading: '业务规则', level: 2, fp: 'fp_2' },
            ],
            outcomes: [
              { key: 'blk_1', heading: '背景与目标', action: 'inserted' },
              { key: 'blk_2', heading: '业务规则', action: 'inserted' },
            ],
            conflicts: [],
            warnings: [],
            partial: false,
            error: null,
          };
          return { status: 200, body: res };
        }
        if (req.path === '/docs/status') {
          return { status: 200, body: { statusBlockId: 'blk_status', revision: 3 } };
        }
        throw new Error(`unexpected Hub call: ${req.method} ${req.path}`);
      },
    });

    await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批', content: DRAFT_MD });
    const draftBefore = await readFile(path.join(projectDir, 'docs/requirements/orders/requirements.md'), 'utf8');

    const writeRes = await h.call('POST', '/api/projects/p1/requirements/orders/feishu/write', { writeId: 'w_001' });
    expect(writeRes.status, JSON.stringify(writeRes.body)).toBe(200);
    expect(writeRes.body).toMatchObject({
      created: true,
      revision: 3,
      statusBlockId: 'blk_status',
      feishu: {
        spaceId: 'sp_1',
        nodeToken: 'wikcn_orders',
        docToken: 'doxcn_orders',
        url: 'https://feishu.cn/wiki/wikcn_orders',
        title: '订单审批',
        versions: [],
      },
      partial: false,
    });

    // Verify Hub call sequence: target -> create -> write -> status(draft + confirmUrl).
    expect(h.hubCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /projects/p1/target',
      'POST /docs/create',
      'POST /docs/write',
      'POST /docs/status',
    ]);
    expect(h.hubCalls[2]!.body).toMatchObject({ doc: 'wikcn_orders', writeId: 'w_001' });
    expect(h.hubCalls[3]!.body).toEqual({
      doc: 'wikcn_orders',
      state: 'draft',
      confirmUrl: 'https://app.test/projects/p1/req/orders?mode=compare&version=draft',
    });

    // Verify requirement.json.feishu persisted cleanly (no sensitive fields) and git draft untouched!
    const rawMeta = JSON.parse(await readFile(path.join(projectDir, 'docs/requirements/orders/requirement.json'), 'utf8'));
    expect(Object.keys(rawMeta.feishu).sort()).toEqual(['docToken', 'nodeToken', 'spaceId', 'title', 'url', 'versions']);
    const draftAfter = await readFile(path.join(projectDir, 'docs/requirements/orders/requirements.md'), 'utf8');
    expect(draftAfter).toBe(draftBefore);
  });

  it('confirm freezes Feishu doc into git v<n>.md with feishu header, creates snapshot, updates versions & status, and detects drift', async () => {
    let currentDoc: FeishuDocRead = {
      doc: { spaceId: 'sp_1', nodeToken: 'wikcn_orders', docToken: 'doxcn_orders', title: '订单审批', url: 'https://feishu.cn/wiki/wikcn_orders', revision: 7, hasChild: false },
      revision: 7,
      markdown: DRAFT_MD,
      sections: [
        { key: '_preamble', headingBlockId: null, heading: '', level: null, fp: 'fp_pre' },
        { key: 'blk_1', headingBlockId: 'blk_1', heading: '背景与目标', level: 2, fp: 'fp_bg_1' },
        { key: 'blk_2', headingBlockId: 'blk_2', heading: '业务规则', level: 2, fp: 'fp_rule_1' },
      ],
      statusBlockId: 'blk_status',
      blockCount: 6,
    };

    let childDoc: FeishuDocRead = {
      doc: { spaceId: 'sp_1', nodeToken: 'wikcn_snap_v1', docToken: 'doxcn_snap_v1', title: 'v1 已确认 · 2026-12-02', url: 'https://feishu.cn/wiki/wikcn_snap_v1', revision: 1, hasChild: false },
      revision: 1,
      markdown: `**此版本已锁定 · v1**\n\n${DRAFT_MD}`,
      sections: [
        { key: 'child_pre', headingBlockId: null, heading: '', level: null, fp: 'fp_child_pre' },
        { key: 'child_1', headingBlockId: 'child_1', heading: '背景与目标', level: 2, fp: 'fp_bg_1' },
        { key: 'child_2', headingBlockId: 'child_2', heading: '业务规则', level: 2, fp: 'fp_rule_1' },
      ],
      statusBlockId: null,
      blockCount: 7,
    };

    const h = await startHarness({
      respond: (req) => {
        if (req.path === '/docs/read') {
          if (req.body?.doc === 'wikcn_snap_v1') return { status: 200, body: childDoc };
          return { status: 200, body: currentDoc };
        }
        if (req.path === '/docs/snapshot') {
          return {
            status: 200,
            body: {
              node: { spaceId: 'sp_1', nodeToken: 'wikcn_snap_v1', docToken: 'doxcn_snap_v1', title: String(req.body?.title ?? ''), url: 'https://feishu.cn/wiki/wikcn_snap_v1', revision: 1, hasChild: false },
              copied: 6,
              placeholders: 0,
              reused: false,
            },
          };
        }
        if (req.path === '/docs/status') {
          return { status: 200, body: { statusBlockId: 'blk_status', revision: 8 } };
        }
        throw new Error(`unexpected Hub call: ${req.method} ${req.path}`);
      },
    });

    await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批' });
    await h.requirementsDoc.saveFeishuBinding(
      { projectId: 'p1', metadata: {}, actor: null, workspace: null, reqId: 'orders' },
      { spaceId: 'sp_1', nodeToken: 'wikcn_orders', docToken: 'doxcn_orders', url: 'https://feishu.cn/wiki/wikcn_orders', title: '订单审批', versions: [] },
    );

    const unconfirmedDoc = await h.call('GET', '/api/projects/p1/requirements/orders/feishu/doc');
    expect(unconfirmedDoc.status).toBe(200);
    expect(unconfirmedDoc.body.drift).toEqual({ checked: false, drifted: false, confirmedVersion: null, changedSections: [] });
    expect(unconfirmedDoc.body.snapshotDrift).toBeNull();

    const sha = requirementsContentSha(DRAFT_MD);
    const confirmRes = await h.call('POST', '/api/projects/p1/requirements/orders/confirm', {
      mode: 'direct',
      expectedContentSha256: sha,
    });
    expect(confirmRes.status, JSON.stringify(confirmRes.body)).toBe(200);
    expect(confirmRes.body).toMatchObject({
      version: 1,
      outcome: 'confirmed',
      status: {
        current: 1,
        feishu: {
          versions: [{ version: 1, nodeToken: 'wikcn_snap_v1', docToken: 'doxcn_snap_v1', url: 'https://feishu.cn/wiki/wikcn_snap_v1' }],
        },
      },
    });
    expect(confirmRes.body.feishuWarning).toBeUndefined();

    // Check snapshot title & status call.
    const snapCall = h.hubCalls.find((c) => c.path === '/docs/snapshot');
    expect(snapCall?.body?.title).toBe('v1 已确认 · 2026-12-02');
    const statusCall = h.hubCalls.find((c) => c.path === '/docs/status');
    expect(statusCall?.body).toEqual({ doc: 'wikcn_orders', state: 'confirmed', version: 1 });

    // Check v1.md header includes feishu { docToken, revision, sections }.
    const v1Raw = await readFile(path.join(projectDir, 'docs/requirements/orders/v1.md'), 'utf8');
    const decoded = decodeRequirementsVersionFile(v1Raw, 1, 'orders');
    expect(decoded?.record.feishu).toEqual({
      docToken: 'doxcn_orders',
      revision: 7,
      sections: { _preamble: 'fp_pre', blk_1: 'fp_bg_1', blk_2: 'fp_rule_1' },
    });

    // Check /feishu/doc before any edits -> no drift, snapshot intact.
    const cleanDoc = await h.call('GET', '/api/projects/p1/requirements/orders/feishu/doc');
    expect(cleanDoc.status).toBe(200);
    expect(cleanDoc.body.drift).toEqual({ checked: true, drifted: false, confirmedVersion: 1, changedSections: [] });
    expect(cleanDoc.body.snapshotDrift).toEqual({ version: 1, checked: true, missing: false, drifted: false, changedSections: [] });

    // Simulate human edits in parent doc AND in child snapshot copy.
    currentDoc = {
      ...currentDoc,
      revision: 9,
      markdown: '# 订单审批\n\n## 背景与目标\n在线审批订单。\n\n## 业务规则\n金额超过 5000 需要二级审批。\n\n## 通知\n飞书通知。\n',
      sections: [
        { key: '_preamble', headingBlockId: null, heading: '', level: null, fp: 'fp_pre' },
        { key: 'blk_1', headingBlockId: 'blk_1', heading: '背景与目标', level: 2, fp: 'fp_bg_1' },
        { key: 'blk_2', headingBlockId: 'blk_2', heading: '业务规则', level: 2, fp: 'fp_rule_2' },
        { key: 'blk_3', headingBlockId: 'blk_3', heading: '通知', level: 2, fp: 'fp_notify' },
      ],
    };
    childDoc = {
      ...childDoc,
      markdown: '**此版本已锁定 · v1**\n\n# 订单审批\n\n## 背景与目标\n被人改了副本。\n\n## 业务规则\n金额超过 1 万需要二级审批。\n',
    };

    const driftedDoc = await h.call('GET', '/api/projects/p1/requirements/orders/feishu/doc');
    expect(driftedDoc.status).toBe(200);
    expect(driftedDoc.body.drift).toEqual({
      checked: true,
      drifted: true,
      confirmedVersion: 1,
      changedSections: [
        { key: 'blk_2', heading: '业务规则', change: 'changed' },
        { key: 'blk_3', heading: '通知', change: 'added' },
      ],
    });
    expect(driftedDoc.body.snapshotDrift).toMatchObject({
      version: 1,
      checked: true,
      missing: false,
      drifted: true,
      changedSections: [{ key: '背景与目标', heading: '背景与目标', change: 'changed' }],
    });
  });

  it('confirm keeps Git version committed and returns retryable feishuWarning when snapshot or status fails', async () => {
    let failOp: 'snapshot' | 'status' = 'snapshot';
    const docRead: FeishuDocRead = {
      doc: { spaceId: 'sp_1', nodeToken: 'wikcn_1', docToken: 'doxcn_1', title: 'R', url: 'https://feishu.cn/wiki/wikcn_1', revision: 2, hasChild: false },
      revision: 2,
      markdown: DRAFT_MD,
      sections: [{ key: 'blk_1', headingBlockId: 'blk_1', heading: '背景与目标', level: 2, fp: 'fp_1' }],
      statusBlockId: null,
      blockCount: 3,
    };

    const h = await startHarness({
      respond: (req) => {
        if (req.path === '/docs/read') return { status: 200, body: docRead };
        if (req.path === '/docs/snapshot') {
          if (failOp === 'snapshot') return { status: 503, body: { error: 'feishu_unavailable' } };
          return {
            status: 200,
            body: { node: { spaceId: 'sp_1', nodeToken: 'wikcn_snap', docToken: 'doxcn_snap', title: 'v2 已确认', url: null, revision: 1, hasChild: false }, copied: 3, placeholders: 0, reused: false },
          };
        }
        if (req.path === '/docs/status') {
          if (failOp === 'status') return { status: 429, body: { error: 'feishu_rate_limited', retryAfterSec: 5 } };
          return { status: 200, body: { statusBlockId: 'blk_st', revision: 3 } };
        }
        throw new Error(`unexpected ${req.path}`);
      },
    });

    await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批' });
    await h.requirementsDoc.saveFeishuBinding(
      { projectId: 'p1', metadata: {}, actor: null, workspace: null, reqId: 'orders' },
      { spaceId: 'sp_1', nodeToken: 'wikcn_1', docToken: 'doxcn_1', url: 'https://feishu.cn/wiki/wikcn_1', title: '订单审批', versions: [] },
    );

    const sha = requirementsContentSha(DRAFT_MD);
    const snapFail = await h.call('POST', '/api/projects/p1/requirements/orders/confirm', { mode: 'direct', expectedContentSha256: sha });
    expect(snapFail.status).toBe(200);
    expect(snapFail.body).toMatchObject({
      version: 1,
      outcome: 'confirmed',
      feishuWarning: { code: 'FEISHU_UNAVAILABLE', retryable: true, failedOps: ['snapshot'] },
    });
    // Git v1.md is still committed!
    expect(decodeRequirementsVersionFile(await readFile(path.join(projectDir, 'docs/requirements/orders/v1.md'), 'utf8'), 1, 'orders')).not.toBeNull();

    // Update doc content and fail status on v2.
    failOp = 'status';
    const md2 = `${DRAFT_MD}\n## 补充\n新增章节。\n`;
    docRead.markdown = md2;
    const statusFail = await h.call('POST', '/api/projects/p1/requirements/orders/confirm', { mode: 'direct', expectedContentSha256: requirementsContentSha(md2) });
    expect(statusFail.status).toBe(200);
    expect(statusFail.body).toMatchObject({
      version: 2,
      outcome: 'confirmed',
      feishuWarning: { code: 'FEISHU_RATE_LIMITED', retryable: true, failedOps: ['status'] },
      status: {
        current: 2,
        feishu: { versions: [{ version: 2, nodeToken: 'wikcn_snap', docToken: 'doxcn_snap', url: null }] },
      },
    });
  });

  it('can confirm a paired local Feishu read without writing or snapshotting the remote document', async () => {
    let markdown=DRAFT_MD;
    const binding={spaceId:'sp_1',nodeToken:'wikcn_1',docToken:'doxcn_1',url:null,title:'订单审批'};
    const readLocalFeishu=vi.fn(async(project:string,reqId:string)=>{
      expect([project,reqId]).toEqual(['p1','orders']);
      return {doc:{...binding,revision:2,hasChild:false},revision:2,markdown,sections:[],statusBlockId:null,blockCount:3};
    });
    const h=await startHarness({multiUser:false, readLocalFeishu,respond:()=>{throw Error('Unexpected Hub call')}});
    const base='/api/projects/p1/requirements';
    await h.call('POST',base,{id:'orders',title:'订单审批',content:'local text'});
    await h.requirementsDoc.saveFeishuBinding({projectId:'p1',metadata:{},actor:null,workspace:null,reqId:'orders'},{...binding,versions:[]});
    expect((await h.call('GET',base+'/orders')).body.localConfirmationOnly).toBe(true);
    const read=await h.call('GET',base+'/orders/feishu/doc');
    expect(read.body).toMatchObject({markdown:DRAFT_MD,localConfirmationOnly:true});
    const payload={mode:'direct',expectedContentSha256:read.body.contentSha256};
    markdown+=' changed';
    expect((await h.call('POST',base+'/orders/confirm',payload)).status).toBe(409);
    markdown=DRAFT_MD;
    const result=await h.call('POST',base+'/orders/confirm',payload);
    expect(result.body).toMatchObject({version:1,outcome:'confirmed'});
    expect((await h.call('GET',base+'/orders/versions/1')).body.contentSha256).toEqual(payload.expectedContentSha256);
    expect(readLocalFeishu).toHaveBeenCalledTimes(3);
    expect(h.hubCalls).toEqual([]);
  });

  it('refuses local mode, insufficient project permissions, and non-user principals', async () => {
    const local = await startHarness({ multiUser: false, respond: () => ({ status: 200, body: {} }) });
    await local.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批', content: DRAFT_MD });
    expect((await local.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', {})).status).toBe(404);
    expect((await local.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', {})).body.error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    expect((await local.call('POST', '/api/projects/p1/requirements/orders/feishu/write', {})).body.error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    expect((await local.call('GET', '/api/projects/p1/requirements/orders/feishu/doc')).body.error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');
    // Confirming a non-Feishu requirement in local mode continues to work normally.
    const localDraft = await local.call('GET', '/api/projects/p1/requirements/orders');
    expect((await local.call('POST', '/api/projects/p1/requirements/orders/confirm', { mode: 'direct', expectedContentSha256: localDraft.body.contentSha256 })).status).toBe(200);
    // Confirming a Feishu-backed requirement in local mode is refused.
    await local.requirementsDoc.saveFeishuBinding(
      { projectId: 'p1', metadata: {}, actor: null, workspace: null, reqId: 'orders' },
      { spaceId: 'sp_1', nodeToken: 'wikcn_1', docToken: 'doxcn_1', url: null, title: '订单审批', versions: [] },
    );
    expect((await local.call('POST', '/api/projects/p1/requirements/orders/confirm', { mode: 'direct', expectedContentSha256: localDraft.body.contentSha256 })).body.error.code).toBe('NOT_AVAILABLE_IN_LOCAL_MODE');

    // Read-only member refused on preview/write, allowed on GET /doc (returns 404 unbound or doc).
    const reader = await startHarness({ projectRole: 'reader', respond: () => ({ status: 200, body: {} }) });
    expect((await reader.call('POST', '/api/projects/p1/requirements/main/feishu/preview', { markdown: DRAFT_MD })).status).toBe(403);
    expect((await reader.call('POST', '/api/projects/p1/requirements/main/feishu/write', { markdown: DRAFT_MD })).status).toBe(403);

    // Tool token / non-user principal refused with USER_PRINCIPAL_REQUIRED.
    const svcPrincipal = await startHarness({ signedIn: false, respond: () => ({ status: 200, body: {} }) });
    const denied = await svcPrincipal.call('POST', '/api/projects/p1/requirements/main/feishu/preview', { markdown: DRAFT_MD });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('USER_PRINCIPAL_REQUIRED');

    // Hub guard failure (FEISHU_WRITE_NOT_ALLOWED) passes details.reason through.
    const guardDenied = await startHarness({
      respond: (req) => {
        if (req.path === '/projects/p1/target') return { status: 200, body: { projectKey: 'p1', target: { spaceId: 'sp_1', parentNodeToken: 'nd_1', setAt: '2026-12-01T00:00:00Z' } } };
        return { status: 403, body: { error: 'feishu_write_not_allowed', reason: 'outside_allowlist' } };
      },
    });
    const allowErr = await guardDenied.call('POST', '/api/projects/p1/requirements/main/feishu/preview', { markdown: DRAFT_MD });
    expect(allowErr.status).toBe(403);
    expect(allowErr.body.error).toMatchObject({ code: 'FEISHU_WRITE_NOT_ALLOWED', details: { reason: 'outside_allowlist' } });
  });

  it('od doc req <reqId> feishu preview|write|doc --json and confirm feishuWarning CLI dual-track', async () => {
    const docRead: FeishuDocRead = {
      doc: { spaceId: 'sp_1', nodeToken: 'wikcn_cli', docToken: 'doxcn_cli', title: 'CLI Req', url: 'https://feishu.cn/wiki/wikcn_cli', revision: 2, hasChild: false },
      revision: 2,
      markdown: DRAFT_MD,
      sections: [{ key: 'blk_1', headingBlockId: 'blk_1', heading: '背景与目标', level: 2, fp: 'fp_1' }],
      statusBlockId: 'blk_st',
      blockCount: 3,
    };

    const h = await startHarness({
      respond: (req) => {
        if (req.method === 'GET' && req.path === '/projects/p1/target') {
          return { status: 200, body: { projectKey: 'p1', target: { spaceId: 'sp_1', parentNodeToken: 'nd_1', setAt: '2026-12-01T00:00:00Z' } } };
        }
        if (req.path === '/docs/create') {
          if (req.body?.dryRun) return { status: 200, body: { dryRun: true, plan: [{ action: 'create_node', spaceId: 'sp_1', parentNodeToken: 'nd_1', title: '订单审批' }] } };
          return { status: 200, body: { spaceId: 'sp_1', nodeToken: 'wikcn_cli', docToken: 'doxcn_cli', title: '订单审批', url: 'https://feishu.cn/wiki/wikcn_cli', revision: 1, hasChild: false } };
        }
        if (req.path === '/docs/write') {
          return { status: 200, body: { doc: docRead.doc, revision: 2, sections: docRead.sections, outcomes: [{ key: 'blk_1', heading: '背景与目标', action: 'inserted' }], conflicts: [], warnings: [], partial: false, error: null } };
        }
        if (req.path === '/docs/status') {
          if (req.body?.state === 'confirmed') return { status: 503, body: { error: 'feishu_unavailable' } };
          return { status: 200, body: { statusBlockId: 'blk_st', revision: 3 } };
        }
        if (req.path === '/docs/read') return { status: 200, body: docRead };
        if (req.path === '/docs/snapshot') return { status: 503, body: { error: 'feishu_unavailable' } };
        throw new Error(`unexpected ${req.path}`);
      },
    });

    await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批', content: DRAFT_MD });

    const runCli = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runRequirementsCli(args, {
        baseUrl: async () => h.baseUrl,
        env: {},
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        isTTY: false,
      });
      return { code, out: out.join(''), err: err.join('') };
    };

    const prev = await runCli(['orders', 'feishu', 'preview', '--project', 'p1', '--json']);
    expect(prev.code, prev.err).toBe(0);
    expect(JSON.parse(prev.out)).toMatchObject({ willCreateDoc: true });

    const wrote = await runCli(['orders', 'feishu', 'write', '--project', 'p1', '--json']);
    expect(wrote.code, wrote.err).toBe(0);
    expect(JSON.parse(wrote.out)).toMatchObject({ created: true, feishu: { nodeToken: 'wikcn_cli' } });

    const docRes = await runCli(['orders', 'feishu', 'doc', '--project', 'p1', '--json']);
    expect(docRes.code, docRes.err).toBe(0);
    expect(JSON.parse(docRes.out)).toMatchObject({ revision: 2, drift: { drifted: false } });

    const confirmed = await runCli(['orders', 'confirm', '--project', 'p1', '--yes', '--json']);
    expect(confirmed.code, confirmed.err).toBe(0);
    expect(JSON.parse(confirmed.out)).toMatchObject({
      version: 1,
      outcome: 'confirmed',
      feishuWarning: { code: 'FEISHU_UNAVAILABLE', retryable: true, failedOps: ['snapshot', 'status'] },
    });
  });

  it('detects wiped snapshot drift, rejects whitespace-only markdown on preview, and enforces 2 MiB body limit', async () => {
    const confirmedSections = parseRequirementSections(DRAFT_MD);
    const wipedChildRead: FeishuDocRead = {
      doc: { spaceId: 'sp_1', nodeToken: 'wikcn_snap', docToken: 'doxcn_snap', title: 'v1 已确认', url: null, revision: 2, hasChild: false },
      revision: 2,
      markdown: '**此版本已锁定，请勿在此编辑**\n\n',
      sections: [],
      statusBlockId: null,
      blockCount: 1,
    };
    const drift = computeSnapshotDrift(1, confirmedSections, { blk_1: 'fp_1' }, DRAFT_MD, wipedChildRead);
    expect(drift).toMatchObject({ version: 1, checked: true, missing: false, drifted: true });
    expect(drift.changedSections.length).toBeGreaterThan(0);

    const h = await startHarness({ respond: () => ({ status: 200, body: {} }) });
    await h.call('POST', '/api/projects/p1/requirements', { id: 'orders', title: '订单审批', content: DRAFT_MD });

    const blankRes = await h.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', { markdown: '   \n\t  ' });
    expect(blankRes.status).toBe(400);
    expect(blankRes.body.error.code).toBe('BAD_REQUEST');

    const oversizedRes = await h.call('POST', '/api/projects/p1/requirements/orders/feishu/preview', {
      markdown: 'a'.repeat(2 * 1024 * 1024 + 256),
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
