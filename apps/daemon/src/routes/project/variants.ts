import type { Express, Request, Response } from 'express';
import type {
  DesignConformanceReport,
  ProjectFileVersion,
  ProjectFileVersionWarning,
  VariantAxesResponse,
  VariantAxis,
  VariantCheckRequest,
  VariantDomOp,
  VariantPlanRequest,
  VariantPlanResponse,
  VariantsIndexResponse,
  PageVariantsIndex,
  ChatVariantExpansionState,
  VariantExpandRequest,
  VariantExpandResponse,
} from '@open-design/contracts';
import {
  PROJECT_DOCUMENT_PATH,
  SPEC_VARIANT_AXIS_ID,
  VARIANT_EXPANSION_LIMITS,
  buildVariantPlan,
  computeSpecCoverage,
  discoverComponentVariantAxes,
  discoverPageStates,
  discoverVariantAxes,
  injectVariantStatesScript,
  readVariantStatesTable,
  specStateSnapshotId,
  specVariantAxis,
} from '@open-design/contracts';
import type { DesignConformanceSources, SpecSnapshotRef, StateMachineBody, VariantSpecCoverage } from '@open-design/contracts';
import type { RouteDeps } from '../../server-context.js';
import type { AuthorizeProjectRequest } from '../../collab/project-request-authority.js';
import type { RunActor } from '../../auth/principal.js';
import { readAnalyticsContext, type AnalyticsContext } from '../../analytics.js';
import type { DesignConformanceService } from '../../services/design-conformance/index.js';

type ProjectRecord = {
  id: string;
  designSystemId?: string | null;
  metadata?: Record<string, unknown> | null;
};

export interface RegisterProjectVariantRoutesDeps extends RouteDeps<'db' | 'http' | 'paths' | 'projectStore' | 'projectFiles'> {
  authorizeProjectRequest: AuthorizeProjectRequest;
  enforceWriteFiles: (req: Request, res: Response, projectId: string) => Promise<boolean>;
  rejectInternalVersionPath: (res: Response, relPath: string) => boolean;
  recordChore: (req: Request, project: ProjectRecord, relPath: string, title: string) => void;
  actorOf: (req: Request) => RunActor | null;
  hasActiveRun?: (projectId: string) => boolean;
  withHtmlVersionLock: <T>(
    project: ProjectRecord,
    relPath: string,
    fn: (lock: {
      ensureCurrent: (content: string) => Promise<{ version: ProjectFileVersion | null; versionWarning?: ProjectFileVersionWarning }>;
      createVersion: (content: string, label: string) => Promise<{ version: ProjectFileVersion | null; versionWarning?: ProjectFileVersionWarning }>;
    }) => Promise<T>,
  ) => Promise<T>;
  /** Per-variant H1 report; absent → `/variants/check` is 404. */
  designConformance?: DesignConformanceService;
  /** Sidecar writer for `metadata.variants` (promoted states, manual axes). */
  patchArtifactManifestMetadata: (project: ProjectRecord, name: string, patch: Record<string, unknown>, actor: RunActor | null) => Promise<unknown>;
  /** H5 V2: the daemon-started run that adds states (server.ts `startVariantExpansionRun`); absent → `/expand` is 503. */
  startVariantExpansionRun?: (
    context: { projectId: string; metadata: Record<string, unknown> | null; actor: RunActor | null; workspace: unknown; analytics: AnalyticsContext | null },
    input: { file: string; mode: 'add-state' | 'copy-page'; states: ChatVariantExpansionState[]; conversationId: string | null; model: string | null; agentId: string | null },
  ) => Promise<VariantExpandResponse>;
  /** GitLab-backed projects: wait for the requester's clone before the first read (review item 9). */
  awaitGitLabCloneReady?: (req: Request, project: { id: string; metadata?: unknown }) => Promise<void>;
  /** H5 V3: the requirement spec's state machine for a page (A2 axis + coverage) and the host-recorded `pageState` / `snapshot` (D4). */
  projectSpec?: {
    stateMachineForFile(ctx: SpecRouteContext, file: string): Promise<{ screenId: string; screenTitle: string; stateMachine: StateMachineBody } | null>;
    patchSpecStates(ctx: SpecRouteContext, patches: Array<{ screenId: string; stateId: string; pageState?: string | null; snapshot?: SpecSnapshotRef | null }>): Promise<unknown>;
  };
  /** H5 V3: capture the spec document's snapshot figures (the state screenshots). */
  specSnapshots?: { sync(ctx: SpecRouteContext, input: { doc: string; ids?: string[]; force?: boolean }): Promise<unknown> };
  /** The spec/snapshot services' request context (actor + workspace binding). */
  specContextFor: (req: Request, project: ProjectRecord) => SpecRouteContext;
  /** H5 V3 A3: the project design system's fixture + manifest; null when it has none. */
  loadDesignSystemSources?: (project: ProjectRecord, actor: RunActor | null) => Promise<DesignConformanceSources | null>;
}

export interface SpecRouteContext {
  projectId: string;
  metadata: unknown;
  actor: RunActor | null;
  workspace: { workspaceId: string; workspaceMemberId: string } | null;
}

const HTML_FILE = /\.html?$/i;
const MAX_CHECK_HTML_BYTES = 2 * 1024 * 1024;

function isVariantsIndex(value: unknown): value is PageVariantsIndex {
  return Boolean(value) && typeof value === 'object' && (value as { version?: unknown }).version === 1 && Array.isArray((value as { states?: unknown }).states);
}

/**
 * H5 variant expansion (V1).
 *
 *   GET  …/files/<file>/variants          — saved index + discovered states + axes
 *   GET  …/files/<file>/variants/axes     — axes the page offers (controls, states, manual)
 *   POST …/files/<file>/variants/plan     — the pruned Cartesian plan for chosen values
 *   POST …/files/<file>/variants/check    — H1 report for one variant's DOM
 *   POST …/files/<file>/variants/promote  — write the deterministic states script into the page
 *
 * Registered ahead of the catch-all file read. Mirrored by `od page expand|variants`.
 */
export function registerProjectVariantRoutes(app: Express, ctx: RegisterProjectVariantRoutesDeps): void {
  const { db } = ctx;
  const { sendApiError } = ctx.http;
  const { PROJECTS_DIR } = ctx.paths;
  const { getProject } = ctx.projectStore;
  const { readProjectFile, writeProjectFile } = ctx.projectFiles;

  async function loadPage(req: Request, res: Response, mode: 'read' | 'write'): Promise<{ project: ProjectRecord; relPath: string; html: string; index: PageVariantsIndex | null } | null> {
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
      sendApiError(res, 400, 'BAD_REQUEST', 'only an HTML page can be expanded into states');
      return null;
    }
    if (ctx.awaitGitLabCloneReady) await ctx.awaitGitLabCloneReady(req, project);
    let file: { buffer: Buffer; artifactManifest?: unknown };
    try {
      file = await readProjectFile(PROJECTS_DIR, project.id, relPath, project.metadata ?? undefined, { actor: ctx.actorOf(req) });
    } catch (err: any) {
      const status = err && err.code === 'ENOENT' ? 404 : 400;
      sendApiError(res, status, status === 404 ? 'FILE_NOT_FOUND' : 'BAD_REQUEST', String(err?.message ?? err));
      return null;
    }
    const metadata = (file.artifactManifest as { metadata?: Record<string, unknown> } | null | undefined)?.metadata;
    const index = isVariantsIndex(metadata?.variants) ? metadata!.variants : null;
    return { project, relPath, html: file.buffer.toString('utf8'), index };
  }

  /**
   * Every axis the page offers: its controls and declared states (V1), the
   * requirement spec's state machine with its coverage (V3 A2) and, last and
   * off by default, modifier classes from the design system's fixture for the
   * components the page marks (V3 A3). The spec and fixture reads are best
   * effort: a page without a spec screen or a project without a fixture simply
   * has fewer axes.
   */
  async function axesOf(req: Request, page: { project: ProjectRecord; relPath: string; html: string; index: PageVariantsIndex | null }): Promise<{ axes: VariantAxis[]; pageStates: string[]; specCoverage: VariantSpecCoverage | null; specScreenId?: string }> {
    const { html, index } = page;
    const pageStates = discoverPageStates(html);
    const pageStateLabels = Object.fromEntries((index?.states ?? []).filter((entry) => entry.label).map((entry) => [entry.state, entry.label!]));
    const axes = discoverVariantAxes(html, { pageStates, pageStateLabels, ...(index?.manualAxes ? { manualAxes: index.manualAxes } : {}) });
    let specCoverage: VariantSpecCoverage | null = null;
    if (ctx.projectSpec) {
      const machine = await ctx.projectSpec.stateMachineForFile(ctx.specContextFor(req, page.project), page.relPath).catch(() => null);
      if (machine) {
        const indexed = new Map((index?.states ?? []).map((entry) => [entry.state, entry]));
        const copies = (index?.copies ?? []).map((copy) => copy.state);
        specCoverage = computeSpecCoverage(machine, [...new Set([...pageStates, ...copies])].map((state) => {
          const entry = indexed.get(state);
          return entry ? { state, source: entry.source, ...(entry.axes ? { axes: entry.axes } : {}) } : state;
        }));
        const axis = specVariantAxis(specCoverage);
        // The spec axis outranks the controls (`defaultSelectedAxes`), right after the page's own states.
        if (axis) axes.splice(axes.findIndex((candidate) => candidate.source !== 'page-state'), 0, axis);
      }
    }
    if (ctx.loadDesignSystemSources && /data-od-component=/.test(html)) {
      const sources = await ctx.loadDesignSystemSources(page.project, ctx.actorOf(req)).catch(() => null);
      if (sources?.componentsHtml && sources.componentsManifestJson) {
        try {
          const manifest = JSON.parse(sources.componentsManifestJson) as { components?: Array<{ name: string; lib?: string | null; fixture?: string | null; displayName?: string | null }> };
          axes.push(...discoverComponentVariantAxes({ html, fixtureHtml: sources.componentsHtml, manifest: { components: manifest.components ?? [] } }));
        } catch { /* a manifest that does not parse offers no component axes */ }
      }
    }
    return { axes, pageStates, specCoverage, ...(specCoverage ? { specScreenId: specCoverage.screenId } : {}) };
  }

  app.get(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'read');
      if (!page) return;
      const { axes, pageStates, specCoverage } = await axesOf(req, page);
      const body: VariantsIndexResponse = { file: page.relPath, index: page.index, discoveredStates: pageStates, axes, specCoverage };
      res.setHeader('Cache-Control', 'no-store');
      res.json(body);
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });

  app.get(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants\/axes$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'read');
      if (!page) return;
      const { axes, pageStates, specCoverage, specScreenId } = await axesOf(req, page);
      const body: VariantAxesResponse = { file: page.relPath, axes, pageStates, specCoverage, ...(specScreenId ? { specScreenId } : {}) };
      res.setHeader('Cache-Control', 'no-store');
      res.json(body);
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });

  app.post(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants\/plan$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'read');
      if (!page) return;
      const request = (req.body ?? {}) as Partial<VariantPlanRequest>;
      if (!Array.isArray(request.axes) || request.axes.some((pick) => !pick || typeof pick.id !== 'string' || !Array.isArray(pick.values))) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'axes must be [{ id, values[] }]');
      }
      const { axes } = await axesOf(req, page);
      const cap = typeof request.limits?.variants === 'number' && request.limits.variants > 0 ? Math.floor(request.limits.variants) : undefined;
      const plan: VariantPlanResponse = buildVariantPlan({
        file: page.relPath,
        axes,
        selection: request.axes.map((pick) => ({ id: pick.id, values: pick.values.filter((value): value is string => typeof value === 'string') })),
        ...(cap !== undefined ? { cap } : {}),
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(plan);
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });

  if (ctx.designConformance) {
    const designConformance = ctx.designConformance;
    app.post(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants\/check$/iu, async (req, res) => {
      try {
        const page = await loadPage(req, res, 'read');
        if (!page) return;
        const request = (req.body ?? {}) as Partial<VariantCheckRequest>;
        if (typeof request.state !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(request.state)) {
          return sendApiError(res, 400, 'BAD_REQUEST', 'state is required');
        }
        if (typeof request.html !== 'string' || request.html.length === 0) {
          return sendApiError(res, 400, 'BAD_REQUEST', 'html is required');
        }
        if (Buffer.byteLength(request.html, 'utf8') > MAX_CHECK_HTML_BYTES) {
          return sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', 'variant html is too large to check');
        }
        const designSystemId = designConformance.designSystemIdFor(page.project);
        const report: DesignConformanceReport | null = designSystemId
          ? await designConformance.check({
            html: request.html,
            designSystemId,
            project: page.project,
            actor: ctx.actorOf(req),
            file: `${page.relPath}?od-state=${request.state}`,
          })
          : null;
        res.setHeader('Cache-Control', 'no-store');
        res.json({ file: page.relPath, state: request.state, designSystemId, report, ...(report ? {} : { reason: designSystemId ? 'design-system-unavailable' : 'no-design-system' }) });
      } catch (err: any) {
        sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
      }
    });
  }

  app.post(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants\/promote$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'write');
      if (!page) return;
      if (page.project.metadata?.importedFrom === 'folder') {
        return sendApiError(res, 409, 'CONFLICT', 'pages in an imported folder are not rewritten; this page cannot take promoted states');
      }
      if (ctx.hasActiveRun?.(page.project.id)) {
        return sendApiError(res, 409, 'CONFLICT', 'a run is still writing this project; promote the state once it finishes');
      }
      const body = (req.body ?? {}) as { states?: unknown };
      const incoming = Array.isArray(body.states) ? body.states : [];
      const states: Array<{ state: string; label?: string; axes?: Record<string, string>; ops: VariantDomOp[] }> = [];
      for (const entry of incoming) {
        const record = entry as { state?: unknown; label?: unknown; axes?: unknown; ops?: unknown };
        if (typeof record.state !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(record.state)) {
          return sendApiError(res, 400, 'BAD_REQUEST', 'each state needs a legal name');
        }
        if (!Array.isArray(record.ops) || record.ops.some((op) => !op || typeof (op as { kind?: unknown }).kind !== 'string' || typeof (op as { selector?: unknown }).selector !== 'string')) {
          return sendApiError(res, 400, 'BAD_REQUEST', 'each state needs ops[] with kind and selector');
        }
        states.push({
          state: record.state,
          ...(typeof record.label === 'string' ? { label: record.label } : {}),
          ...(record.axes && typeof record.axes === 'object' ? { axes: record.axes as Record<string, string> } : {}),
          ops: record.ops as VariantDomOp[],
        });
      }
      if (states.length === 0 || states.length > VARIANT_EXPANSION_LIMITS.hardCap) {
        return sendApiError(res, 400, 'BAD_REQUEST', `states must hold 1–${VARIANT_EXPANSION_LIMITS.hardCap} entries`);
      }
      const merged = new Map<string, { state: string; ops: VariantDomOp[] }>();
      // Earlier promoted states keep their ops only if the page still carries them; the
      // page's own script table is the truth, so re-read it from the current html.
      for (const [state, ops] of Object.entries(readVariantStatesTable(page.html) ?? {})) merged.set(state, { state, ops });
      for (const entry of states) merged.set(entry.state, { state: entry.state, ops: entry.ops });

      const { version, versionWarning } = await ctx.withHtmlVersionLock(page.project, page.relPath, async (lock) => {
        const current = await readProjectFile(PROJECTS_DIR, page.project.id, page.relPath, page.project.metadata ?? undefined, { actor: ctx.actorOf(req) });
        const html = current.buffer.toString('utf8');
        const next = injectVariantStatesScript(html, [...merged.values()]);
        if (next === html) return { version: null, versionWarning: undefined };
        await lock.ensureCurrent(html);
        await writeProjectFile(PROJECTS_DIR, page.project.id, page.relPath, Buffer.from(next, 'utf8'), { actor: ctx.actorOf(req) }, page.project.metadata ?? undefined);
        return lock.createVersion(next, 'promote page states');
      });
      ctx.recordChore(req, page.project, page.relPath, 'promote page states');

      const at = new Date().toISOString();
      const nextIndex: PageVariantsIndex = {
        version: 1,
        states: [
          ...(page.index?.states ?? []).filter((entry) => entry.source !== 'promoted' || !states.some((s) => s.state === entry.state)),
          ...states.map((entry) => ({ state: entry.state, ...(entry.label ? { label: entry.label } : {}), ...(entry.axes ? { axes: entry.axes } : {}), source: 'promoted' as const, at })),
        ],
        ...(page.index?.copies ? { copies: page.index.copies } : {}),
        ...(page.index?.manualAxes ? { manualAxes: page.index.manualAxes } : {}),
      };
      await ctx.patchArtifactManifestMetadata(page.project, page.relPath, { variants: nextIndex }, ctx.actorOf(req));
      // D4: a promoted variant that stands for a spec state records itself on that state.
      const mapped = await recordSpecPageStates(req, page, states);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ file: page.relPath, states: nextIndex.states, written: version !== null, ...(version ? { version } : {}), ...(versionWarning ? { versionWarning } : {}), ...(mapped.length > 0 ? { specStates: mapped } : {}) });
    } catch (err: any) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String(err?.message ?? err));
    }
  });

  /**
   * D4 write-back: for each state whose axes name a spec state (`axes.spec`),
   * record `pageState` on that spec state. The spec axis maps covered states to
   * the page's own name, so only values that are spec state ids (the ones the
   * agent or a promotion just made real) need recording. Best effort: a page
   * outside the spec, or a spec the requester cannot edit, records nothing.
   */
  async function recordSpecPageStates(req: Request, page: { project: ProjectRecord; relPath: string }, states: Array<{ state: string; axes?: Record<string, string> }>): Promise<Array<{ stateId: string; pageState: string }>> {
    if (!ctx.projectSpec) return [];
    const machine = await ctx.projectSpec.stateMachineForFile(ctx.specContextFor(req, page.project), page.relPath).catch(() => null);
    if (!machine) return [];
    const mapped: Array<{ stateId: string; pageState: string }> = [];
    for (const entry of states) {
      const specValue = entry.axes?.[SPEC_VARIANT_AXIS_ID];
      const spec = specValue ? machine.stateMachine.states.find((state) => state.id === specValue) : undefined;
      if (!spec || spec.pageState === entry.state) continue;
      mapped.push({ stateId: spec.id, pageState: entry.state });
    }
    if (mapped.length === 0) return [];
    try {
      // One spec write for the whole promotion.
      await ctx.projectSpec.patchSpecStates(ctx.specContextFor(req, page.project), mapped.map((entry) => ({ screenId: machine.screenId, stateId: entry.stateId, pageState: entry.pageState })));
      return mapped;
    } catch (err) {
      console.warn(`[variant-expansion] pageState for ${mapped.map((entry) => entry.stateId).join(', ')} not recorded: ${String((err as Error)?.message ?? err)}`);
      return [];
    }
  }

  // H5 V3 — "screenshot into the requirement spec": attach a page state to its
  // spec state as a snapshot reference, then capture it through the spec
  // snapshot service (the same figures, lock and `od-snapshots/` images the
  // annotations snapshots use; no second image store).
  app.post(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants\/snapshots$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'write');
      if (!page) return;
      if (!ctx.projectSpec || !ctx.specSnapshots) return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'requirement-spec snapshots are not available on this daemon');
      const body = (req.body ?? {}) as { states?: unknown; viewport?: unknown };
      const incoming = Array.isArray(body.states) ? body.states : [];
      if (incoming.length === 0 || incoming.length > VARIANT_EXPANSION_LIMITS.variants) return sendApiError(res, 400, 'BAD_REQUEST', `states must hold 1–${VARIANT_EXPANSION_LIMITS.variants} entries`);
      const viewport = body.viewport && typeof body.viewport === 'object' ? body.viewport as { width?: unknown; height?: unknown } : {};
      const width = typeof viewport.width === 'number' && viewport.width >= 240 && viewport.width <= 3840 ? Math.round(viewport.width) : 1280;
      const height = typeof viewport.height === 'number' && viewport.height >= 240 && viewport.height <= 3840 ? Math.round(viewport.height) : 960;
      const specCtx = ctx.specContextFor(req, page.project);
      const machine = await ctx.projectSpec.stateMachineForFile(specCtx, page.relPath);
      if (!machine) return sendApiError(res, 404, 'SPEC_SCREEN_NOT_FOUND', 'this page is not a screen of the requirement spec, or its screen has no state machine');
      const present = new Set([...discoverPageStates(page.html), ...(page.index?.copies ?? []).map((copy) => copy.state)]);
      const attached: Array<{ stateId: string; pageState: string; snapshotId: string }> = [];
      const patches: Array<{ screenId: string; stateId: string; pageState: string; snapshot: SpecSnapshotRef }> = [];
      for (const entry of incoming) {
        const record = entry as { state?: unknown; specStateId?: unknown };
        if (typeof record.state !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(record.state)) return sendApiError(res, 400, 'BAD_REQUEST', 'each entry needs a legal page state');
        if (!present.has(record.state)) return sendApiError(res, 409, 'VARIANT_STATE_NOT_ADDRESSABLE', `the page cannot show ${record.state} by name yet; promote it or let the agent build it first`);
        // Which spec state: the caller says, or the spec already says (an explicit
        // `pageState`). A name heuristic is never frozen into an explicit mapping here.
        const spec = typeof record.specStateId === 'string'
          ? machine.stateMachine.states.find((state) => state.id === record.specStateId)
          : machine.stateMachine.states.find((state) => state.pageState === record.state);
        if (!spec) return sendApiError(res, 400, 'SPEC_STATE_REQUIRED', `say which spec state ${record.state} shows (specStateId); the spec does not map it yet`);
        const snapshotId = specStateSnapshotId(machine.screenId, spec.id);
        patches.push({ screenId: machine.screenId, stateId: spec.id, pageState: record.state, snapshot: { id: snapshotId, src: page.relPath, state: record.state, selector: null, viewport: { width, height } } });
        attached.push({ stateId: spec.id, pageState: record.state, snapshotId });
      }
      // One spec write for the batch.
      await ctx.projectSpec.patchSpecStates(specCtx, patches);
      let captured: unknown = null;
      try {
        captured = await ctx.specSnapshots.sync(specCtx, { doc: PROJECT_DOCUMENT_PATH, ids: attached.map((entry) => entry.snapshotId) });
      } catch (err) {
        // The references are in the spec either way; a missing browser only delays the picture.
        captured = { error: String((err as Error)?.message ?? err) };
      }
      ctx.recordChore(req, page.project, page.relPath, 'attach page states to the requirement spec');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ file: page.relPath, screenId: machine.screenId, attached, captured });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      sendApiError(res, status, typeof err?.code === 'string' && status !== 500 ? err.code : 'INTERNAL_ERROR', String(err?.message ?? err), err?.details && typeof err.details === 'object' ? { details: err.details } : {});
    }
  });

  // H5 V2 — start the agent run that adds states the page cannot show. The
  // route validates the request (≤8 legal states, a mode the project allows)
  // and hands the run to the one daemon starter; the prompt rules and the
  // run-end verification live with the run, not here.
  app.post(/^\/api\/projects\/([^/]+)\/files\/(.+\.html?)\/variants\/expand$/iu, async (req, res) => {
    try {
      const page = await loadPage(req, res, 'write');
      if (!page) return;
      if (!ctx.startVariantExpansionRun) return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'page-state runs are not available on this daemon');
      const body = (req.body ?? {}) as Partial<VariantExpandRequest>;
      const mode = body.mode ?? 'add-state';
      if (mode !== 'add-state' && mode !== 'copy-page') return sendApiError(res, 400, 'BAD_REQUEST', 'mode must be add-state or copy-page');
      const incoming = Array.isArray(body.states) ? body.states : [];
      if (incoming.length === 0) return sendApiError(res, 400, 'BAD_REQUEST', 'states[] is required');
      if (incoming.length > VARIANT_EXPANSION_LIMITS.agentStatesPerRun) {
        return sendApiError(res, 400, 'VARIANT_STATES_LIMIT', `at most ${VARIANT_EXPANSION_LIMITS.agentStatesPerRun} states per run; split the rest into another run`);
      }
      const states: ChatVariantExpansionState[] = [];
      for (const entry of incoming) {
        const record = entry as Partial<ChatVariantExpansionState>;
        if (typeof record.state !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(record.state)) return sendApiError(res, 400, 'BAD_REQUEST', 'each state needs a legal name');
        if (states.some((known) => known.state === record.state)) return sendApiError(res, 400, 'BAD_REQUEST', `state ${record.state} is listed twice`);
        const axes = record.axes && typeof record.axes === 'object' && !Array.isArray(record.axes)
          ? Object.fromEntries(Object.entries(record.axes).filter(([, value]) => typeof value === 'string').slice(0, VARIANT_EXPANSION_LIMITS.axes)) as Record<string, string>
          : {};
        states.push({
          state: record.state,
          label: typeof record.label === 'string' && record.label.trim() ? record.label.trim().slice(0, 200) : record.state,
          axes,
          ...(typeof record.hint === 'string' && record.hint.trim() ? { hint: record.hint.trim().slice(0, 1000) } : {}),
        });
      }
      // Imported-folder pages are never rewritten (the same rule as promote): their states can only be copies.
      if (mode === 'add-state' && page.project.metadata?.importedFrom === 'folder') {
        return sendApiError(res, 409, 'VARIANT_MODE_UNSUPPORTED', 'pages in an imported folder are not rewritten; use copy-page for this page');
      }
      // A state the page already has is not something to ask the agent for.
      const present = new Set([...discoverPageStates(page.html), ...(page.index?.copies ?? []).map((copy) => copy.state)]);
      const already = states.filter((entry) => present.has(entry.state)).map((entry) => entry.state);
      if (already.length === states.length) return sendApiError(res, 409, 'VARIANT_STATES_PRESENT', `the page already has ${already.join(', ')}`);
      if (ctx.hasActiveRun?.(page.project.id)) {
        return sendApiError(res, 409, 'CONFLICT', 'a run is still writing this project; add states once it finishes');
      }
      const response = await ctx.startVariantExpansionRun(
        { projectId: page.project.id, metadata: page.project.metadata ?? null, actor: ctx.actorOf(req), workspace: undefined, analytics: readAnalyticsContext(req) },
        { file: page.relPath, mode, states: states.filter((entry) => !present.has(entry.state)), conversationId: typeof body.conversationId === 'string' ? body.conversationId : null, model: typeof body.model === 'string' ? body.model : null, agentId: typeof body.agentId === 'string' && body.agentId ? body.agentId : null },
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ...response, ...(already.length > 0 ? { alreadyPresent: already } : {}) });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      sendApiError(res, status, typeof err?.code === 'string' && status !== 500 ? err.code : 'INTERNAL_ERROR', String(err?.message ?? err), err?.details && typeof err.details === 'object' ? { details: err.details } : {});
    }
  });
}
