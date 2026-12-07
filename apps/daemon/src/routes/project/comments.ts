import type { Express, Request } from 'express';
import { requestPrincipal } from '../../auth/principal.js';
import { mayReadWorkbenchConversation } from '../../services/workbench-conversation-scope.js';
import type {
  AnnotationSummaryResponse,
  PreviewComment,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { projectKindFromMetadataToTrackingOrLegacyDefault } from '@open-design/contracts/analytics';
import type { RouteDeps } from '../../server-context.js';
import type { BoundWorkspaceResourceMutationGate } from '../../collab/workspace-resource-mutation.js';
import { getProject, getProjectPreviewComment as readProjectPreviewComment, isProjectCommentAnchorConversationId, normalizePreviewCommentRef } from '../../db.js';
import type { AuthorizeProjectRequest } from '../../collab/project-request-authority.js';
import {
  ANNOTATION_STATUS_FILTERS,
  DAEMON_OWNED_PREVIEW_COMMENT_STATUSES,
  annotationMatchesStatusFilter,
  type AnnotationStatusFilter,
} from '@open-design/contracts';
import {
  annotationDetail,
  annotationIdsForRun,
  annotationIdsForVersion,
  annotationSummary,
  reviewAnnotation,
  withAnnotationLifecycle,
  type AnnotationReviewAction,
} from '../../services/annotations/lifecycle.js';

export type ProjectCommentWorkspaceContextResolution =
  | { ok: true; context: WorkspaceCollabContext | null }
  | {
      ok: false;
      status: 400 | 401 | 403 | 503;
      code: string;
      message: string;
      retryable?: true;
    };

export interface RegisterProjectCommentRoutesDeps extends RouteDeps<'db' | 'projectStore' | 'conversations'> {
  /** Optional in focused CRUD fixtures; production supplies request-scoped analytics. */
  telemetry?: RouteDeps<'telemetry'>['telemetry'];
  /**
   * Gate POST (create/edit)/PATCH status/DELETE on the caller's WORKSPACE
   * identity, before the author-identity logic below ever runs (spec 04 §10
   * fix #4/#6 — recvqbklNGDqYY: a comment had zero `enforceWorkspace*`
   * coverage, the one fully-unguarded write path among the four resource
   * types). A comment has no workspace binding of its own, so this borrows
   * the PARENT PROJECT's binding via `getWorkspaceProject`/
   * `getWorkspaceProjectByProjectId` (both already available on
   * `ctx.projectStore`) — the same instance `routes/project/index.ts` built
   * for its own project routes (cross-check against the daemon's own
   * last-known membership included), threaded down through
   * `registerProjectConversationRoutes` rather than re-derived here.
   *
   * Optional, and a no-op when omitted, so fixtures that only exercise
   * comment CRUD semantics (most of this file's existing tests, which use
   * plain non-workspace-bound projects) keep compiling and behaving exactly
   * as before — an unbound project's comments were never gated either way,
   * since `enforceWorkspaceResourceMutation` itself passes a `row === null`
   * lookup straight through regardless of ctx.
   */
  enforceWorkspaceProjectMutation?: BoundWorkspaceResourceMutationGate;
  /** Paired with `enforceWorkspaceProjectMutation` above — see that field. */
  sendApiError?: (res: any, status: number, code: string, message: string) => unknown;
  /**
   * Resolve and authorize the PERSISTED project's Workspace scope. Production
   * wiring verifies request headers against the membership directory and then
   * checks that the resulting workspace id matches the project's binding.
   * Directory failure is returned as a typed error and must fail closed before
   * any local mutation or relay call.
   */
  resolveWorkspaceContext?: (
    req: Request,
    projectId: string,
  ) => Promise<ProjectCommentWorkspaceContextResolution>;
  /**
   * Bounded successful authority lease for pure comment-list reads. Production
   * uses the same cached verifier as other project GET routes. Comment
   * mutations continue to use `resolveWorkspaceContext` above, which is fresh
   * and fail-closed on every write.
   */
  resolveReadWorkspaceContext?: (
    req: Request,
    projectId: string,
  ) => Promise<ProjectCommentWorkspaceContextResolution>;
  /**
   * Fresh cloud authority used only before pulling remote comment state. Local
   * list/create/edit/delete paths use the persisted project binding and must
   * remain available while the membership directory is offline.
   */
  resolveFreshWorkspaceContext?: (
    req: Request,
    projectId: string,
  ) => Promise<ProjectCommentWorkspaceContextResolution>;
  /**
   * Resolve the CURRENT caller's workspaceMemberId from the request identity
   * (workspace context). Server-authoritative — used both to stamp the author on
   * a new/edited comment and to gate status/delete on the caller's identity.
   * Optional: off-team it returns undefined and comments are stored without an
   * author and no permission gating applies.
   */
  resolveAuthorMemberId?: (authorization: string | undefined) => Promise<string | undefined>;
  /**
   * Resolve a shared project's OWNER workspaceMemberId (server-authoritative,
   * from the team hub). Used to let the project owner delete / send-to-agent on
   * another member's comment. Null off-team / when the project is not shared.
   */
  resolveProjectOwnerMemberId?: (
    projectId: string,
    context?: WorkspaceCollabContext | null,
  ) => Promise<string | null>;
  /**
   * Server-authoritative shared-project test. Legacy comments without an
   * author remain mutable in personal/unshared projects, but in a shared
   * project they are owner-only. Resolution failure must deny rather than
   * degrading open.
   */
  isSharedProject?: (
    projectId: string,
    context?: WorkspaceCollabContext | null,
  ) => Promise<boolean>;
  /**
   * Fired after a comment is created OR edited (body upsert), so the native-hub
   * service can push it to the cross-daemon relay (best-effort — a push failure
   * must not fail the local save). No-op off-team / when the Native Hub is
   * unconfigured.
   */
  onCommentCreated?: (
    comment: PreviewComment,
    context: WorkspaceCollabContext | null,
  ) => boolean | void;
  /**
   * Fired after a comment's status changes (the send-to-agent lifecycle), so the
   * new status propagates to other members. Best-effort.
   */
  onCommentUpdated?: (
    comment: PreviewComment,
    context: WorkspaceCollabContext | null,
  ) => boolean | void;
  /**
   * Fired after a comment is deleted, with the comment as it last existed, so a
   * tombstone can be pushed to the relay. Best-effort.
   */
  onCommentDeleted?: (
    comment: PreviewComment,
    context: WorkspaceCollabContext | null,
  ) => boolean | void;
  /**
   * Fired when the comment list is read. The hub push channel marks closed
   * projects comment-dirty instead of pulling eagerly; the first read after
   * opening consumes that mark and awaits an immediate cloud pull before the
   * list is serialized, so an opened project catches up in its first response
   * instead of requiring a second read after the next poll tick.
   */
  onCommentsRead?: (
    projectId: string,
    context: WorkspaceCollabContext | null,
    resolveFreshWorkspaceContext: () => Promise<ProjectCommentWorkspaceContextResolution>,
  ) => Promise<void> | void;
  /**
   * F14e K5: the requester's current work line (short ref) on a GitLab-backed
   * project, or null. Stamped on a new comment that names no line; absent/null
   * → single-user or non-GitLab creates store no line. Reads never filter by
   * it (B10 — see `commentRefFilter`).
   */
  currentRefFor?: (req: Request, projectId: string) => string | null;
  /** Project read/write authority for the project-scoped annotation routes (absent in fixtures). */
  authorizeProjectRequest?: AuthorizeProjectRequest;
  /**
   * Annotation lifecycle: may this caller verify / reopen ANOTHER member's
   * annotation? Developer+ on a GitLab team project; true where no GitLab role
   * applies (any identified member, today's resolve rule). Absent → true.
   */
  mayReviewOthersAnnotations?: (req: Request, projectId: string) => Promise<boolean>;
  /** The caller's display name for annotation history entries. */
  callerDisplayName?: (req: Request) => string | null;
  /** The caller's hub user id (multi-user), for annotation history entries. */
  callerUserId?: (req: Request) => string | null;
  /**
   * Filled by these routes with THE per-request annotation summary reader
   * (`GET /annotations/summary` minus the authorization it assumes): same
   * workspace resolution, ref filter and anchor-conversation exclusion. The
   * project outline reads its page chips through it, so both always agree.
   */
  annotationSummaryReader?: { current: AnnotationSummaryForRequest | null };
}

/** Per-page annotation counts exactly as the requester's `/annotations/summary` would answer; null when the workspace cannot be resolved. */
export type AnnotationSummaryForRequest = (req: Request, projectId: string) => Promise<AnnotationSummaryResponse | null>;

export function registerProjectCommentRoutes(app: Express, ctx: RegisterProjectCommentRoutesDeps): void {
  const { db } = ctx;
  /**
   * B10: a comment list is the whole team's discussion of the file, so with no
   * `?ref=` it spans every work line (each row carries its own `ref`). `?ref=<line>`
   * is an explicit filter to one line and `?ref=` (empty) to the legacy rows.
   * The requester's current line is never an implicit filter: it would hide a
   * teammate's comment from everyone not standing on that teammate's line.
   */
  const commentRefFilter = (req: Request): { ref?: string | null } => {
    const raw = req.query.ref;
    if (typeof raw === 'string') return { ref: raw === '' ? null : normalizePreviewCommentRef(raw) };
    return {};
  };
  const { updateProject, getWorkspaceProject, getWorkspaceProjectByProjectId } = ctx.projectStore;
  const {
    getConversation,
    listPreviewComments,
    listProjectPreviewComments,
    upsertPreviewComment,
    getPreviewComment,
    getProjectPreviewComment,
    updatePreviewCommentAnchor,
    deletePreviewComment,
    reorderPreviewComment,
  } = ctx.conversations;
  const getRoutableConversation = (req: Request, projectId: string, conversationId: string) => {
    if (isProjectCommentAnchorConversationId(conversationId)) return null;
    const conversation = getConversation(db, conversationId);
    const principal = requestPrincipal(req);
    const requesterId = principal.kind === 'user' ? principal.hubUserId : null;
    return conversation?.projectId === projectId && mayReadWorkbenchConversation(conversation, requesterId) ? conversation : null;
  };

  function commentsAreProjectScoped(
    projectId: string,
    context: WorkspaceCollabContext | null,
  ): boolean {
    if (typeof getWorkspaceProjectByProjectId !== 'function') return false;
    const binding = getWorkspaceProjectByProjectId(db, projectId) as {
      workspaceId?: string;
      visibility?: string;
      resourceState?: string;
    } | undefined;
    if (
      !binding
      || binding.visibility !== 'team'
      || binding.resourceState === 'deleted'
    ) {
      return false;
    }
    if ((ctx.resolveReadWorkspaceContext || ctx.resolveWorkspaceContext) && !context) {
      return false;
    }
    // The null case preserves narrow local fixtures that deliberately omit
    // Workspace auth; production requires an exact context match.
    return !context || binding.workspaceId === context.workspaceId;
  }

  function getRequestPreviewComment(
    projectId: string,
    conversationId: string,
    commentId: string,
    context: WorkspaceCollabContext | null,
  ): PreviewComment | null {
    return (commentsAreProjectScoped(projectId, context)
      && typeof getProjectPreviewComment === 'function'
      ? getProjectPreviewComment(db, projectId, commentId)
      : getPreviewComment(db, projectId, conversationId, commentId)) as PreviewComment | null;
  }

  /**
   * Workspace-identity gate for a comment mutation, borrowing the PARENT
   * PROJECT's binding (see `enforceWorkspaceProjectMutation` on
   * `RegisterProjectCommentRoutesDeps` above). Writes the 401/403 response
   * itself and returns false when denied — callers return immediately on
   * `false` without running their own author-identity logic. A no-op (always
   * allows) when the gate wasn't wired up, matching how an unbound project's
   * comments behaved before this fix existed either way.
   */
  async function enforceCommentWorkspaceMutation(
    req: Request,
    res: any,
    projectId: string,
  ): Promise<boolean> {
    if (!ctx.enforceWorkspaceProjectMutation || !ctx.sendApiError) return true;
    return ctx.enforceWorkspaceProjectMutation(
      req,
      res,
      ctx.sendApiError,
      getWorkspaceProject,
      getWorkspaceProjectByProjectId,
      db,
      projectId,
      // NOT `writeFiles`: a comment is not an artifact edit. Sharing a
      // project into the team grants every active member comment standing
      // (the read-only banner promises "view and comment"), so this gate
      // checks the wider `comment` capability; author-level rules
      // (`callerMayMutate` below) still restrict status/delete per comment.
      'comment',
    );
  }

  async function resolveRequestWorkspaceContext(
    req: Request,
    projectId: string,
  ): Promise<ProjectCommentWorkspaceContextResolution> {
    if (!ctx.resolveWorkspaceContext) return { ok: true, context: null };
    try {
      return await ctx.resolveWorkspaceContext(req, projectId);
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
        message: 'workspace membership authority is temporarily unavailable',
        retryable: true,
      };
    }
  }

  async function resolveReadRequestWorkspaceContext(
    req: Request,
    projectId: string,
  ): Promise<ProjectCommentWorkspaceContextResolution> {
    if (!ctx.resolveReadWorkspaceContext) {
      return resolveRequestWorkspaceContext(req, projectId);
    }
    try {
      return await ctx.resolveReadWorkspaceContext(req, projectId);
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'WORKSPACE_AUTHORITY_UNAVAILABLE',
        message: 'workspace membership authority is temporarily unavailable',
        retryable: true,
      };
    }
  }

  function sendWorkspaceResolutionError(
    res: any,
    resolution: Extract<ProjectCommentWorkspaceContextResolution, { ok: false }>,
  ): unknown {
    if (ctx.sendApiError) {
      return ctx.sendApiError(
        res,
        resolution.status,
        resolution.code,
        resolution.message,
      );
    }
    return res.status(resolution.status).json({
      error: resolution.code,
      message: resolution.message,
      ...(resolution.retryable ? { retryable: true } : {}),
    });
  }

  /** The caller's workspaceMemberId, or undefined off-team / personal mode. */
  async function resolveCaller(
    req: Request,
    context: WorkspaceCollabContext | null,
  ): Promise<string | undefined> {
    if (ctx.resolveWorkspaceContext) {
      return context?.workspaceMemberId || undefined;
    }
    if (!ctx.resolveAuthorMemberId) return undefined;
    return ctx.resolveAuthorMemberId(req.headers.authorization);
  }

  function isLocalTeamRelayCandidate(
    projectId: string,
    context: WorkspaceCollabContext | null,
    callbackConfigured: boolean,
  ): boolean {
    if (!ctx.resolveWorkspaceContext) return callbackConfigured;
    if (
      !callbackConfigured
      || !context
      || context.workspaceType !== 'team'
      || context.memberStatus !== 'active'
      || context.lifecycleState === 'deleted'
    ) return false;
    const binding = getWorkspaceProjectByProjectId(db, projectId);
    return Boolean(
      binding
      && binding.workspaceId === context.workspaceId
      && binding.visibility === 'team'
      && binding.resourceState !== 'deleted',
    );
  }

  function requireRelayEnqueued(result: boolean | void): void {
    if (result === false) {
      throw new Error('failed to persist Team comment relay delivery');
    }
  }

  async function callerIsIdentified(
    req: Request,
    context: WorkspaceCollabContext | null,
  ): Promise<boolean> {
    try {
      return Boolean(await resolveCaller(req, context));
    } catch {
      return false;
    }
  }

  /**
   * Server-authoritative permission gate for status change + delete. Both are
   * allowed for the comment's author and the project owner (owner drives
   * send-to-agent and may delete any comment). Degrades open only when the
   * comment itself has no author (legacy/personal comments). Authored shared
   * comments fail closed if the current caller cannot be resolved.
   */
  async function callerMayMutate(
    req: Request,
    projectId: string,
    comment: PreviewComment,
    context: WorkspaceCollabContext | null,
  ): Promise<boolean> {
    const author = comment.authorMemberId;
    if (!author) {
      if (!ctx.isSharedProject) return true;
      let shared: boolean;
      try {
        shared = await ctx.isSharedProject(projectId, context);
      } catch {
        return false;
      }
      if (!shared) return true;
    }
    let me: string | undefined;
    try {
      me = await resolveCaller(req, context);
    } catch {
      return false;
    }
    if (!me) return false;
    if (author && me === author) return true;
    if (ctx.resolveProjectOwnerMemberId) {
      try {
        const owner = await ctx.resolveProjectOwnerMemberId(projectId, context);
        if (owner && owner === me) return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  // ---- Preview comments ----------------------------------------------------

  app.get('/api/projects/:id/conversations/:cid/comments', async (req, res) => {
    const conv = getRoutableConversation(req, req.params.id, req.params.cid);
    if (!conv) {
      return res.status(404).json({ error: 'conversation not found' });
    }
    const workspaceResolution = await resolveReadRequestWorkspaceContext(
      req,
      req.params.id,
    );
    if (!workspaceResolution.ok) {
      return sendWorkspaceResolutionError(res, workspaceResolution);
    }
    await ctx.onCommentsRead?.(
      req.params.id,
      workspaceResolution.context,
      () => ctx.resolveFreshWorkspaceContext
        ? ctx.resolveFreshWorkspaceContext(req, req.params.id)
        : resolveRequestWorkspaceContext(req, req.params.id),
    );
    // F14e K5 / B10: `?ref=<line>` reads that line; `?ref=` the legacy/default
    // rows; no `?ref=` every line (see `commentRefFilter`).
    const refFilter = commentRefFilter(req);
    const listed = (commentsAreProjectScoped(
      req.params.id,
      workspaceResolution.context,
    ) && typeof listProjectPreviewComments === 'function'
      ? listProjectPreviewComments(db, req.params.id, refFilter)
      : listPreviewComments(db, req.params.id, req.params.cid, refFilter)) as PreviewComment[];
    // Annotation lifecycle: the latest send and resolution ride on each row.
    res.json({ comments: withAnnotationLifecycle(db, req.params.id, listed) });
  });

  app.post('/api/projects/:id/conversations/:cid/comments', async (req, res) => {
    const conv = getRoutableConversation(req, req.params.id, req.params.cid);
    if (!conv) {
      return res.status(404).json({ error: 'conversation not found' });
    }
    if (!await enforceCommentWorkspaceMutation(req, res, req.params.id)) return;
    const workspaceResolution = await resolveRequestWorkspaceContext(
      req,
      req.params.id,
    );
    if (!workspaceResolution.ok) {
      return sendWorkspaceResolutionError(res, workspaceResolution);
    }
    const workspaceContext = workspaceResolution.context;
    try {
      // Server-authoritative author: stamp the current member id so the stored
      // (and pushed) comment carries who wrote it, rather than trusting the body.
      // New comments do not use a natural element key; editing requires an id
      // and is author-only.
      const body = { ...(req.body || {}) };
      const authorMemberId = await resolveCaller(req, workspaceContext);
      const requestedId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : '';
      // F14e K5: a create stores `body.ref` (grammar-checked) else the current
      // line; an edit without `ref` keeps the stored line (db COALESCE).
      // A comment left from a read-only view of another line (team version,
      // teammate) is ABOUT that line (`viewedRef`) but is stored on the
      // requester's own line: they cannot write the line they look at.
      const viewedRef = requestedId ? null : normalizePreviewCommentRef(body.viewedRef);
      if (!viewedRef) { delete body.viewedRef; delete body.viewedVersion; }
      const ownRef = viewedRef ? ctx.currentRefFor?.(req, req.params.id) ?? null : null;
      const bodyRef = ownRef ?? normalizePreviewCommentRef(body.ref);
      if (bodyRef) body.ref = bodyRef;
      else if (!requestedId) {
        const current = ctx.currentRefFor?.(req, req.params.id) ?? null;
        if (current) body.ref = current;
        else delete body.ref;
      } else delete body.ref;
      let existing: PreviewComment | null = null;
      if (requestedId) {
        existing = getRequestPreviewComment(
          req.params.id,
          req.params.cid,
          requestedId,
          workspaceContext,
        );
        if (!existing) {
          return res.status(404).json({ error: 'comment not found' });
        }
        const existingAuthor = existing.authorMemberId ?? null;
        if (existingAuthor) {
          if (!authorMemberId || existingAuthor !== authorMemberId) {
            return res.status(403).json({ error: 'not permitted' });
          }
          body.authorMemberId = existingAuthor;
        } else if (authorMemberId) {
          body.authorMemberId = authorMemberId;
        }
      } else if (authorMemberId) {
        body.authorMemberId = authorMemberId;
      }
      // Resolved BEFORE the upsert (not just before the push below) so a
      // genuinely new comment's pin_seq starts unconfirmed on a team-shared
      // project — see UpsertPreviewCommentOptions in db.ts. Ignored on the
      // edit branch, so computing it here for an edit-via-POST is harmless.
      const syncEnabled = isLocalTeamRelayCandidate(
        req.params.id,
        workspaceContext,
        Boolean(ctx.onCommentCreated),
      );
      const targetConversationId = requestedId
        ? existing?.conversationId ?? req.params.cid
        : req.params.cid;
      // Local row + durable relay intent commit atomically. Network delivery is
      // still asynchronous, so an upstream outage never delays this transaction.
      const comment = db.transaction(() => {
        const saved = upsertPreviewComment(db, req.params.id, targetConversationId, body, {
          pinPendingCloudConfirm: syncEnabled,
        });
        updateProject(db, req.params.id, {});
        if (saved && syncEnabled) {
          requireRelayEnqueued(ctx.onCommentCreated?.(
            saved as unknown as PreviewComment,
            workspaceContext,
          ));
        }
        return saved;
      })();
      // Only a genuinely new, successfully persisted comment is counted.
      // Edits reuse this POST route with an id and must not inflate creation.
      if (comment && !requestedId) {
        const project = getProject(db, req.params.id);
        const localBinding = typeof getWorkspaceProjectByProjectId === 'function'
          ? getWorkspaceProjectByProjectId(db, req.params.id) as
              | { createdByWorkspaceMemberId?: string | null }
              | undefined
          : undefined;
        let ownerMemberId = localBinding?.createdByWorkspaceMemberId ?? null;
        if (!ownerMemberId && ctx.resolveProjectOwnerMemberId) {
          ownerMemberId = await ctx.resolveProjectOwnerMemberId(
            req.params.id,
            workspaceContext,
          ).catch(() => null);
        }
        const targetProjectRelation =
          authorMemberId && ownerMemberId
            ? authorMemberId === ownerMemberId
              ? 'self'
              : 'other'
            : 'unknown';
        void ctx.telemetry?.captureProductEvent?.(
          req,
          'project_comment_create_result',
          {
            page_name: 'artifact',
            area: 'comments',
            result: 'success',
            target_project_relation: targetProjectRelation,
            comment_level: 'top_level',
            project_id: req.params.id,
            project_kind: projectKindFromMetadataToTrackingOrLegacyDefault(project?.metadata),
            ...(workspaceContext
              ? {
                  workspace_key: workspaceContext.workspaceId,
                  workspace_type: workspaceContext.workspaceType,
                  workspace_role: workspaceContext.role,
                  workspace_lifecycle: workspaceContext.lifecycleState,
                  $groups: { workspace: workspaceContext.workspaceId },
                }
              : {}),
          },
        );
      }
      res.json({ comment });
    } catch (err: any) {
      res.status(400).json({ error: String(err?.message || err) });
    }
  });

  app.patch(
    '/api/projects/:id/conversations/:cid/comments/:commentId',
    async (req, res) => {
      const conv = getRoutableConversation(req, req.params.id, req.params.cid);
      if (!conv) {
        return res.status(404).json({ error: 'conversation not found' });
      }
      if (!await enforceCommentWorkspaceMutation(req, res, req.params.id)) return;
      const workspaceResolution = await resolveRequestWorkspaceContext(
        req,
        req.params.id,
      );
      if (!workspaceResolution.ok) {
        return sendWorkspaceResolutionError(res, workspaceResolution);
      }
      const workspaceContext = workspaceResolution.context;
      try {
        const existing = getRequestPreviewComment(
          req.params.id,
          req.params.cid,
          req.params.commentId,
          workspaceContext,
        );
        if (!existing) return res.status(404).json({ error: 'comment not found' });
        // Resolve / reopen is collaboration: any identified member with comment
        // standing (the workspace gate above) may do it — a reviewer closes
        // the comment they asked for. The rest of the status lifecycle is
        // send-to-agent: author and project owner only.
        const collaborative = req.body?.status === 'resolved' || req.body?.status === 'open';
        if (!(collaborative && await callerIsIdentified(req, workspaceContext)) && !(await callerMayMutate(
          req,
          req.params.id,
          existing,
          workspaceContext,
        ))) {
          return res.status(403).json({ error: 'not permitted' });
        }
        // Annotation lifecycle: sent / applying / needs review / failed are the
        // daemon's (run start and run end). A client may only open or resolve
        // here; verify / reopen have their own routes.
        if ((DAEMON_OWNED_PREVIEW_COMMENT_STATUSES as readonly string[]).includes(req.body?.status)) {
          return res.status(409).json({ error: 'COMMENT_STATUS_DAEMON_OWNED', message: 'this status is set by the daemon when the annotation is sent and when its run ends' });
        }
        if (req.body?.status === 'verified' || req.body?.status === 'reopened') {
          return res.status(400).json({ error: 'use POST /api/projects/:id/annotations/:commentId/verify or /reopen' });
        }
        const action = req.body?.status === 'resolved' ? 'resolve' : req.body?.status === 'open' ? 'open' : null;
        if (!action) return res.status(400).json({ error: 'invalid comment status' });
        // The same review rules as verify / reopen: nothing moves while the
        // agent works on it (the run end would skip a row that is no longer
        // `applying`), and a non-author needs the review role (a Reporter
        // closes or reopens only their own annotation). Every change is a
        // history entry.
        if (existing.status === 'applying' || existing.status === 'attached') {
          return res.status(409).json({ error: 'ANNOTATION_IN_FLIGHT', message: 'the agent is working on this annotation; wait for its run to end' });
        }
        let callerMemberId: string | undefined;
        try { callerMemberId = await resolveCaller(req, workspaceContext); } catch { callerMemberId = undefined; }
        let mayReviewOthers = true;
        if (ctx.mayReviewOthersAnnotations) {
          try { mayReviewOthers = await ctx.mayReviewOthersAnnotations(req, req.params.id); } catch { mayReviewOthers = false; }
        }
        const syncEnabled = isLocalTeamRelayCandidate(
          req.params.id,
          workspaceContext,
          Boolean(ctx.onCommentUpdated),
        );
        const outcome = db.transaction(() => {
          const result = reviewAnnotation(db, {
            projectId: req.params.id,
            commentId: existing.id,
            action,
            reviewer: {
              memberId: callerMemberId ?? null,
              userId: ctx.callerUserId?.(req) ?? null,
              name: ctx.callerDisplayName?.(req) ?? null,
              mayReviewOthers,
            },
          });
          if (!result.ok) return result;
          updateProject(db, req.params.id, {});
          if (syncEnabled) {
            requireRelayEnqueued(ctx.onCommentUpdated?.(result.annotation, workspaceContext));
          }
          return result;
        })();
        if (!outcome.ok) {
          if (outcome.reason === 'not_found') return res.status(404).json({ error: 'comment not found' });
          if (outcome.reason === 'not_permitted') return res.status(403).json({ error: 'not permitted', code: 'ANNOTATION_REVIEW_NOT_PERMITTED' });
          return res.status(409).json({ error: 'ANNOTATION_INVALID_TRANSITION', message: `cannot set ${req.body?.status} from ${existing.status}` });
        }
        const comment = outcome.annotation;
        if (!comment)
          return res.status(404).json({ error: 'comment not found' });
        res.json({ comment });
      } catch (err: any) {
        res.status(400).json({ error: String(err?.message || err) });
      }
    },
  );

  app.patch(
    '/api/projects/:id/conversations/:cid/comments/:commentId/anchor',
    async (req, res) => {
      const conv = getRoutableConversation(req, req.params.id, req.params.cid);
      if (!conv) {
        return res.status(404).json({ error: 'conversation not found' });
      }
      // B10: a derived write-back / per-viewer order is still a write on a
      // workspace-bound project, so it passes the same comment gate first.
      if (!await enforceCommentWorkspaceMutation(req, res, req.params.id)) return;
      const workspaceResolution = await resolveRequestWorkspaceContext(
        req,
        req.params.id,
      );
      if (!workspaceResolution.ok) {
        return sendWorkspaceResolutionError(res, workspaceResolution);
      }
      const workspaceContext = workspaceResolution.context;
      try {
        // Drift-ladder write-back: the client resolves anchor state each render
        // and reports it here. This is a per-daemon DERIVED read-back (each
        // daemon anchors against its own content), not a user edit or a synced
        // field — so it is not author-gated (only the workspace gate above) nor
        // pushed to the relay, and it does not bump updated_at.
        const existing = getRequestPreviewComment(
          req.params.id,
          req.params.cid,
          req.params.commentId,
          workspaceContext,
        );
        if (!existing) return res.status(404).json({ error: 'comment not found' });
        const comment = updatePreviewCommentAnchor(
          db,
          req.params.id,
          existing.conversationId,
          req.params.commentId,
          req.body || {},
        );
        if (!comment) return res.status(404).json({ error: 'comment not found' });
        res.json({ comment });
      } catch (err: any) {
        res.status(400).json({ error: String(err?.message || err) });
      }
    },
  );

  app.patch(
    '/api/projects/:id/conversations/:cid/comments/:commentId/reorder',
    async (req, res) => {
      const conv = getRoutableConversation(req, req.params.id, req.params.cid);
      if (!conv) {
        return res.status(404).json({ error: 'conversation not found' });
      }
      // B10: a derived write-back / per-viewer order is still a write on a
      // workspace-bound project, so it passes the same comment gate first.
      if (!await enforceCommentWorkspaceMutation(req, res, req.params.id)) return;
      const workspaceResolution = await resolveRequestWorkspaceContext(
        req,
        req.params.id,
      );
      if (!workspaceResolution.ok) {
        return sendWorkspaceResolutionError(res, workspaceResolution);
      }
      const workspaceContext = workspaceResolution.context;
      const sortKey = Number(req.body?.sortKey);
      if (!Number.isFinite(sortKey)) {
        return res.status(400).json({ error: 'sortKey must be a finite number' });
      }
      try {
        // Sidebar display order is a per-daemon viewing preference, not a
        // content edit: unlike status change/delete, it is not gated on
        // authorship (any member may reorder their OWN view of a shared
        // project's comments), does not bump updated_at, and is never pushed
        // to the native-hub relay — see PreviewComment.sortKey.
        const existing = getRequestPreviewComment(
          req.params.id,
          req.params.cid,
          req.params.commentId,
          workspaceContext,
        );
        if (!existing) return res.status(404).json({ error: 'comment not found' });
        const comment = reorderPreviewComment(
          db,
          req.params.id,
          existing.conversationId,
          req.params.commentId,
          sortKey,
        );
        if (!comment) return res.status(404).json({ error: 'comment not found' });
        res.json({ comment });
      } catch (err: any) {
        res.status(400).json({ error: String(err?.message || err) });
      }
    },
  );

  app.delete(
    '/api/projects/:id/conversations/:cid/comments/:commentId',
    async (req, res) => {
      const conv = getRoutableConversation(req, req.params.id, req.params.cid);
      if (!conv) {
        return res.status(404).json({ error: 'conversation not found' });
      }
      if (!await enforceCommentWorkspaceMutation(req, res, req.params.id)) return;
      const workspaceResolution = await resolveRequestWorkspaceContext(
        req,
        req.params.id,
      );
      if (!workspaceResolution.ok) {
        return sendWorkspaceResolutionError(res, workspaceResolution);
      }
      const workspaceContext = workspaceResolution.context;
      // Load before deleting so we can gate on the author and build the tombstone.
      const existing = getRequestPreviewComment(
        req.params.id,
        req.params.cid,
        req.params.commentId,
        workspaceContext,
      );
      if (!existing) return res.status(404).json({ error: 'comment not found' });
      // Delete is allowed for the comment's author and the project owner.
      if (!(await callerMayMutate(
        req,
        req.params.id,
        existing,
        workspaceContext,
      ))) {
        return res.status(403).json({ error: 'not permitted' });
      }
      const syncEnabled = isLocalTeamRelayCandidate(
        req.params.id,
        workspaceContext,
        Boolean(ctx.onCommentDeleted),
      );
      let ok = false;
      try {
        ok = db.transaction(() => {
          const deleted = deletePreviewComment(
            db,
            req.params.id,
            existing.conversationId,
            req.params.commentId,
          );
          if (!deleted) return false;
          updateProject(db, req.params.id, {});
          if (syncEnabled) {
            requireRelayEnqueued(ctx.onCommentDeleted?.(existing, workspaceContext));
          }
          return true;
        })();
      } catch (err: any) {
        return res.status(400).json({ error: String(err?.message || err) });
      }
      if (!ok) return res.status(404).json({ error: 'comment not found' });
      res.json({ ok: true });
    },
  );

  // ---- Annotation lifecycle (project-scoped) --------------------------------
  //
  // The project's annotations across every page and line, with their sends,
  // resolution and history. Same authority as the comment list: project read
  // access plus the persisted workspace binding. Mirrored by `od comment
  // list|show|verify|reopen` and the MCP `list_annotations` tool.

  const routeParam = (req: Request, name: string): string => {
    const value = (req.params as Record<string, string | string[] | undefined>)[name];
    return Array.isArray(value) ? value[0] ?? '' : value ?? '';
  };

  async function annotationReadScope(req: Request, res: any): Promise<{ context: WorkspaceCollabContext | null } | null> {
    const projectId = routeParam(req, 'id');
    if (ctx.authorizeProjectRequest && !await ctx.authorizeProjectRequest(req, res, projectId, { mode: 'read' })) return null;
    if (!getProject(db, projectId)) {
      res.status(404).json({ error: 'project not found' });
      return null;
    }
    const resolution = await resolveReadRequestWorkspaceContext(req, projectId);
    if (!resolution.ok) {
      sendWorkspaceResolutionError(res, resolution);
      return null;
    }
    return { context: resolution.context };
  }

  const ANNOTATION_PAGE_DEFAULT = 200;
  const ANNOTATION_PAGE_MAX = 500;

  /**
   * Exactly what this caller could already read through the per-conversation
   * lists: every row on a team-scoped read; otherwise every routable
   * conversation's rows — the reserved Team comment-anchor conversation is
   * not routable, so its rows stay out.
   */
  function visibleProjectAnnotations(
    projectId: string,
    context: WorkspaceCollabContext | null,
    refFilter: { ref?: string | null },
  ): PreviewComment[] {
    if (typeof listProjectPreviewComments !== 'function') return [];
    const all = listProjectPreviewComments(db, projectId, refFilter) as PreviewComment[];
    if (commentsAreProjectScoped(projectId, context)) return all;
    return all.filter((comment) => !isProjectCommentAnchorConversationId(comment.conversationId));
  }

  function annotationVisible(projectId: string, context: WorkspaceCollabContext | null, comment: Pick<PreviewComment, 'conversationId'>): boolean {
    return commentsAreProjectScoped(projectId, context) || !isProjectCommentAnchorConversationId(comment.conversationId);
  }

  const queryString = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null;

  app.get('/api/projects/:id/annotations', async (req, res) => {
    const scope = await annotationReadScope(req, res);
    if (!scope) return;
    const statusRaw = queryString(req.query.status) ?? 'all';
    if (!(ANNOTATION_STATUS_FILTERS as readonly string[]).includes(statusRaw)) {
      return res.status(400).json({ error: `status must be one of ${ANNOTATION_STATUS_FILTERS.join(', ')}` });
    }
    const status = statusRaw as AnnotationStatusFilter;
    const file = queryString(req.query.file);
    const runId = queryString(req.query.runId);
    const versionId = queryString(req.query.versionId);
    const mine = req.query.mine === '1' || req.query.mine === 'true';
    let me: string | undefined;
    if (mine) {
      try { me = await resolveCaller(req, scope.context); } catch { me = undefined; }
    }
    const onlyIds = runId
      ? new Set(annotationIdsForRun(db, req.params.id, runId))
      : versionId
        ? new Set(annotationIdsForVersion(db, req.params.id, versionId))
        : null;
    const limitRaw = Number(queryString(req.query.limit) ?? ANNOTATION_PAGE_DEFAULT);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(ANNOTATION_PAGE_MAX, Math.floor(limitRaw))) : ANNOTATION_PAGE_DEFAULT;
    const cursorRaw = queryString(req.query.cursor);
    const offset = cursorRaw && /^\d{1,9}$/u.test(cursorRaw) ? Number(cursorRaw) : 0;
    const all = visibleProjectAnnotations(req.params.id, scope.context, commentRefFilter(req));
    const filtered = all.filter((comment) =>
      annotationMatchesStatusFilter(comment, status)
      && (!file || comment.filePath === file)
      && (!onlyIds || onlyIds.has(comment.id))
      && (!mine || (Boolean(me) && comment.authorMemberId === me)));
    const page = filtered.slice(offset, offset + limit);
    const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
    // Lifecycle (send rows) is read for this page's annotations only.
    res.json({ annotations: withAnnotationLifecycle(db, req.params.id, page), nextCursor });
  });

  const summaryFor = (req: Request, projectId: string, context: WorkspaceCollabContext | null): AnnotationSummaryResponse =>
    annotationSummary(db, projectId, {
      ...commentRefFilter(req),
      excludeAnchorConversations: !commentsAreProjectScoped(projectId, context),
    });
  if (ctx.annotationSummaryReader) {
    ctx.annotationSummaryReader.current = async (req, projectId) => {
      const resolution = await resolveReadRequestWorkspaceContext(req, projectId);
      return resolution.ok ? summaryFor(req, projectId, resolution.context) : null;
    };
  }

  app.get('/api/projects/:id/annotations/summary', async (req, res) => {
    const scope = await annotationReadScope(req, res);
    if (!scope) return;
    res.json(summaryFor(req, req.params.id, scope.context));
  });

  app.get('/api/projects/:id/annotations/:commentId', async (req, res) => {
    const scope = await annotationReadScope(req, res);
    if (!scope) return;
    const detail = annotationDetail(db, req.params.id, req.params.commentId);
    if (!detail || !annotationVisible(req.params.id, scope.context, detail.annotation)) return res.status(404).json({ error: 'annotation not found' });
    res.json(detail);
  });

  const reviewRoute = (action: Extract<AnnotationReviewAction, 'verify' | 'reopen'>) => async (req: Request, res: any) => {
    const projectId = routeParam(req, 'id');
    const commentId = routeParam(req, 'commentId');
    if (ctx.authorizeProjectRequest && !await ctx.authorizeProjectRequest(req, res, projectId, { mode: 'write', capability: 'comment' })) return;
    if (!await enforceCommentWorkspaceMutation(req, res, projectId)) return;
    const resolution = await resolveRequestWorkspaceContext(req, projectId);
    if (!resolution.ok) return sendWorkspaceResolutionError(res, resolution);
    const context = resolution.context;
    // The db read itself, not the optional injected `conversations` seam of
    // the same name (absent in narrow compositions: the route 500'd there).
    const target = readProjectPreviewComment(db, projectId, commentId) as PreviewComment | null;
    if (!target || !annotationVisible(projectId, context, target)) return res.status(404).json({ error: 'annotation not found' });
    let memberId: string | undefined;
    try { memberId = await resolveCaller(req, context); } catch { memberId = undefined; }
    // Fail closed on a shared project when the caller cannot be identified.
    let shared = false;
    if (ctx.isSharedProject) {
      try { shared = await ctx.isSharedProject(projectId, context); } catch { shared = true; }
    }
    if (shared && !memberId) return res.status(403).json({ error: 'not permitted' });
    let mayReviewOthers = true;
    if (ctx.mayReviewOthersAnnotations) {
      try { mayReviewOthers = await ctx.mayReviewOthersAnnotations(req, projectId); } catch { mayReviewOthers = false; }
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 2000) : null;
    const syncEnabled = isLocalTeamRelayCandidate(projectId, context, Boolean(ctx.onCommentUpdated));
    let outcome: ReturnType<typeof reviewAnnotation>;
    try {
      outcome = db.transaction(() => {
        const result = reviewAnnotation(db, {
          projectId: projectId,
          commentId: commentId,
          action,
          reviewer: {
            memberId: memberId ?? null,
            userId: ctx.callerUserId?.(req) ?? null,
            name: ctx.callerDisplayName?.(req) ?? null,
            mayReviewOthers,
          },
          note,
        });
        if (result.ok) {
          updateProject(db, projectId, {});
          if (syncEnabled) requireRelayEnqueued(ctx.onCommentUpdated?.(result.annotation, context));
        }
        return result;
      })();
    } catch (err: any) {
      return res.status(400).json({ error: String(err?.message || err) });
    }
    if (!outcome.ok) {
      if (outcome.reason === 'not_found') return res.status(404).json({ error: 'annotation not found' });
      if (outcome.reason === 'not_permitted') return res.status(403).json({ error: 'not permitted', code: 'ANNOTATION_REVIEW_NOT_PERMITTED' });
      return res.status(409).json({ error: 'ANNOTATION_INVALID_TRANSITION', message: `cannot ${action} an annotation in this state` });
    }
    res.json({ annotation: outcome.annotation });
  };
  app.post('/api/projects/:id/annotations/:commentId/verify', reviewRoute('verify'));
  app.post('/api/projects/:id/annotations/:commentId/reopen', reviewRoute('reopen'));
}
