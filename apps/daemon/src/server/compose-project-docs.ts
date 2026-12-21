// Composition root, project-documents cluster (#24b step 4 batch 1, moved out
// of `startServer` in `server.ts`).
//
// The daemon-owned project documents and their routes: spec snapshots (the
// frozen pictures + lock), the prototype Flow, the H4 requirement spec service
// (`docs/project.spec.json` — rendered and merged only here), the H6 developer
// handoff, and the capture-route dependency bundle those routes share.
// `composeProjectDocs(host)` runs the same statements in the same order (the
// Flow provenance key is awaited inside) and hands every value back under its
// original name.
//
// Pure move: bodies are the previous statements with `host.` on the root values
// they read; the two values `startServer` declares after this cluster
// (`loadConformanceDesignSystem`, `startProjectSpecRun`) are getters, reached
// per request. Type-checked.

import { annotationSummary } from '../services/annotations/lifecycle.js';
import { unresolvedAnnotationCount } from '@open-design/contracts';
import { parseSessionEncKey } from '../auth/session-cipher.js';
import { getProject, listMessages } from '../db.js';
import {
  FLOW_INTERNAL_ACCESS,
  deleteProjectFile,
  listFiles,
  patchArtifactManifestMetadata,
  readProjectFile,
  resolveProjectDir,
  resolveProjectFilePath,
  writeProjectFile,
} from '../projects.js';
import { registerProjectFlowRoutes } from '../routes/project-flow.js';
import { registerDevHandoffRoutes } from '../routes/project/dev-handoff.js';
import { notifyWorkbenchRequirementOutcome } from '../routes/project/feishu-bot.js';
import { registerProjectSpecRoutes } from '../routes/project/spec.js';
import { registerRequirementsDocRoutes } from '../routes/project/requirements.js';
import { registerProjectWorkbenchRoutes } from '../routes/project/workbench.js';
import { createRequirementsFeishuDeps, type FeishuTargetAuthDeps } from '../routes/project/feishu-requirements.js';
import { registerProjectOutlineRoutes } from '../routes/project/outline.js';
import { registerSpecSnapshotRoutes } from '../routes/spec-snapshots.js';
import { loadDesignComponentCatalog } from '../services/design-components/index.js';
import { createDevHandoffService } from '../services/dev-handoff/index.js';
import { loadProjectFlowProvenanceKey } from '../services/project-flow-provenance-key.js';
import { createProjectFlowService } from '../services/project-flow.js';
import { captureWorkbenchShareSnapshot } from '../services/workbench-public-share.js';
import { readBoundedProjectSourceBytes } from '../services/design-runtime/preview-source.js';
import { MAX_PROTOTYPE_DEPENDENCY_BYTES } from '../services/prototype-dependencies.js';
import { createProjectSpecService } from '../services/project-spec/index.js';
import { createRequirementsDocService } from '../services/requirements-doc/index.js';
import { createProjectOutlineService } from '../services/project-outline/index.js';
import type { AnnotationSummaryForRequest } from '../routes/project/comments.js';
import { createArchifyDiagramRenderer } from '../services/project-spec/render.js';
import { SpecSnapshotError, createSpecSnapshotService } from '../services/spec-snapshots.js';
import type { Express } from 'express';
import type { AuthorizeProjectRequest, AuthorizeProjectToolRequest } from '../collab/project-request-authority.js';
import type { RouteDeps } from '../server-context.js';
import type { ProjectCaptureRouteAuthorityDeps } from '../routes/spec-snapshots.js';
import type { RegisterProjectSpecRoutesDeps } from '../routes/project/spec.js';
import type { createDesignSystemConformanceLoader } from '../services/design-conformance/loader.js';
import type { createWarmGitLabClone } from '../services/gitlab/warm.js';
import type Database from 'better-sqlite3';
import type { RunActor } from '../auth/principal.js';
import type { createBrowserSessionService } from '../browser-sessions.js';
import type { createProjectPreviewScopeRegistry } from '../services/project-preview-scopes.js';
import type { ProjectHistoryService } from '../services/project-history/index.js';
import type { PublishService } from '../services/gitlab/publish.js';
import type { ReviewService } from '../services/gitlab/review.js';
import type { RequireGitLabScope } from '../auth/gitlab-scope.js';
import type { GitLabProjectRecord } from '../services/gitlab/clone.js';
import { isGitLabBacked } from '../projects.js';

/** What the project-documents cluster reads from the composition root. */
export interface ProjectDocsComposeContext {
  app: Express;
  /** Filled by the comment routes: the requester's `/annotations/summary`, for the outline's chips. */
  annotationSummaryReader: { current: AnnotationSummaryForRequest | null };
  db: Database.Database;
  PROJECTS_DIR: string;
  RUNTIME_DATA_DIR: string;
  DESIGN_SYSTEMS_DIR: string;
  USER_DESIGN_SYSTEMS_DIR: string;
  multiUser: boolean;
  httpDeps: RouteDeps<'http'>['http'];
  projectStoreDeps: RouteDeps<'projectStore'>['projectStore'];
  projectPreviewScopes: ReturnType<typeof createProjectPreviewScopeRegistry>;
  browserSessionService: ReturnType<typeof createBrowserSessionService>;
  daemonUrlRef: { readonly current: string };
  projectHistory: ProjectHistoryService;
  gitlabWarm: Pick<ReturnType<typeof createWarmGitLabClone>, 'ready'>;
  projectActorForRequest: (req: unknown) => RunActor | null;
  authorizeProjectRequest: AuthorizeProjectRequest;
  authorizeProjectToolRequest: AuthorizeProjectToolRequest;
  assertProjectCaptureAuthority: NonNullable<ProjectCaptureRouteAuthorityDeps['assertCaptureAuthority']>;
  emitProjectEvent: (projectId: string, payload: unknown) => unknown;
  /** A run of `actor` (any run off a multi-user daemon) is in progress in the project. */
  hasActiveRunFor?: (projectId: string, actor: RunActor | null) => boolean;
  /** The work line annotations of `actor` are stored on (null = the project's only line / legacy rows). */
  annotationLineRefFor?: (projectId: string, actor: RunActor | null) => string | null;
  /** Declared after this cluster in `startServer`; read per request. */
  readonly loadConformanceDesignSystem: ReturnType<typeof createDesignSystemConformanceLoader>;
  readonly startProjectSpecRun: NonNullable<RegisterProjectSpecRoutesDeps['startProjectSpecRun']>;
  /** Document-first: confirming a team project's requirements publishes through the F14d choke point. Null without GitLab. */
  requirementsGitLab: {
    publish: PublishService;
    review: ReviewService;
    requireGitLabScope: RequireGitLabScope | null;
    isCloneBusy: (hubUserId: string, projectId: string) => boolean;
    controlKeyForRequest: (req: unknown) => string | null;
  } | null;
  /** Document-first + Feishu: lazy per-request Hub adapter for confirming Feishu-backed requirements. */
  requirementsFeishu?: (FeishuTargetAuthDeps & { publicOrigin?: string | null }) | null;
}

export type ProjectDocsServices = Awaited<ReturnType<typeof composeProjectDocs>>;

export async function composeProjectDocs(host: ProjectDocsComposeContext) {
  const projectSnapshotService = createSpecSnapshotService({
    projectsRoot: host.PROJECTS_DIR,
    browserSessions: host.browserSessionService,
    readProjectFile,
    writeProjectFile,
    previewScopes: host.projectPreviewScopes,
    daemonUrl: () => host.daemonUrlRef.current,
    // Like Flow: the frozen pictures, lock and rewritten document become a
    // version on the requester's line, so they reach teammates through it.
    recordHistory: async (context, paths) => {
      await context.assertAuthorized?.();
      const project = getProject(host.db, context.projectId);
      if (!project) throw new SpecSnapshotError('FORBIDDEN', 'The project capture binding changed.');
      // The capture services always name the document first, then its pictures.
      await host.projectHistory.commitNow({ project, path: paths[0]!, extraPaths: paths.slice(1),
        kind: 'chore', title: 'update document snapshots', actor: context.actor });
    },
  });
  const projectCaptureRouteDeps: ProjectCaptureRouteAuthorityDeps = {
    db: host.db, http: host.httpDeps, projectStore: host.projectStoreDeps,
    authorizeProjectRequest: host.authorizeProjectRequest, authorizeProjectToolRequest: host.authorizeProjectToolRequest,
    runActorForRequest: (req: unknown) => host.projectActorForRequest(req),
    assertCaptureAuthority: host.assertProjectCaptureAuthority,
  };
  const projectFlowService = createProjectFlowService({
      projectsRoot: host.PROJECTS_DIR,
      // Multi-user startup already validates its session key. Single-user
      // provenance persists privately so unchanged screenshots survive restart.
      provenanceKey: host.multiUser ? parseSessionEncKey(process.env.OD_SESSION_ENC_KEY) : await loadProjectFlowProvenanceKey(host.RUNTIME_DATA_DIR),
      listFiles, readProjectFile, writeProjectFile,
      specSnapshots: projectSnapshotService,
      recordHistory: async (context, paths) => {
        await context.assertAuthorized?.();
        const project = getProject(host.db, context.projectId);
        if (!project) throw new SpecSnapshotError('FORBIDDEN', 'The project capture binding changed.');
        await host.projectHistory.commitNow({ project, path: paths[0]!, extraPaths: paths.slice(1),
          kind: 'chore', title: 'update prototype Flow', actor: context.actor, [FLOW_INTERNAL_ACCESS]: true });
      },
    });
  registerSpecSnapshotRoutes(host.app, { ...projectCaptureRouteDeps, specSnapshots: projectSnapshotService });
  registerProjectFlowRoutes(host.app, {
    ...projectCaptureRouteDeps,
    projectFlow: projectFlowService,
  });
  // H4 — requirement spec 2.0: `docs/project.spec.json` is the source of truth,
  // rendered and merged only by this service; the routes mirror `od doc spec`.
  const projectSpecService = createProjectSpecService({
    projectsRoot: host.PROJECTS_DIR,
    readProjectFile, writeProjectFile, deleteProjectFile, resolveProjectDir,
    flow: projectFlowService,
    projectHistory: host.projectHistory,
    componentCatalog: (context) => loadDesignComponentCatalog({
      designSystemId: getProject(host.db, context.projectId)?.designSystemId ?? null,
      designSystemsRoot: host.DESIGN_SYSTEMS_DIR,
      userDesignSystemsRoot: host.USER_DESIGN_SYSTEMS_DIR,
      workspaceId: context.workspace?.workspaceId ?? null,
    }),
    recordHistory: async (context, paths, title) => {
      await context.assertAuthorized?.();
      const project = getProject(host.db, context.projectId);
      if (!project) throw new SpecSnapshotError('FORBIDDEN', 'The project binding changed.');
      await host.projectHistory.commitNow({ project, path: paths[0]!, extraPaths: paths.slice(1), kind: 'edit', label: title, actor: context.actor });
    },
    renderDiagrams: createArchifyDiagramRenderer({ log: (message) => console.warn(message) }),
    emitProjectEvent: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    // §7.4: the generation run carries the `<question-form>` answers given since the last merge.
    conversationMessages: (conversationId) => listMessages(host.db, conversationId).map((m) => ({ id: String(m.id), role: String(m.role), content: typeof m.content === 'string' ? m.content : '' })),
    // Markdown briefs and document-kind files are requirements context for a full generation.
    referenceDocuments: async (context) => {
      const files = await listFiles(host.PROJECTS_DIR, context.projectId, { metadata: context.metadata, actor: context.actor });
      return files
        .filter((file) => file.type !== 'dir' && (/\.(md|markdown|txt)$/i.test(file.name) || file.kind === 'document' || file.artifactKind === 'markdown-document' || String(file.artifactKind) === 'doc'))
        .map((file) => file.name)
        .slice(0, 32);
    },
  });
  // H6 — developer handoff: the project-wide component map and the one-read
  // bundle. Reads through the same partition-aware design-system loader as
  // H1, the H2 recognizer, the H4 spec service and Flow captures.
  const ARCHIVE_HANDOFF_FACTS_TIMEOUT_MS = 8_000;
  const devHandoffService = createDevHandoffService({
    getProject: (projectId) => getProject(host.db, projectId),
    listFiles: (context) => listFiles(host.PROJECTS_DIR, context.projectId, { metadata: context.metadata, actor: context.actor }),
    readTextFile: async (context, name) => {
      try {
        const file = await readProjectFile(host.PROJECTS_DIR, context.projectId, name, context.metadata ?? undefined, { actor: context.actor });
        return file && /^text\//.test(file.mime ?? '') ? file.buffer.toString('utf8') : null;
      } catch {
        return null;
      }
    },
    loadDesignSystem: async (context, designSystemId) => {
      const project = getProject(host.db, context.projectId);
      const loaded = await host.loadConformanceDesignSystem(designSystemId, project ? { id: project.id, designSystemId: project.designSystemId ?? null, metadata: project.metadata ?? null } : null, context.actor);
      return loaded ? { id: loaded.id, title: loaded.title ?? null, sources: loaded.sources } : null;
    },
    readSpec: async (context) => {
      const loaded = await projectSpecService.readSpec(context as never);
      if (!loaded) return null;
      let outdated = null;
      try { outdated = await projectSpecService.outdated(context as never, { refresh: false }); } catch { outdated = null; }
      return { spec: loaded.spec, outdated };
    },
    flowStatus: (context) => projectFlowService.status(context as never),
    previewUrlFor: (designSystemId, previewPage) =>
      `/api/design-systems/${encodeURIComponent(designSystemId)}/static/${previewPage.split('/').map(encodeURIComponent).join('/')}`,
  });
  registerDevHandoffRoutes(host.app, {
    ...projectCaptureRouteDeps,
    devHandoff: devHandoffService,
    awaitGitLabCloneReady: (req, project) => host.gitlabWarm.ready(req, project),
  });
  registerProjectSpecRoutes(host.app, {
    ...projectCaptureRouteDeps,
    projectSpec: projectSpecService,
    awaitGitLabCloneReady: (req, project) => host.gitlabWarm.ready(req, project),
    // Defined with the other daemon-started runs below; called at request time.
    startProjectSpecRun: (context, input) => host.startProjectSpecRun(context, input),
  });
  // Document-first lifecycle: many requirements per project, each with a draft and
  // immutable versions only this service writes (`specs/current/multi-requirements.md`).
  const requirementsDocService = createRequirementsDocService({
    projectsRoot: host.PROJECTS_DIR,
    ...(!host.multiUser && process.env.OD_FIG_LOCAL_PROJECT ? {
      localFeishuProject: process.env.OD_FIG_LOCAL_PROJECT,
      readLocalFeishu: async (project, reqId, binding, preview) => {
        const { readLinkedDocument } = await import('../services/fig-prototype/linked-source.js');
        return readLinkedDocument(project, reqId, binding, process.env, fetch, preview);
      },
    } : {}),
    multiUser: host.multiUser,
    readProjectFile, writeProjectFile, deleteProjectFile, resolveProjectDir,
    listFiles: (context) => listFiles(host.PROJECTS_DIR, context.projectId, { metadata: context.metadata, actor: context.actor }),
    patchPageMetadata: (context, file, patch) => patchArtifactManifestMetadata(host.PROJECTS_DIR, context.projectId, file, patch, context.metadata ?? undefined, { actor: context.actor }),
    projectHistory: host.projectHistory,
    recordHistory: async (context, paths, title) => {
      await context.assertAuthorized?.();
      const project = getProject(host.db, context.projectId);
      if (!project) throw new SpecSnapshotError('FORBIDDEN', 'The project binding changed.');
      await host.projectHistory.commitNow({ project, path: paths[0]!, extraPaths: paths.slice(1), kind: 'edit', title, actor: context.actor });
    },
    openAnnotations: (projectId, filePath) => {
      try {
        // The shared aggregate: verified counts as resolved, sent / needs review / failed as open.
        const page = annotationSummary(host.db, projectId).pages.find((p) => p.filePath === filePath);
        return page ? unresolvedAnnotationCount(page) : 0;
      } catch {
        return 0;
      }
    },
    emitProjectEvent: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    ...(host.hasActiveRunFor ? { hasActiveRun: host.hasActiveRunFor } : {}),
    // A renumbered requirement's files keep their annotations: the requester's own (their line, or
    // every row on a project with one line), never a teammate's on the same path.
    // Every status: an annotation's history stays with its file. Idempotent (a second call finds nothing).
    moveAnnotations: (context, fromPath, toPath) => {
      const ref = host.annotationLineRefFor?.(context.projectId, context.actor) ?? null;
      // Each user has their own line here: without the requester's line nothing is theirs to move.
      if (ref === null && host.multiUser && isGitLabBacked(context.metadata as never)) return 0;
      const result = ref === null
        ? host.db.prepare('UPDATE preview_comments SET file_path = ? WHERE project_id = ? AND file_path = ?').run(toPath, context.projectId, fromPath)
        : host.db.prepare('UPDATE preview_comments SET file_path = ? WHERE project_id = ? AND file_path = ? AND COALESCE(viewed_ref, ref) = ?').run(toPath, context.projectId, fromPath, ref);
      return Number(result.changes ?? 0);
    },
  });
  const requirementsGitLab = host.requirementsGitLab;
  const requirementsFeishu = host.requirementsFeishu;
  // One GitLab level lookup per requester and project per minute (the status read asks on every open).
  const memberLevels = new Map<string, { level: number; at: number }>();
  const memberLevelCached = async (actor: RunActor, project: GitLabProjectRecord): Promise<number | null> => {
    if (!requirementsGitLab) return null;
    const key = `${actor.hubUserId}:${project.id}`;
    const hit = memberLevels.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.level;
    const level = await requirementsGitLab.review.requesterLevel(actor, project);
    if (level !== null) memberLevels.set(key, { level, at: Date.now() });
    return level;
  };
  registerRequirementsDocRoutes(host.app, {
    ...projectCaptureRouteDeps,
    requirementsDoc: requirementsDocService,
    awaitGitLabCloneReady: (req, project) => host.gitlabWarm.ready(req, project),
    gitlabForRequest: async (req, res, project) => {
      if (!host.multiUser || !isGitLabBacked(project.metadata as never)) return null;
      if (!requirementsGitLab) return null;
      // The same gates `POST /publish` runs (F14d mutationGate), minus write authority the route already checked.
      if (requirementsGitLab.requireGitLabScope && !(await requirementsGitLab.requireGitLabScope(req, res))) return false;
      const record = project as unknown as GitLabProjectRecord;
      const g = record.metadata.gitlab;
      if ((g.scaffold && g.scaffold.state !== 'ready') || !g.projectId) {
        host.httpDeps.sendApiError(res, 409, 'PROJECT_SCAFFOLD_PENDING', 'the team space is still being set up');
        return false;
      }
      const actor = host.projectActorForRequest(req);
      if (actor && requirementsGitLab.isCloneBusy(actor.hubUserId, project.id)) {
        host.httpDeps.sendApiError(res, 409, 'WORK_LINE_BUSY', 'another sync of this project is in progress; try again in a moment');
        return false;
      }
      const controlKey = requirementsGitLab.controlKeyForRequest(req);
      return {
        publish: (a, _p, input) => requirementsGitLab.publish.publish(a, record, { controlKey }, input),
        memberLevel: (a) => memberLevelCached(a, record),
        unpublishedChanges: async (a) => (await requirementsGitLab.publish.preflight(a, record, { controlKey })).changes.map((c) => c.path),
      };
    },
    memberLevelForRequest: async (req, project) => {
      if (!host.multiUser || !isGitLabBacked(project.metadata as never) || !requirementsGitLab) return undefined;
      const actor = host.projectActorForRequest(req);
      if (!actor?.gitlab) return 'no-identity';
      return memberLevelCached(actor, project as unknown as GitLabProjectRecord);
    },
    ...(requirementsFeishu
      ? {
          feishuForRequest: (req, res) => createRequirementsFeishuDeps(req, res, requirementsFeishu),
          notifyRequirementOutcome: (req, context, result) => notifyWorkbenchRequirementOutcome({
            ...requirementsFeishu,
            db: host.db,
            emitProjectEvent: host.emitProjectEvent,
          }, req, context.projectId, result, () => requirementsDocService.pages(context)),
        }
      : {}),
  });
  registerProjectWorkbenchRoutes(host.app, {
    ...(requirementsFeishu ? { figFeishu: (req, res) => createRequirementsFeishuDeps(req, res, requirementsFeishu) } : {}),
    ...projectCaptureRouteDeps,
    requirementsDoc: requirementsDocService,
    multiUser: host.multiUser,
    emitProjectEvent: (projectId, payload) => { host.emitProjectEvent(projectId, payload); },
    callerDisplayName: (req) => {
      if (req.principal?.kind === 'user') {
        return req.principal.user.name || req.principal.user.email || req.principal.hubUserId;
      }
      const actor = host.projectActorForRequest(req);
      return actor ? actor.displayName || actor.username || null : null;
    },
    callerUserId: (req) => req.principal?.kind === 'user'
      ? req.principal.hubUserId
      : host.projectActorForRequest(req)?.hubUserId ?? null,
    awaitGitLabCloneReady: (req, project) => host.gitlabWarm.ready(req, project),
    captureShareSnapshot: async (context, project, access, page, lockedVersion, documentOnly) => {
      const status = context.reqId ? await requirementsDocService.status(context) : null;
      if (!status?.team || access === 'team') await host.projectHistory.flushEdits(project.id, context.actor);
      return captureWorkbenchShareSnapshot({
        history: host.projectHistory,
        context,
        project,
        status,
        access,
        ...(page ? { page } : {}),
        ...(lockedVersion !== undefined ? { lockedVersion } : {}),
        ...(documentOnly ? { documentOnly } : {}),
        openWorkingRevision: async () => ({
          files: await listFiles(host.PROJECTS_DIR, project.id, { metadata: context.metadata, actor: context.actor }),
          blob: async (name) => {
            const { filePath } = await resolveProjectFilePath(host.PROJECTS_DIR, project.id, name, context.metadata, { actor: context.actor });
            const root = resolveProjectDir(host.PROJECTS_DIR, project.id, context.metadata, { actor: context.actor });
            const buffer = await readBoundedProjectSourceBytes(filePath, root, MAX_PROTOTYPE_DEPENDENCY_BYTES);
            return { buffer, size: buffer.length };
          },
        }),
      });
    },
  });
  // Project outline: files grouped by purpose; curation is the append-only log
  // `.od-outline/log/` (versioned with the project, written only here, one
  // version per editing burst in its own history batch).
  const projectOutlineService = createProjectOutlineService({
    projectsRoot: host.PROJECTS_DIR,
    resolveProjectDir,
    listFiles: (context) => listFiles(host.PROJECTS_DIR, context.projectId, { metadata: context.metadata, actor: context.actor }),
    // `commitEdit` (with the label `kind:'edit'` reads) waits for a run in progress like any manual edit.
    recordHistory: (context, paths, label) => {
      const project = getProject(host.db, context.projectId);
      if (!project) return;
      // `batch: 'outline'`: never folded into the same person's pending page edits (own label, own version).
      host.projectHistory.commitEdit({ project, path: paths[0]!, extraPaths: paths.slice(1), kind: 'edit', label, actor: context.actor, batch: 'outline' });
    },
    // The summary is requirement `main`'s (the original document); page links are the worst
    // state across every requirement a page is linked to, from the outline's own listing.
    requirementsFacts: async (context, files) => {
      const { main: st, pageLinks } = await requirementsDocService.outlineFacts(context as never, files as never);
      return { summary: { status: st.status, current: st.current, pending: st.pending }, pageLinks };
    },
  });
  // A restore records a pending outline burst first, so the next op cannot resurrect curation the restore removed.
  host.projectHistory.addBeforeRestore?.((project, actor) => projectOutlineService.sealFor(project.id, actor));
  registerProjectOutlineRoutes(host.app, {
    ...projectCaptureRouteDeps,
    projectOutline: projectOutlineService,
    annotationSummaryFor: (req, projectId) => host.annotationSummaryReader.current?.(req, projectId) ?? Promise.resolve(null),
    awaitGitLabCloneReady: (req, project) => host.gitlabWarm.ready(req, project),
  });
  const resolveLivePublicSnapshot = async (
    project: { id: string; metadata?: Record<string, unknown> | null },
    reqId: string,
    page?: string,
    documentOnly?: boolean,
  ) => {
    const context = {
      projectId: project.id,
      metadata: project.metadata ?? null,
      actor: null,
      workspace: null,
      reqId,
    };
    const status = await requirementsDocService.status(context);
    if (!status.team) await host.projectHistory.flushEdits(project.id, null);
    return captureWorkbenchShareSnapshot({
      history: host.projectHistory,
      context,
      project,
      status,
      access: 'public',
      ...(documentOnly ? { documentOnly } : {}),
      ...(page ? { page } : {}),
      openWorkingRevision: async () => ({
        files: await listFiles(host.PROJECTS_DIR, project.id, { metadata: project.metadata, actor: null }),
        blob: async (name) => {
          const { filePath } = await resolveProjectFilePath(host.PROJECTS_DIR, project.id, name, project.metadata, { actor: null });
          const root = resolveProjectDir(host.PROJECTS_DIR, project.id, project.metadata, { actor: null });
          const buffer = await readBoundedProjectSourceBytes(filePath, root, MAX_PROTOTYPE_DEPENDENCY_BYTES);
          return { buffer, size: buffer.length };
        },
      }),
    });
  };
  return { projectSnapshotService, projectCaptureRouteDeps, projectFlowService, projectSpecService, ARCHIVE_HANDOFF_FACTS_TIMEOUT_MS, devHandoffService, requirementsDocService, projectOutlineService, resolveLivePublicSnapshot };
}
