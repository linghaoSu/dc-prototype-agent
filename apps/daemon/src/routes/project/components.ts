import type { Express, Request, Response } from 'express';
import type {
  AnnotatePageComponentsResponse,
  PageBasedOnResponse,
  PageComponentsResponse,
  ProjectFileVersion,
  ProjectFileVersionWarning,
} from '@open-design/contracts';
import { designTemplateSkeletonIds, isPageBasedOn, missingDesignTemplateRegions, summarizeDesignTemplateStructure } from '@open-design/contracts';
import type { RouteDeps } from '../../server-context.js';
import type { AuthorizeProjectRequest } from '../../collab/project-request-authority.js';
import type { RunActor } from '../../auth/principal.js';
import { headerValue } from '../../collab/workspace-resource-mutation.js';
import {
  loadDesignComponentCatalog,
  recognizeDesignComponents,
  summarizePageComponents,
} from '../../services/design-components/index.js';
import { withDesignTemplatePreviewUrl } from '../../services/design-templates/index.js';
import type { DesignTemplatePageLoader } from '../../services/design-templates/loader.js';

type ProjectRecord = {
  id: string;
  designSystemId?: string | null;
  metadata?: Record<string, unknown> | null;
};

export interface RegisterProjectComponentRoutesDeps extends RouteDeps<'db' | 'http' | 'paths' | 'projectStore' | 'projectFiles'> {
  authorizeProjectRequest: AuthorizeProjectRequest;
  /** Resolves to `false` (response already sent) when the requester may not write the project's files. */
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  /** Internal history/version paths are never pages. */
  rejectInternalVersionPath: (res: Response, relPath: string) => boolean;
  recordChore: (req: Request, project: ProjectRecord, relPath: string, title: string) => void;
  actorOf: (req: Request) => RunActor | null;
  /** True while a run is writing this project; the backfill then refuses rather than race it. */
  hasActiveRun?: (projectId: string) => boolean;
  /**
   * Runs `fn` under the page's HTML version lock. `ensureCurrent` records the
   * bytes as they are before the rewrite; `createVersion` records the rewrite.
   */
  withHtmlVersionLock: <T>(
    project: ProjectRecord,
    relPath: string,
    fn: (lock: {
      ensureCurrent: (content: string) => Promise<{ version: ProjectFileVersion | null; versionWarning?: ProjectFileVersionWarning }>;
      createVersion: (content: string, label: string) => Promise<{ version: ProjectFileVersion | null; versionWarning?: ProjectFileVersionWarning }>;
    }) => Promise<T>,
  ) => Promise<T>;
  /**
   * H3: resolves the template a page is based on through the requester's
   * design-system partition (A1), never from the sidecar's id alone; absent →
   * `/based-on` answers without template details.
   */
  loadDesignTemplatePage?: DesignTemplatePageLoader;
  /**
   * Preview-scope URL builder for package pages (`design-systems/preview-scope.ts`):
   * a sandboxed frame loads them without credentials. Absent → authenticated
   * `/static/` URLs.
   */
  designSystemPreviewUrlFor?: (req: Request, designSystemId: string) => (page: string) => string;
}

const HTML_FILE = /\.html?$/i;

/**
 * H2 component annotations.
 *
 *   GET  /api/projects/:id/files/<file>/components           — what the page uses
 *   POST /api/projects/:id/files/<file>/components/annotate  — backfill `data-od-component`
 *
 * Registered ahead of the catch-all file read so `…/components` is not read
 * as a file name. Mirrored by `od page components|annotate`.
 */
export function registerProjectComponentRoutes(app: Express, ctx: RegisterProjectComponentRoutesDeps): void {
  const { db } = ctx;
  const { sendApiError } = ctx.http;
  const { PROJECTS_DIR, DESIGN_SYSTEMS_DIR, USER_DESIGN_SYSTEMS_DIR } = ctx.paths;
  const { getProject } = ctx.projectStore;
  const { readProjectFile, writeProjectFile } = ctx.projectFiles;

  // Workspace scoping of the preview URL is the browser's job
  // (`workspaceResourceUrl`), so the daemon returns the bare path.
  const staticPreviewUrlFor = (designSystemId: string) => (previewPage: string): string => {
    const encodedPath = previewPage.split('/').map(encodeURIComponent).join('/');
    return `/api/design-systems/${encodeURIComponent(designSystemId)}/static/${encodedPath}`;
  };
  const previewUrlFor = (req: Request, designSystemId: string) =>
    (ctx.designSystemPreviewUrlFor ? ctx.designSystemPreviewUrlFor(req, designSystemId) : staticPreviewUrlFor(designSystemId));

  const workspaceIdOf = (req: Request): string | null =>
    headerValue(req, 'x-od-workspace-id') ?? (typeof req.query.workspaceId === 'string' ? req.query.workspaceId : null);

  async function loadPage(req: Request, res: Response, mode: 'read' | 'write', purpose: 'components' | 'based-on' = 'components'): Promise<{
    project: ProjectRecord;
    relPath: string;
    html: string;
    artifactManifest: unknown;
  } | null> {
    const params = req.params as unknown as { 0?: string; 1?: string };
    const projectId = String(params[0] ?? '');
    const relPath = String(params[1] ?? '');
    if (ctx.rejectInternalVersionPath(res, relPath)) return null;
    const project = getProject(db, projectId) as ProjectRecord | null;
    if (!project) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if (mode === 'read') {
      if (!await ctx.authorizeProjectRequest(req, res, project.id, { mode: 'read', allowNavigationQuery: true })) return null;
    } else if (!await ctx.enforceWriteFiles(req, res, project.id)) {
      return null;
    }
    if (project.metadata?.teamMirrorRevokedAt) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'not found');
      return null;
    }
    if (!HTML_FILE.test(relPath)) {
      sendApiError(res, 400, 'BAD_REQUEST', purpose === 'based-on'
        ? 'only an HTML page can be based on a template page'
        : 'component annotations are only available for HTML pages');
      return null;
    }
    let file: { buffer: Buffer; artifactManifest?: unknown };
    try {
      file = await readProjectFile(PROJECTS_DIR, project.id, relPath, project.metadata ?? undefined, { actor: ctx.actorOf(req) });
    } catch (err: any) {
      const status = err && err.code === 'ENOENT' ? 404 : 400;
      sendApiError(res, status, status === 404 ? 'FILE_NOT_FOUND' : 'BAD_REQUEST', String(err?.message ?? err));
      return null;
    }
    return { project, relPath, html: file.buffer.toString('utf8'), artifactManifest: file.artifactManifest ?? null };
  }

  // H3 — which template page (样板页) this page was started from, read from
  // the sidecar the run-end hook writes. Mirrored by `od page based-on`.
  app.get(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/based-on$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'read', 'based-on');
      if (!page) return;
      const metadata = (page.artifactManifest as { metadata?: Record<string, unknown> } | null)?.metadata;
      const basedOn = isPageBasedOn(metadata?.basedOn) ? metadata.basedOn : null;
      const body: PageBasedOnResponse = { file: page.relPath, basedOn, template: null };
      if (basedOn && ctx.loadDesignTemplatePage) {
        const detail = await ctx.loadDesignTemplatePage(basedOn.designSystemId, basedOn.templateId, page.project, ctx.actorOf(req)).catch(() => null);
        if (detail) {
          body.template = withDesignTemplatePreviewUrl(basedOn.designSystemId, detail.template, previewUrlFor(req, basedOn.designSystemId));
          const structure = summarizeDesignTemplateStructure(detail.html);
          body.missingRegions = missingDesignTemplateRegions(structure, page.html);
          body.skeletonRegions = designTemplateSkeletonIds(structure).length;
        }
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json(body);
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });

  app.get(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/components$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'read');
      if (!page) return;
      const workspaceId = workspaceIdOf(req);
      const designSystemId = page.project.designSystemId ?? null;
      const catalog = await loadDesignComponentCatalog({
        designSystemId,
        designSystemsRoot: DESIGN_SYSTEMS_DIR,
        userDesignSystemsRoot: USER_DESIGN_SYSTEMS_DIR,
        workspaceId,
      });
      // The listing reads marks only; it never guesses from selectors, so the
      // viewer and `od page components` agree with what is in the file.
      const recognized = recognizeDesignComponents(page.html, null);
      const summary = summarizePageComponents(recognized.elements, catalog, {
        ...(designSystemId ? { previewUrlFor: previewUrlFor(req, designSystemId) } : {}),
      });
      const body: PageComponentsResponse = {
        file: page.relPath,
        designSystemId,
        libs: summary.libs,
        components: summary.components,
        total: summary.total,
      };
      res.json(body);
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });

  app.post(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/components\/annotate$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'write');
      if (!page) return;
      const workspaceId = workspaceIdOf(req);
      const designSystemId = page.project.designSystemId ?? null;
      const catalog = await loadDesignComponentCatalog({
        designSystemId,
        designSystemsRoot: DESIGN_SYSTEMS_DIR,
        userDesignSystemsRoot: USER_DESIGN_SYSTEMS_DIR,
        workspaceId,
      });
      if (!catalog) {
        return sendApiError(res, 409, 'CONFLICT', 'this project has no design system with a component catalogue to recognize against');
      }
      if (ctx.hasActiveRun?.(page.project.id)) {
        return sendApiError(res, 409, 'CONFLICT', 'a run is still writing this project; recognize components once it finishes');
      }
      // Read, recognize and write inside the page's version lock so a manual
      // save landing at the same time cannot be lost, and the rewrite shows up
      // on the version timeline like any other edit.
      const { recognized, version, versionWarning } = await ctx.withHtmlVersionLock(page.project, page.relPath, async (lock) => {
        const current = await readProjectFile(PROJECTS_DIR, page.project.id, page.relPath, page.project.metadata ?? undefined, { actor: ctx.actorOf(req) });
        const html = current.buffer.toString('utf8');
        const recognized = recognizeDesignComponents(html, catalog);
        if (recognized.added === 0) return { recognized, version: null, versionWarning: undefined };
        await lock.ensureCurrent(html);
        await writeProjectFile(
          PROJECTS_DIR,
          page.project.id,
          page.relPath,
          Buffer.from(recognized.annotatedHtml, 'utf8'),
          { actor: ctx.actorOf(req) },
          page.project.metadata ?? undefined,
        );
        const captured = await lock.createVersion(recognized.annotatedHtml, 'Recognize components');
        return { recognized, version: captured.version, versionWarning: captured.versionWarning };
      });
      if (recognized.added > 0) {
        ctx.recordChore(req, page.project, page.relPath, `annotate components in ${page.relPath}`);
      }
      const summary = summarizePageComponents(recognized.elements, catalog, {
        ...(designSystemId ? { previewUrlFor: previewUrlFor(req, designSystemId) } : {}),
      });
      const body: AnnotatePageComponentsResponse = {
        file: page.relPath,
        designSystemId,
        added: recognized.added,
        existing: recognized.existing,
        components: summary.components,
        total: summary.total,
        written: recognized.added > 0,
        ...(version ? { version } : {}),
        ...(versionWarning ? { versionWarning } : {}),
      };
      res.json(body);
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });
}
