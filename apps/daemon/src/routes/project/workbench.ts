import { openPencilEndpoint } from '../../services/fig-prototype/editor.js';
import type { Express, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import {
  isDraftPrototypeData,
  requirementsContentSha,
  type FigSource,
  type FigSampleReport,
  isLocalizedTextDto,
  isValidRequirementId,
  isWorkbenchRequirementSectionDto,
  type ApiErrorCode,
  type DraftCheckpointCreateRequest,
  type DraftCheckpointRollbackRequest,
  type DraftCheckpointTrigger,
  type FeatureGroupCreateRequest,
  type FeatureGroupsBulkPutRequest,
  type FeatureGroupUpdateRequest,
  type JsonValue,
  type PinReplyCreateRequest,
  type ShareLinkCreateRequest,
  type WorkbenchMemoryCreateRequest,
  type WorkbenchPinCreateRequest,
  type WorkbenchPinUpdateRequest,
} from '@open-design/contracts';

import { projectCaptureRouteContext, type ProjectCaptureRouteAuthorityDeps } from '../spec-snapshots.js';
import { workspaceResourceContextFromRequest } from '../../collab/workspace-resource-mutation.js';
import { getConversation, insertConversation } from '../../db.js';
import { isGitLabBacked } from '../../projects.js';
import { NativeWorkspaceAuthorityError } from '../../services/native-workspace-authority.js';
import {
  RequirementsDocError,
  type RequirementsDocContext,
  type RequirementsDocService,
} from '../../services/requirements-doc/index.js';
import type { WorkbenchShareSnapshot } from '../../services/workbench-public-share.js';
import {
  createFeatureGroup,
  createRequirementCheckpoint,
  createShareLink,
  createWorkbenchMemory,
  createWorkbenchPin,
  createWorkbenchPinReply,
  deleteFeatureGroup,
  deleteShareLink,
  deleteWorkbenchMemory,
  deleteWorkbenchPin,
  getRequirementCheckpoint,
  getWorkbenchPin,
  listFeatureGroups,
  listRequirementCheckpoints,
  listShareLinks,
  listWorkbenchMemories,
  listWorkbenchPins,
  replaceFeatureGroups,
  updateFeatureGroup,
  updateWorkbenchPin,
} from '../../storage/workbench-store.js';

export interface RegisterProjectWorkbenchRoutesDeps extends ProjectCaptureRouteAuthorityDeps {
  requirementsDoc: RequirementsDocService;
  figFeishu?: (req: Request, res: Response) => import('../../services/requirements-doc/index.js').RequirementsFeishuDeps;
  multiUser: boolean;
  emitProjectEvent?: (projectId: string, payload: Record<string, unknown>) => unknown;
  callerDisplayName?: (req: Request) => string | null;
  callerUserId?: (req: Request) => string | null;
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
  captureShareSnapshot?: (
    context: RequirementsDocContext,
    project: { id: string; metadata?: Record<string, unknown> | null },
    access: 'team' | 'public',
    page?: string,
    lockedVersion?: number | null,
    documentOnly?: boolean,
  ) => Promise<WorkbenchShareSnapshot>;
}

const VALID_CHECKPOINT_TRIGGERS = new Set<DraftCheckpointTrigger>(['ai_chat', 'manual_edit', 'rollback', 'lock']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function registerProjectWorkbenchRoutes(app: Express, ctx: RegisterProjectWorkbenchRoutesDeps): void {
  const { authorize, contextFor } = projectCaptureRouteContext(ctx);
  const { sendApiError } = ctx.http;

  const failure = (res: Response, error: unknown) => {
    if (error instanceof RequirementsDocError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message }, ...error.extra });
      return;
    }
    if (error instanceof NativeWorkspaceAuthorityError) {
      return sendApiError(res, error.status, error.code, error.message);
    }
    const coded = error as { code?: unknown; status?: unknown; message?: unknown; details?: unknown; retryable?: unknown };
    if (coded?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || coded?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return sendApiError(res, 409, 'CONFLICT', 'id already exists');
    }
    if (typeof coded?.code === 'string' && typeof coded.status === 'number' && coded.status >= 400 && coded.status < 600) {
      return sendApiError(res, coded.status, coded.code as ApiErrorCode, typeof coded.message === 'string' ? coded.message : 'request refused', {
        ...(coded.details !== undefined ? { details: coded.details as JsonValue } : {}),
        ...(typeof coded.retryable === 'boolean' ? { retryable: coded.retryable } : {}),
      });
    }
    console.warn('[workbench] request failed:', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return sendApiError(res, 500, 'INTERNAL_ERROR', 'The workbench request could not be completed.');
  };

  type Project = { id: string; metadata?: Record<string, unknown> | null };
  type AccessMode = 'read' | 'writeFiles' | 'comment';

  const handle = (
    access: AccessMode,
    operation: (req: Request, res: Response, context: RequirementsDocContext, project: Project) => Promise<unknown>,
    opts: { reqScoped?: boolean } = {},
  ) => async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const reqId = opts.reqScoped ? String(req.params.reqId ?? '') : undefined;
    if (reqId !== undefined && !isValidRequirementId(reqId)) {
      return sendApiError(res, 400, 'REQ_INVALID_ID', 'invalid requirement id');
    }
    const project = ctx.projectStore.getProject(ctx.db, id) as Project | null;
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    try {
      const authOpts = access === 'read'
        ? { mode: 'read' as const, allowNavigationQuery: true }
        : { mode: 'write' as const, capability: access };
      const workspace = await authorize(req, res, id, authOpts);
      if (workspace === false) return;
      if (access === 'comment' && ctx.multiUser && (!workspace || !ctx.callerUserId?.(req))) {
        return sendApiError(res, 403, 'FORBIDDEN', 'Commenting requires a verified project member.');
      }
      if (project.metadata?.teamMirrorRevokedAt) {
        return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      }
      await ctx.awaitGitLabCloneReady?.(req, project);
      res.setHeader('Cache-Control', 'private, no-store');
      const context = contextFor(req, project, workspace) as RequirementsDocContext;
      return await operation(req, res, reqId !== undefined ? { ...context, reqId } : context, project);
    } catch (error) {
      return failure(res, error);
    }
  };

  // Project members work on separate GitLab lines. The author can save a FIG
  // before others have the source requirement on their own line.
  const figSource = async (context: RequirementsDocContext) => {
    try {
      return await ctx.requirementsDoc.feishuContext(context);
    } catch (error) {
      if (error instanceof RequirementsDocError && error.code === 'REQ_NOT_FOUND') return null;
      throw error;
    }
  };
  app.post('/api/projects/:id/fig-library/impact', handle('writeFiles', async (req,res,context) => {
    const { libraryImpact } = await import('../../services/fig-prototype/library-impact.js');
    return res.json(await libraryImpact(ctx.db,context.projectId,req.body));
  }));
  app.post('/api/projects/:id/fig-library/sync', handle('writeFiles', async (req,res,context) => {
    const { syncProjectLibrary } = await import('../../services/fig-prototype/library-impact.js');
    const author=ctx.callerDisplayName?.(req)??ctx.callerUserId?.(req);
    return res.json(await syncProjectLibrary(ctx.db,context.projectId,req.body,author));
  }));
  const figPath = '/api/projects/:id/requirements/:reqId/fig';
  app.get(figPath, handle('read', async (req, res, context) => {
    const { figStore } = await import('../../services/fig-prototype/store.js');
    const store = figStore(ctx.db, context.projectId, String(req.params.reqId), req.query.screen);
    res.set('Cache-Control','private, no-store');
    if (req.query.revision === undefined && req.query.sourceHash === undefined && req.query.screen === undefined) {
      const current = store.currentRevision();
      if (current && req.get('If-None-Match') === store.etag(current)) return res.status(304).end();
    }
    const document = await store.read(
      req.query.revision === undefined ? undefined : Number(req.query.revision),
      req.query.sourceHash,
    );
    const info = req.query.revision === undefined ? await figSource(context) : null;
    if (!document && !info) throw new RequirementsDocError('REQ_NOT_FOUND', 404, 'Requirement not found');
    if (document) res.set('ETag',store.etag(document.revision));
    return res.json({ document, linked: Boolean(info?.binding), editorUrl: openPencilEndpoint(),
      ...(req.query.sourceHash !== undefined ? { headRevision: store.currentRevision() ?? 0 } : {}) });
  }, { reqScoped: true }));

  const readFigSource = (
    req: Request, res: Response, context: RequirementsDocContext,
    info: Awaited<ReturnType<typeof figSource>>,
  ) => async (source: FigSource['source']) => {
      if (!info) throw new RequirementsDocError('REQ_NOT_FOUND', 404, 'Source not available on your line');
      if (source === 'confirmed') {
        // The team version can advance between these reads. Never use the working
        // copy or a live remote document in place of the confirmed contents.
        const { current } = await ctx.requirementsDoc.status(context);
        if (!current) throw new RequirementsDocError('REQ_DOC_CHANGED', 409, '请先锁定需求版本。');
        const snapshot = await ctx.requirementsDoc.version(context, current);
        if (snapshot.state !== 'current' || !snapshot.confirmed ||
            requirementsContentSha(snapshot.content) !== snapshot.contentSha256)
          throw new RequirementsDocError('REQ_DOC_CHANGED', 409, '已锁定需求发生变化，请刷新后重试。');
        return { title: info.title, markdown: snapshot.content };
      }
      if (source === 'draft') return { title: info.title, markdown: info.working ?? '' };
      if (info.binding && !ctx.multiUser && ctx.requirementsDoc.readLocalFeishu) {
        const {markdown} = await ctx.requirementsDoc.readLocalFeishu(context.projectId, String(req.params.reqId), info.binding, req.method === 'GET');
        return { title: info.title, markdown };
      }
      if (!info.binding || !ctx.figFeishu) throw new RequirementsDocError('BAD_REQUEST', 400, 'Feishu document is not connected');
      const remote = await ctx.figFeishu(req, res).readDoc(info.binding.nodeToken || info.binding.docToken);
      return { title: info.title, markdown: remote.markdown };
  };
  // A read-only preview uses exactly the same binding, user and normalization
  // as generation. Never copy a remote document into a local draft on read.
  app.get(figPath + '/source', handle('read', async (req, res, context) => {
    const source = req.query.source ?? 'feishu';
    if (source !== 'feishu' && source !== 'draft' && source !== 'confirmed')
      throw new RequirementsDocError('BAD_REQUEST', 400, 'Choose Feishu, draft or confirmed');
    const info = await figSource(context);
    const result = await readFigSource(req, res, context, info)(source);
    if (!result.markdown.trim() || result.markdown.length > 2_000_000)
      throw new RequirementsDocError('BAD_REQUEST', 422, '需求正文为空或超出长度限制，请检查来源。');
    return res.json({ ...result, source, digest: requirementsContentSha(result.markdown) } satisfies FigSource);
  }, { reqScoped: true }));

  for (const verb of ['get','post'] as const) {
    app[verb](figPath + '/groups', handle(verb==='get'?'read':'writeFiles',async(req,res,context)=>{
      res.set('Cache-Control','private, no-store');
      const source=req.query.source??'draft';
      if(source!=='confirmed' && source!=='draft' && source!=='feishu')
        throw new RequirementsDocError('BAD_REQUEST',400,'未知需求来源');
      const {markdown}=await readFigSource(req,res,context,await figSource(context))(source);
      if(!markdown.trim()||markdown.length>2_000_000)throw new RequirementsDocError('BAD_REQUEST',422,'请核对需求正文');
      const {groupStore}=await import('../../services/fig-prototype/groups.js');
      const store=groupStore(ctx.db,context.projectId,String(req.params.reqId),requirementsContentSha(markdown));
      try{return res.json(verb==='get'?store.read(markdown):store.save(markdown,req.body))}
      catch(error){throw new RequirementsDocError('BAD_REQUEST',409,error instanceof Error?error.message:'分组保存失败')}
    },{reqScoped:true}));
  }

  app.get(figPath + '/samples/toolbars', handle('read', async (req, res) => {
    res.set('Cache-Control','private, no-store');
    if (req.query.include !== undefined && req.query.include !== 'fig')
      throw new RequirementsDocError('BAD_REQUEST',400,'include 仅支持 fig');
    const {openSketchSource} = await import('../../services/fig-prototype/sketch-source.js');
    const {toolbarReport} = await import('../../services/fig-prototype/toolbar-samples.js');
    try {
      return res.json(await toolbarReport(await openSketchSource(),req.query.include==='fig'));
    } catch(error) {
      throw new RequirementsDocError('BAD_REQUEST',422,error instanceof Error?error.message:'无法核验工具栏样板');
    }
  },{reqScoped:true}));

  app.get(figPath + '/samples', handle('read', async (req, res, context) => {
    res.set('Cache-Control','private, no-store');
    const source = req.query.source ?? 'draft';
    if (source !== 'feishu' && source !== 'draft' && source !== 'confirmed')
      throw new RequirementsDocError('BAD_REQUEST',400,'Choose Feishu, draft or confirmed');
    const {title,markdown} = await readFigSource(req,res,context,await figSource(context))(source);
    if (!markdown.trim() || markdown.length > 2_000_000)
      throw new RequirementsDocError('BAD_REQUEST',422,'需求正文为空或超出长度限制，请检查来源。');
    const [{openSketchSource},{sampleInventory},{suggestSamples}] = await Promise.all([
      import('../../services/fig-prototype/sketch-source.js'),
      import('../../services/fig-prototype/sample-inventory.js'),
      import('../../services/fig-prototype/sample-fit.js'),
    ]);
    try {
      const sketch = await openSketchSource();
      const { samples } = await sampleInventory(sketch);
      return res.json({digest:requirementsContentSha(markdown),sourceDigest:sketch.sha256,
        samples,pages:suggestSamples(samples,markdown,title)} satisfies FigSampleReport);
    } catch(error) {
      throw new RequirementsDocError('BAD_REQUEST',422,error instanceof Error?error.message:'无法核验原稿样板');
    }
  }, {reqScoped:true}));

  app.get(figPath+'/diff',handle('read',async(req,res,context)=>{
    const {figStore}=await import('../../services/fig-prototype/store.js');
    const {diffFig}=await import('../../services/fig-prototype/diff.js');
    const store=figStore(ctx.db,context.projectId,String(req.params.reqId));
    const from=Number(req.query.from), to=Number(req.query.to);
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<=from)
      throw new RequirementsDocError('BAD_REQUEST',400,'请选择两个递增的 FIG 修订版本。');
    const before=await store.read(from), after=await store.read(to);
    if(!before||!after)throw new RequirementsDocError('REQ_NOT_FOUND',404,'FIG revision missing');
    return res.json(diffFig(before,after));
  },{reqScoped:true}));

  app.post(figPath, handle('writeFiles', async (req, res, context) => {
    const { figStore } = await import('../../services/fig-prototype/store.js');
    const info = await figSource(context);
    const sourceHash = req.query.sourceHash;
    if (sourceHash !== undefined && (typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(sourceHash) || req.query.screen !== undefined))
      throw new RequirementsDocError('BAD_REQUEST', 400, 'Invalid confirmed source');
    const document = await figStore(ctx.db, context.projectId, String(req.params.reqId), req.query.screen).save(
      req.body, readFigSource(req, res, context, info), ctx.callerDisplayName?.(req) ?? ctx.callerUserId?.(req),
      sourceHash === undefined ? undefined : async digest => {
        const status = await ctx.requirementsDoc.status(context);
        if (digest !== sourceHash || !status.versions.some(v =>
          v.version === status.current && v.state === 'current' && v.confirmed && v.contentSha256 === sourceHash))
          throw new RequirementsDocError('REQ_DOC_CHANGED', 409, '当前操作与锁定的需求版本不符，请刷新后重试。');
      },
    );
    return res.json({ document, linked: Boolean(info?.binding), editorUrl: openPencilEndpoint() });
  }, { reqScoped: true }));

  const deliveryRoute=figPath+'/deliveries';
  async function baselines(context:RequirementsDocContext){
    const {confirmedBaselines}=await import('../../services/fig-prototype/delivery.js');
    try {
      return confirmedBaselines((await ctx.requirementsDoc.status(context)).versions);
    } catch(error) {
      if(error instanceof RequirementsDocError&&error.code==='REQ_NOT_FOUND')return [];
      throw error;
    }
  }
  app.get(deliveryRoute,handle('read',async(req,res,context)=>{
    const {figDeliveries}=await import('../../services/fig-prototype/delivery.js');
    const deliveries=figDeliveries(ctx.db,context.projectId,String(req.params.reqId)).summaries();
    res.set('Cache-Control','private, no-store');
    return res.json({deliveries,confirmed:await baselines(context)} satisfies import('@open-design/contracts').FigDeliveries);
  },{reqScoped:true}));
  app.get(deliveryRoute+'/:deliveryId',handle('read',async(req,res,context)=>{
    const {figDeliveries}=await import('../../services/fig-prototype/delivery.js');
    if(req.query.include!==undefined&&req.query.include!=='fig')throw new RequirementsDocError('BAD_REQUEST',400,'Unknown delivery format');
    res.set('Cache-Control','private, no-store');
    return res.json(figDeliveries(ctx.db,context.projectId,String(req.params.reqId)).read(String(req.params.deliveryId),req.query.include==='fig'));
  },{reqScoped:true}));
  app.post(deliveryRoute,handle('writeFiles',async(req,res,context)=>{
    const {figDeliveries}=await import('../../services/fig-prototype/delivery.js');
    const summary=await figDeliveries(ctx.db,context.projectId,String(req.params.reqId)).freeze(
      req.body,()=>baselines(context),
      async source=>(await readFigSource(req,res,context,await figSource(context))(source)).markdown,
      ctx.callerDisplayName?.(req)??ctx.callerUserId?.(req),
    );
    return res.json(summary);
  },{reqScoped:true}));

  // ---- Feature Groups ----

  app.get('/api/projects/:id/feature-groups', handle('read', async (_req, res, context) => {
    return res.json({ groups: listFeatureGroups(ctx.db, context.projectId) });
  }));

  app.put('/api/projects/:id/feature-groups', handle('writeFiles', async (req, res, context) => {
    const body = (req.body ?? {}) as Partial<FeatureGroupsBulkPutRequest>;
    if (!Array.isArray(body.groups)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'groups array is required');
    }
    const groupIds = new Set<string>();
    const normalized: FeatureGroupsBulkPutRequest['groups'] = [];
    for (const g of body.groups) {
      if (!isPlainRecord(g) || typeof g.id !== 'string' || !g.id.trim() || !isLocalizedTextDto(g.name)
        || !(g.name.zh.trim() || g.name.en.trim()) || typeof g.order !== 'number' || !Number.isFinite(g.order)) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'each group requires id, name { zh, en }, and finite order');
      }
      const id = g.id.trim();
      if (groupIds.has(id)) return sendApiError(res, 409, 'CONFLICT', 'feature group id already exists');
      groupIds.add(id);
      normalized.push({ id, name: g.name, order: g.order });
    }
    const groups = replaceFeatureGroups(ctx.db, context.projectId, normalized);
    ctx.emitProjectEvent?.(context.projectId, { type: 'feature-groups-changed', projectId: context.projectId, at: Date.now() });
    return res.json({ groups });
  }));

  app.post('/api/projects/:id/feature-groups', handle('writeFiles', async (req, res, context) => {
    const body = (req.body ?? {}) as Partial<FeatureGroupCreateRequest>;
    if (!isLocalizedTextDto(body.name) || !(body.name.zh.trim() || body.name.en.trim())) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'a non-empty name { zh, en } is required');
    }
    if (body.id !== undefined && (typeof body.id !== 'string' || !body.id.trim())) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'id must be a non-empty string');
    }
    if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isFinite(body.order))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'order must be a finite number');
    }
    const group = createFeatureGroup(ctx.db, context.projectId, {
      ...(body.id !== undefined ? { id: body.id.trim() } : {}),
      name: body.name,
      ...(body.order !== undefined ? { order: body.order } : {}),
    });
    ctx.emitProjectEvent?.(context.projectId, { type: 'feature-groups-changed', projectId: context.projectId, at: Date.now() });
    return res.status(201).json({ group });
  }));

  app.patch('/api/projects/:id/feature-groups/:groupId', handle('writeFiles', async (req, res, context) => {
    const groupId = String(req.params.groupId ?? '').trim();
    if (!groupId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid groupId');
    const body = (req.body ?? {}) as Partial<FeatureGroupUpdateRequest>;
    if (body.name === undefined && body.order === undefined) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'nothing to change');
    }
    if (body.name !== undefined && (!isLocalizedTextDto(body.name) || !(body.name.zh.trim() || body.name.en.trim()))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'name must be a non-empty { zh, en }');
    }
    if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isFinite(body.order))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'order must be a finite number');
    }
    const group = updateFeatureGroup(ctx.db, context.projectId, groupId, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.order !== undefined ? { order: body.order } : {}),
    });
    if (!group) return sendApiError(res, 404, 'FEATURE_GROUP_NOT_FOUND', 'feature group not found');
    ctx.emitProjectEvent?.(context.projectId, { type: 'feature-groups-changed', projectId: context.projectId, at: Date.now() });
    return res.json({ group });
  }));

  app.delete('/api/projects/:id/feature-groups/:groupId', handle('writeFiles', async (req, res, context) => {
    const groupId = String(req.params.groupId ?? '').trim();
    if (!groupId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid groupId');
    const deleted = deleteFeatureGroup(ctx.db, context.projectId, groupId);
    if (!deleted) return sendApiError(res, 404, 'FEATURE_GROUP_NOT_FOUND', 'feature group not found');
    ctx.emitProjectEvent?.(context.projectId, { type: 'feature-groups-changed', projectId: context.projectId, at: Date.now() });
    return res.json({ ok: true });
  }));

  // Draft checkpoints contain a private working draft on multi-user daemons.
  const privateWorkbenchOwner = (context: RequirementsDocContext, res: Response) => {
    const ownerId = ctx.multiUser ? context.actor?.hubUserId ?? null : '';
    if (ownerId === null) sendApiError(res, 401, 'UNAUTHORIZED', 'Sign in to access personal workbench data.');
    return ownerId;
  };

  const requirementConversation = (create: boolean) => handle(create ? 'writeFiles' : 'read', async (req, res, context) => {
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    const reqId = context.reqId!;
    if (!(await ctx.requirementsDoc.exists(context, reqId))) {
      return sendApiError(res, 404, 'REQ_NOT_FOUND', 'Requirement not found.');
    }
    const identity = [context.actor?.hubUrl, ownerId, context.workspace?.workspaceId, context.projectId, reqId];
    const id = 'workbench-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 40);
    let conversation = getConversation(ctx.db, id);
    if (!conversation && create) {
      const now = Date.now();
      conversation = insertConversation(ctx.db, {
        id, projectId: context.projectId, title: `Workbench requirement · ${reqId}`, sessionMode: 'design',
        createdAt: now, updatedAt: now, ownerUserId: ownerId, ownerName: ctx.callerDisplayName?.(req),
      });
    }
    return res.json({ conversationId: conversation?.id ?? null });
  }, { reqScoped: true });

  app.get('/api/projects/:id/requirements/:reqId/assistant-conversation', requirementConversation(false));
  app.post('/api/projects/:id/requirements/:reqId/assistant-conversation', requirementConversation(true));

  app.get('/api/projects/:id/requirements/:reqId/checkpoints', handle('read', async (_req, res, context) => {
    const reqId = context.reqId!;
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    if (!(await ctx.requirementsDoc.exists(context, reqId))) {
      return sendApiError(res, 404, 'REQ_NOT_FOUND', `requirement ${reqId} does not exist`);
    }
    return res.json({ checkpoints: listRequirementCheckpoints(ctx.db, context.projectId, reqId, ownerId) });
  }, { reqScoped: true }));

  app.post('/api/projects/:id/requirements/:reqId/checkpoints', handle('writeFiles', async (req, res, context) => {
    const reqId = context.reqId!;
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    if (!(await ctx.requirementsDoc.exists(context, reqId))) {
      return sendApiError(res, 404, 'REQ_NOT_FOUND', `requirement ${reqId} does not exist`);
    }
    const body = (req.body ?? {}) as Partial<DraftCheckpointCreateRequest>;
    if (typeof body.label !== 'string' || !body.label.trim()) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'label is required');
    }
    if (!Array.isArray(body.sectionsSnapshot) || !body.sectionsSnapshot.every(isWorkbenchRequirementSectionDto)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'sectionsSnapshot must be an array of valid sections');
    }
    if (body.trigger !== undefined && !VALID_CHECKPOINT_TRIGGERS.has(body.trigger)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid checkpoint trigger');
    }
    if (body.prototypeDataSnapshot !== undefined && !isDraftPrototypeData(body.prototypeDataSnapshot)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'prototypeDataSnapshot must be a screen data map');
    }
    if (body.pinsSnapshot !== undefined && !Array.isArray(body.pinsSnapshot)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'pinsSnapshot must be an array');
    }
    if (body.draftMarkdown !== undefined && body.draftMarkdown !== null && typeof body.draftMarkdown !== 'string') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'draftMarkdown must be a string or null');
    }
    const checkpoint = createRequirementCheckpoint(ctx.db, context.projectId, reqId, ownerId, {
      label: body.label.trim(),
      ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
      ...(body.trigger !== undefined ? { trigger: body.trigger } : {}),
      sectionsSnapshot: body.sectionsSnapshot,
      ...(body.prototypeDataSnapshot !== undefined ? { prototypeDataSnapshot: body.prototypeDataSnapshot } : {}),
      pinsSnapshot: body.pinsSnapshot ?? listWorkbenchPins(ctx.db, context.projectId, { reqId }),
      ...(body.draftMarkdown !== undefined ? { draftMarkdown: body.draftMarkdown } : {}),
      ...(typeof body.feishuSynced === 'boolean' ? { feishuSynced: body.feishuSynced } : {}),
    });
    if (!ctx.multiUser) ctx.emitProjectEvent?.(context.projectId, {
      type: 'checkpoint-changed',
      projectId: context.projectId,
      reqId,
      checkpointId: checkpoint.id,
      action: 'created',
      at: Date.now(),
    });
    return res.status(201).json({ checkpoint });
  }, { reqScoped: true }));

  app.post('/api/projects/:id/requirements/:reqId/checkpoints/:checkpointId/rollback', handle('writeFiles', async (req, res, context) => {
    const reqId = context.reqId!;
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    const checkpointId = String(req.params.checkpointId ?? '').trim();
    if (!checkpointId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid checkpointId');
    if (!(await ctx.requirementsDoc.exists(context, reqId))) {
      return sendApiError(res, 404, 'REQ_NOT_FOUND', `requirement ${reqId} does not exist`);
    }
    const checkpoint = getRequirementCheckpoint(ctx.db, context.projectId, reqId, ownerId, checkpointId);
    if (!checkpoint) {
      return sendApiError(res, 404, 'WORKBENCH_CHECKPOINT_NOT_FOUND', 'checkpoint not found');
    }
    const input = (req.body ?? {}) as DraftCheckpointRollbackRequest;
    const status = await ctx.requirementsDoc.saveDraft(context, {
      ...(checkpoint.draftMarkdown !== undefined ? { content: checkpoint.draftMarkdown ?? '' } : {}),
      ...(input.expectedContentSha256 !== undefined ? { expectedContentSha256: input.expectedContentSha256 } : {}),
      sections: checkpoint.sectionsSnapshot,
      draftPrototypeData: checkpoint.prototypeDataSnapshot,
    });
    const rollbackCheckpoint = createRequirementCheckpoint(ctx.db, context.projectId, reqId, ownerId, {
      label: `Rollback: ${checkpoint.label}`,
      summary: `Rolled back to ${checkpoint.label}`,
      trigger: 'rollback',
      sectionsSnapshot: checkpoint.sectionsSnapshot,
      prototypeDataSnapshot: checkpoint.prototypeDataSnapshot,
      pinsSnapshot: checkpoint.pinsSnapshot,
      ...(checkpoint.draftMarkdown !== undefined ? { draftMarkdown: checkpoint.draftMarkdown } : {}),
      feishuSynced: checkpoint.feishuSynced,
      rolledBack: true,
    });
    if (!ctx.multiUser) ctx.emitProjectEvent?.(context.projectId, {
      type: 'checkpoint-changed',
      projectId: context.projectId,
      reqId,
      checkpointId: rollbackCheckpoint.id,
      action: 'rolled_back',
      at: Date.now(),
    });
    return res.json({ checkpoint, rollbackCheckpoint, status });
  }, { reqScoped: true }));

  app.get('/api/projects/:id/workbench-memories', handle('read', async (_req, res, context) => {
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    return res.json({ memories: listWorkbenchMemories(ctx.db, context.projectId, ownerId) });
  }));

  app.post('/api/projects/:id/workbench-memories', handle('writeFiles', async (req, res, context) => {
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    const body = (req.body ?? {}) as Partial<WorkbenchMemoryCreateRequest>;
    if (!isLocalizedTextDto(body.title) || !isLocalizedTextDto(body.description)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'Memory title and description are required.');
    }
    const title = { zh: body.title.zh.trim(), en: body.title.en.trim() };
    const description = { zh: body.description.zh.trim(), en: body.description.en.trim() };
    if (Object.values(title).some((text) => !text || text.length > 160)
      || Object.values(description).some((text) => !text || text.length > 4000)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'Use a title of up to 160 characters and a description of up to 4000 characters.');
    }
    const memory = createWorkbenchMemory(ctx.db, context.projectId, ownerId, { title, description });
    return res.status(201).json({ memory });
  }));

  app.delete('/api/projects/:id/workbench-memories/:memoryId', handle('writeFiles', async (req, res, context) => {
    const ownerId = privateWorkbenchOwner(context, res);
    if (ownerId === null) return;
    const memoryId = String(req.params.memoryId ?? '');
    if (!deleteWorkbenchMemory(ctx.db, context.projectId, ownerId, memoryId)) {
      return sendApiError(res, 404, 'NOT_FOUND', 'Project memory not found.');
    }
    return res.json({ ok: true });
  }));

  // ---- Pins & Reply Threads ----

  const authorizePinEdit = (req: Request, res: Response, pin: { projectId: string; authorMemberId?: string }) => {
    if (!ctx.multiUser || (pin.authorMemberId && pin.authorMemberId === ctx.callerUserId?.(req))) {
      return true;
    }
    return authorize(req, res, pin.projectId, { mode: 'write', capability: 'rename' });
  };

  app.get('/api/projects/:id/pins', handle('read', async (req, res, context) => {
    const reqId = typeof req.query.reqId === 'string' && req.query.reqId.trim() ? req.query.reqId.trim() : undefined;
    const screenId = typeof req.query.screenId === 'string' && req.query.screenId.trim() ? req.query.screenId.trim() : undefined;
    if (reqId !== undefined && !isValidRequirementId(reqId)) {
      return sendApiError(res, 400, 'REQ_INVALID_ID', 'invalid reqId query parameter');
    }
    return res.json({
      pins: listWorkbenchPins(ctx.db, context.projectId, {
        ...(reqId ? { reqId } : {}),
        ...(screenId ? { screenId } : {}),
      }),
    });
  }));

  app.post('/api/projects/:id/pins', handle('comment', async (req, res, context) => {
    const body = (req.body ?? {}) as Partial<WorkbenchPinCreateRequest>;
    if (!isValidRequirementId(body.reqId)) {
      return sendApiError(res, 400, 'REQ_INVALID_ID', 'valid reqId is required');
    }
    if (typeof body.screenId !== 'string' || !body.screenId.trim()) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'screenId is required');
    }
    if (typeof body.layerLabel !== 'string' && !isLocalizedTextDto(body.layerLabel)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'layerLabel is required');
    }
    if (body.id !== undefined && (typeof body.id !== 'string' || !body.id.trim())) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'id must be a non-empty string');
    }
    if (body.layerId !== undefined && typeof body.layerId !== 'string') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'layerId must be a string');
    }
    if ((body.groupName !== undefined && !isLocalizedTextDto(body.groupName))
      || (body.screenName !== undefined && !isLocalizedTextDto(body.screenName))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'groupName and screenName must be localized text');
    }
    if (body.uiState !== undefined && typeof body.uiState !== 'string' && !isPlainRecord(body.uiState)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'uiState must be a string or object');
    }
    if (!isPercent(body.xPct) || !isPercent(body.yPct)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'xPct and yPct must be between 0 and 100');
    }
    if (typeof body.body !== 'string' || !body.body.trim()) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'body is required');
    }
    const figPin = /^fig\/([1-9]\d*)\/(.+)$/u.exec(body.screenId.trim());
    if (figPin) {
      const { figStore } = await import('../../services/fig-prototype/store.js');
      const version = await figStore(ctx.db, context.projectId, body.reqId).read(Number(figPin[1]));
      const frame = version?.screens.find(screen => screen.id === figPin[2]);
      if (!frame || (body.layerId && body.layerId !== frame.id && !frame.elements.some(e => e.id === body.layerId))) {
        return sendApiError(res, 404, 'REQ_NOT_FOUND', 'FIG comment target not found');
      }
    } else if (!(await ctx.requirementsDoc.exists(context, body.reqId))) {
      return sendApiError(res, 404, 'REQ_NOT_FOUND', 'requirement not found');
    }
    const localAuthor = typeof body.author === 'string' && body.author.trim() ? body.author.trim() : 'Local user';
    const author = ctx.callerDisplayName?.(req) ?? (ctx.multiUser ? 'Project member' : localAuthor);
    const authorMemberId = ctx.callerUserId?.(req) ?? null;
    const pin = createWorkbenchPin(ctx.db, context.projectId, {
      ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
      reqId: body.reqId,
      screenId: body.screenId.trim(),
      ...(typeof body.layerId === 'string' ? { layerId: body.layerId } : {}),
      layerLabel: body.layerLabel,
      ...(body.groupName && isLocalizedTextDto(body.groupName) ? { groupName: body.groupName } : {}),
      ...(body.screenName && isLocalizedTextDto(body.screenName) ? { screenName: body.screenName } : {}),
      ...(body.uiState !== undefined ? { uiState: body.uiState } : {}),
      xPct: body.xPct,
      yPct: body.yPct,
      body: body.body,
      author,
      authorMemberId,
    });
    ctx.emitProjectEvent?.(context.projectId, {
      type: 'pin-changed',
      projectId: context.projectId,
      reqId: pin.reqId,
      screenId: pin.screenId,
      pinId: pin.id,
      action: 'created',
      at: Date.now(),
    });
    return res.status(201).json({ pin });
  }));

  app.patch('/api/projects/:id/pins/:pinId', handle('comment', async (req, res, context) => {
    const pinId = String(req.params.pinId ?? '').trim();
    if (!pinId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid pinId');
    const body = (req.body ?? {}) as Partial<WorkbenchPinUpdateRequest>;
    const editsContent = body.body !== undefined
      || body.xPct !== undefined
      || body.yPct !== undefined
      || body.layerId !== undefined
      || body.layerLabel !== undefined
      || body.uiState !== undefined;
    if (body.resolved === undefined && !editsContent) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'nothing to change');
    }
    if (body.resolved !== undefined && typeof body.resolved !== 'boolean') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'resolved must be a boolean');
    }
    if (body.body !== undefined && (typeof body.body !== 'string' || !body.body.trim())) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'body must be a non-empty string');
    }
    if (body.xPct !== undefined && !isPercent(body.xPct)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'xPct must be between 0 and 100');
    }
    if (body.yPct !== undefined && !isPercent(body.yPct)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'yPct must be between 0 and 100');
    }
    if (body.layerId !== undefined && typeof body.layerId !== 'string') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'layerId must be a string');
    }
    if (body.layerLabel !== undefined && typeof body.layerLabel !== 'string' && !isLocalizedTextDto(body.layerLabel)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'layerLabel must be a string or localized text');
    }
    if (body.uiState !== undefined && typeof body.uiState !== 'string' && !isPlainRecord(body.uiState)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'uiState must be a string or object');
    }
    if (editsContent && ctx.multiUser) {
      const existing = getWorkbenchPin(ctx.db, context.projectId, pinId);
      if (!existing) return sendApiError(res, 404, 'WORKBENCH_PIN_NOT_FOUND', 'pin not found');
      if (await authorizePinEdit(req, res, existing) === false) return;
    }
    const pin = updateWorkbenchPin(ctx.db, context.projectId, pinId, body);
    if (!pin) return sendApiError(res, 404, 'WORKBENCH_PIN_NOT_FOUND', 'pin not found');
    ctx.emitProjectEvent?.(context.projectId, {
      type: 'pin-changed',
      projectId: context.projectId,
      reqId: pin.reqId,
      screenId: pin.screenId,
      pinId: pin.id,
      action: 'updated',
      at: Date.now(),
    });
    return res.json({ pin });
  }));

  app.post('/api/projects/:id/pins/:pinId/replies', handle('comment', async (req, res, context) => {
    const pinId = String(req.params.pinId ?? '').trim();
    if (!pinId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid pinId');
    const body = (req.body ?? {}) as Partial<PinReplyCreateRequest>;
    if (typeof body.body !== 'string' || !body.body.trim()) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'body is required');
    }
    const localAuthor = typeof body.author === 'string' && body.author.trim() ? body.author.trim() : 'Local user';
    const author = ctx.callerDisplayName?.(req) ?? (ctx.multiUser ? 'Project member' : localAuthor);
    const authorMemberId = ctx.callerUserId?.(req) ?? null;
    const result = createWorkbenchPinReply(ctx.db, context.projectId, pinId, {
      body: body.body,
      author,
      authorMemberId,
    });
    if (!result) return sendApiError(res, 404, 'WORKBENCH_PIN_NOT_FOUND', 'pin not found');
    ctx.emitProjectEvent?.(context.projectId, {
      type: 'pin-changed',
      projectId: context.projectId,
      reqId: result.pin.reqId,
      screenId: result.pin.screenId,
      pinId: result.pin.id,
      action: 'replied',
      at: Date.now(),
    });
    return res.status(201).json(result);
  }));

  app.delete('/api/projects/:id/pins/:pinId', handle('comment', async (req, res, context) => {
    const pinId = String(req.params.pinId ?? '').trim();
    if (!pinId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid pinId');
    const existing = getWorkbenchPin(ctx.db, context.projectId, pinId);
    if (!existing) return sendApiError(res, 404, 'WORKBENCH_PIN_NOT_FOUND', 'pin not found');
    if (await authorizePinEdit(req, res, existing) === false) return;
    deleteWorkbenchPin(ctx.db, context.projectId, pinId);
    ctx.emitProjectEvent?.(context.projectId, {
      type: 'pin-changed',
      projectId: context.projectId,
      reqId: existing.reqId,
      screenId: existing.screenId,
      pinId,
      action: 'deleted',
      at: Date.now(),
    });
    return res.json({ ok: true });
  }));

  // ---- Share Links ----

  app.get('/api/projects/:id/share-links', handle('read', async (_req, res, context) => {
    return res.json({ shareLinks: listShareLinks(ctx.db, context.projectId) });
  }));

  app.post('/api/projects/:id/share-links', handle('writeFiles', async (req, res, context, project) => {
    const body = (req.body ?? {}) as Partial<ShareLinkCreateRequest>;
    if (body.access !== 'team' && body.access !== 'public') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'access must be team or public');
    }
    if ((body.reqId !== undefined || body.access === 'public') && !isValidRequirementId(body.reqId)) {
      return sendApiError(res, 400, 'REQ_INVALID_ID', 'valid reqId is required for a requirement or public link');
    }
    if ((body.publishPreview !== undefined && typeof body.publishPreview !== 'boolean')
      || (body.publishPreview === true && body.access !== 'public')) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'publishPreview is available on public links');
    }
    if (body.documentOnly !== undefined && (typeof body.documentOnly !== 'boolean' || (body.documentOnly &&
        (!body.reqId || body.fig || body.screenId !== undefined ||
          (body.access === 'public' && !body.publishPreview && body.versionMode !== 'locked'))))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'Choose a requirement without a prototype.');
    }
    if (body.versionMode !== undefined && body.versionMode !== 'latest' && body.versionMode !== 'locked') {
      return sendApiError(res, 400, 'BAD_REQUEST', 'versionMode must be latest or locked');
    }
    if (body.lockedVersion !== undefined && body.lockedVersion !== null) {
      if (typeof body.lockedVersion !== 'number' || !Number.isInteger(body.lockedVersion) || body.lockedVersion <= 0) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'lockedVersion must be a positive integer');
      }
      if (!body.reqId) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'lockedVersion requires reqId');
      }
      if (body.versionMode === 'latest') {
        return sendApiError(res, 400, 'BAD_REQUEST', 'lockedVersion cannot be set when versionMode is latest');
      }
    }
    if (body.screenId !== undefined && (typeof body.screenId !== 'string' || (!body.reqId && !body.screenId.trim()))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'screenId must name a prototype page');
    }
    if (body.ttlHours !== undefined && (typeof body.ttlHours !== 'number' || !Number.isFinite(body.ttlHours) || body.ttlHours <= 0)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'ttlHours must be a positive number');
    }
    if (body.expiresAt !== undefined) {
      if (typeof body.expiresAt !== 'string' || !Number.isFinite(Date.parse(body.expiresAt))) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'expiresAt must be a valid ISO timestamp');
      }
    }
    if (body.reqId !== undefined && !(await ctx.requirementsDoc.exists(context, body.reqId))) {
      return sendApiError(res, 404, 'REQ_NOT_FOUND', 'requirement not found');
    }
    if (body.fig === true) {
      const workspace = workspaceResourceContextFromRequest(req);
      if (ctx.multiUser && (req.principal?.kind !== 'user' || !workspace || workspace === 'missing' || !workspace.canShareProjects)) {
        return sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'Project sharing permission required');
      }
      if (!body.reqId || body.publishPreview || (body.access === 'public' && body.versionMode !== 'locked') ||
          (body.expiresAt && Date.parse(body.expiresAt) <= Date.now())) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'Choose a requirement and lock public FIG links to a version');
      }
      const { figStore } = await import('../../services/fig-prototype/store.js');
      const doc = await figStore(ctx.db, context.projectId, body.reqId).read(body.lockedVersion ?? undefined);
      if (!doc || (body.screenId !== undefined && !doc.screens.some(s => s.id === body.screenId)))
        return sendApiError(res, 404, 'FILE_NOT_FOUND', 'FIG page unavailable');
      const locked = body.versionMode !== 'latest';
      const shareLink = createShareLink(ctx.db, context.projectId, {
        fig: true, reqId: body.reqId, access: body.access, versionMode: locked ? 'locked' : 'latest',
        ...(locked ? { lockedVersion: doc.revision } : {}),
        ...(body.screenId ? { screenId: body.screenId } : {}),
        ...(body.ttlHours ? { ttlHours: body.ttlHours } : {}),
        ...(body.expiresAt ? { expiresAt: body.expiresAt } : {}),
        createdBy: ctx.callerUserId?.(req) ?? null,
      });
      return res.status(201).json({ shareLink });
    }
    const explicitLatest = body.versionMode === 'latest';
    const explicitLocked = body.versionMode === 'locked';
    const wantsPublicPreview = body.access === 'public' && (body.publishPreview === true || explicitLocked);
    let snapshot: WorkbenchShareSnapshot | undefined;
    if (wantsPublicPreview) {
      const workspace = workspaceResourceContextFromRequest(req);
      if (ctx.multiUser && (req.principal?.kind !== 'user' || !workspace || workspace === 'missing' || !workspace.canShareProjects)) {
        return sendApiError(res, 403, 'WORKSPACE_PROJECT_PERMISSION_DENIED', 'publishing a preview requires project sharing permission');
      }
      if (body.expiresAt !== undefined && Date.parse(body.expiresAt) <= Date.now()) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'a published preview must expire in the future');
      }
    }
    const shareSavedTeamContent = body.access === 'team' && ctx.multiUser && isGitLabBacked(project.metadata);
    const shouldCaptureSnapshot = explicitLocked
      ? true
      : explicitLatest
        ? false
        : Boolean(body.publishPreview || shareSavedTeamContent || !body.reqId);
    const livePublicPreview = body.access === 'public' && explicitLatest && body.publishPreview === true;
    const captureContext = { ...context, ...(body.reqId ? { reqId: body.reqId } : {}) };
    if (shouldCaptureSnapshot) {
      if (!ctx.captureShareSnapshot) {
        return sendApiError(res, 503, 'HISTORY_UNAVAILABLE', 'saved project versions are unavailable');
      }
      snapshot = await ctx.captureShareSnapshot(
        captureContext,
        project,
        body.access,
        body.screenId || undefined,
        body.lockedVersion ?? null,
        body.documentOnly,
      );
    } else if (livePublicPreview) {
      if (!ctx.captureShareSnapshot) {
        return sendApiError(res, 503, 'HISTORY_UNAVAILABLE', 'saved project versions are unavailable');
      }
      await ctx.captureShareSnapshot(captureContext, project, 'public', body.screenId || undefined, null, body.documentOnly);
    }
    const shareLink = createShareLink(ctx.db, context.projectId, {
      ...(body.reqId ? { reqId: body.reqId } : {}),
      ...(body.screenId ? { screenId: body.screenId } : {}),
      access: body.access,
      ...(body.versionMode ? { versionMode: body.versionMode } : {}),
      ...(body.lockedVersion !== undefined ? { lockedVersion: body.lockedVersion } : {}),
      ...(livePublicPreview ? { livePreview: true } : {}),
      ...(body.documentOnly ? { documentOnly: true } : {}),
      ...(body.ttlHours !== undefined ? { ttlHours: body.ttlHours } : {}),
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
      ...(snapshot ? { snapshot } : {}),
      createdBy: ctx.callerUserId?.(req) ?? ctx.callerDisplayName?.(req) ?? null,
    });
    ctx.emitProjectEvent?.(context.projectId, {
      type: 'share-link-changed',
      projectId: context.projectId,
      shareLinkId: shareLink.id,
      action: 'created',
      at: Date.now(),
    });
    return res.status(201).json({ shareLink });
  }));

  app.delete('/api/projects/:id/share-links/:linkId', handle('writeFiles', async (req, res, context) => {
    const linkId = String(req.params.linkId ?? '').trim();
    if (!linkId) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid linkId');
    const deleted = deleteShareLink(ctx.db, context.projectId, linkId);
    if (!deleted) return sendApiError(res, 404, 'SHARE_LINK_NOT_FOUND', 'share link not found');
    ctx.emitProjectEvent?.(context.projectId, {
      type: 'share-link-changed',
      projectId: context.projectId,
      shareLinkId: linkId,
      action: 'deleted',
      at: Date.now(),
    });
    return res.json({ ok: true });
  }));
}
