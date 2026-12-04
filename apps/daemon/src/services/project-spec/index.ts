// H4 — the requirement-spec service: reads the spec and its draft, computes
// the outdated report, renders the document, merges a draft and handles the
// two manual edits (remove screen, patch question). Pure logic lives in
// `@open-design/contracts`; this file does the I/O and the history/event
// plumbing. Every method takes the same request/run context as the snapshot
// and Flow services, so routes reuse `projectCaptureRouteContext`.

import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  PROJECT_DOCUMENT_PATH,
  PROJECT_SPEC_DRAFT_PATH,
  PROJECT_SPEC_LAST_MERGE_PATH,
  PROJECT_SPEC_LEGACY_DOCUMENT_PATH,
  PROJECT_SPEC_LOCK_PATH,
  PROJECT_SPEC_OUTDATED_CACHE_PATH,
  PROJECT_SPEC_PAGE_SKELETON_LIMIT,
  PROJECT_SPEC_PATH,
  ProjectSpecSchema,
  SECTION_ID_RE,
  allSections,
  buildProjectSpecRequestPromptWithinBudget,
  collectQuestionFormAnswers,
  computeSpecOutdated,
  deriveArchifyDocuments,
  findSection,
  isSafeSpecPagePath,
  legacyDocumentTextForPrompt,
  mergeProjectSpecDraft,
  pageSkeletonForPrompt,
  parseSpecSnapshotLock,
  renderProjectSpecHtml,
  sectionFingerprint,
  sourceFiles,
  sourceVersionIds,
  specFingerprint,
  specSnapshotLockPath,
  type AnySection,
  type ArchifyDocument,
  type ComponentRef,
  type DesignComponentCatalog,
  type MergeProjectSpecResult,
  type OutdatedFacts,
  type ProjectFlowResponse,
  type ProjectSpec,
  type ProjectSpecLastMerge,
  type ProjectSpecPromptPage,
  type ProjectSpecQuestionAnswer,
  type ProjectSpecQuestionPatchRequest,
  type ProjectSpecRequest,
  type ProjectSpecUpdateRequest,
  type SpecFlowFacts,
  type SpecMergeIssue,
  type SpecOutdatedCache,
  type SpecOutdatedReport,
  type SpecSnapshotRef,
  type StateMachineBody,
} from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import type { ProjectFileWriteOptions } from '../../projects.js';
import { DAEMON_STAGING_FILE_PREFIX } from '../../project-ignored-dirs.js';
import { createPrototypeFingerprinter } from '../prototype-dependencies.js';
import type { ProjectHistoryService } from '../project-history/index.js';
import { readPageFacts } from './pages.js';
import { isProjectSpecOwnedPath } from './paths.js';
import { isProtectedRequirementsPath } from '../requirements-doc/protected.js';

/** Same shape as `SpecSnapshotContext`: one authorized requester or run. */
export interface ProjectSpecContext {
  projectId: string;
  metadata: unknown;
  actor: RunActor | null;
  workspace: { workspaceId: string; workspaceMemberId: string } | null;
  assertAuthorized?: () => Promise<void>;
}

export class ProjectSpecError extends Error {
  constructor(readonly code: 'SPEC_NOT_FOUND' | 'SPEC_INVALID' | 'SPEC_SECTION_NOT_FOUND' | 'SPEC_SCREEN_NOT_FOUND' | 'SPEC_QUESTION_NOT_FOUND' | 'SPEC_STATE_NOT_FOUND' | 'SPEC_BASE_STALE' | 'SPEC_UPDATE_BUSY' | 'BAD_REQUEST' | 'CONFLICT', readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface ProjectSpecServiceDeps {
  projectsRoot: string;
  readProjectFile: (root: string, id: string, name: string, metadata?: unknown, opts?: unknown) => Promise<{ buffer: Buffer }>;
  writeProjectFile: (root: string, id: string, name: string, body: string | Buffer, opts?: ProjectFileWriteOptions, metadata?: unknown) => Promise<unknown>;
  deleteProjectFile?: (root: string, id: string, name: string, metadata?: unknown, opts?: unknown) => Promise<unknown>;
  /** The project's directory for the requester (clone on a multi-user daemon); reserved files are read/written here. */
  resolveProjectDir: (root: string, id: string, metadata?: unknown, opts?: { actor?: RunActor | null }) => string;
  flow: { status: (ctx: ProjectSpecContext) => Promise<ProjectFlowResponse> };
  projectHistory: Pick<ProjectHistoryService, 'list' | 'compare' | 'blob' | 'available'> | null;
  componentCatalog: (ctx: ProjectSpecContext) => Promise<DesignComponentCatalog | null>;
  /** Records a manual edit of the spec files as one `edit` version. */
  recordHistory?: (ctx: ProjectSpecContext, paths: string[], title: string) => Promise<void>;
  /** Renders Archify documents in memory (best-effort; a failed document is simply absent). Absent = no diagrams. */
  renderDiagrams?: (docs: ArchifyDocument[]) => Promise<RenderedSpecDiagram[]>;
  emitProjectEvent?: (projectId: string, payload: Record<string, unknown>) => void;
  clock?: () => number;
  /** §7.4: the conversation's messages in order, so a generation run can carry the `<question-form>` answers given since the last merge. */
  conversationMessages?: (conversationId: string) => Array<{ id: string; role: string; content: string }>;
  /** Reference documents (markdown briefs, document-kind files) a full generation should read; project-relative paths. */
  referenceDocuments?: (ctx: ProjectSpecContext) => Promise<string[]>;
}

/** Distinct version ids compared per report; past this, references fall back to fingerprints. */
export const SPEC_OUTDATED_COMPARE_LIMIT = 16;

export interface MergeDraftInput {
  request: ProjectSpecRequest;
  run: { id: string; agentId: string; startVersionId: string | null; assistantMessageId?: string | null; conversationId?: string | null };
  /** The draft file's text; undefined = read `od-spec/draft.json`, null = the run wrote none. */
  draftText?: string | null;
  /** §7.1: the legacy document to rename to `docs/project.spec.v1.html` once the merge wrote a spec. */
  migrateFrom?: string | null;
}

/** What `POST /spec/update` hands the run starter: the composed user message plus the facts the merge needs later. */
export interface PreparedSpecUpdate {
  request: ProjectSpecRequest;
  prompt: string;
  /** Short human line for the conversation's user row (the prompt itself is tens of KiB). */
  summary: string;
  startVersionId: string | null;
  /** The Flow digest the request was composed against; a summary can only be judged against it. */
  flowSourceDigest: string;
  migrateFrom: string | null;
  legacyHtml: boolean;
  /** Pages whose skeleton was cut below the per-page cap to fit the request budget. */
  truncatedPages: string[];
}

export interface SpecDraftLock { runId: string; at: string }

/** A rendered Archify diagram ready to be written next to the document. */
export interface RenderedSpecDiagram { sectionId: string; output: string; html: string }

export interface ReadSpecOptions { section?: string | null; screen?: string | null }

export function createProjectSpecService(deps: ProjectSpecServiceDeps) {
  const { projectsRoot } = deps;
  const now = () => new Date(deps.clock?.() ?? Date.now()).toISOString();

  async function readText(ctx: ProjectSpecContext, name: string): Promise<string | null> {
    try {
      const file = await deps.readProjectFile(projectsRoot, ctx.projectId, name, ctx.metadata, { actor: ctx.actor });
      return file.buffer.toString('utf8');
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT') return null;
      if (error && typeof error === 'object' && 'statusCode' in error && (error as { statusCode?: number }).statusCode === 404) return null;
      return null;
    }
  }

  function reservedPath(ctx: ProjectSpecContext, rel: string): string {
    const dir = deps.resolveProjectDir(projectsRoot, ctx.projectId, ctx.metadata, { actor: ctx.actor });
    return path.join(dir, ...rel.split('/'));
  }

  async function readReserved(ctx: ProjectSpecContext, rel: string): Promise<string | null> {
    try { return await fs.readFile(reservedPath(ctx, rel), 'utf8'); }
    catch (error) { if ((error as { code?: string }).code === 'ENOENT') return null; throw error; }
  }

  async function writeReserved(ctx: ProjectSpecContext, rel: string, body: string): Promise<void> {
    const target = reservedPath(ctx, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Two reads of the same report (the entry badge and the viewer) can recompute
    // in the same millisecond; the random tail keeps their staging files apart.
    const staging = path.join(path.dirname(target), `${DAEMON_STAGING_FILE_PREFIX}${path.basename(target)}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`);
    try {
      await fs.writeFile(staging, body, 'utf8');
      await fs.rename(staging, target);
    } catch (error) {
      await fs.rm(staging, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function removeReserved(ctx: ProjectSpecContext, rel: string): Promise<void> {
    await fs.rm(reservedPath(ctx, rel), { force: true }).catch(() => undefined);
  }

  // ------------------------------------------------------------- read ----

  /** The spec file as it is, or null when absent; invalid JSON/structure throws `SPEC_INVALID`. */
  async function readSpec(ctx: ProjectSpecContext): Promise<{ spec: ProjectSpec; raw: string } | null> {
    const raw = await readText(ctx, PROJECT_SPEC_PATH);
    if (raw === null) return null;
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch { throw new ProjectSpecError('SPEC_INVALID', 422, `${PROJECT_SPEC_PATH} is not valid JSON`); }
    const parsed = ProjectSpecSchema.safeParse(value);
    if (!parsed.success) throw new ProjectSpecError('SPEC_INVALID', 422, `${PROJECT_SPEC_PATH} does not match the requirement spec schema`, { issues: parsed.error.issues.slice(0, 20) });
    return { spec: parsed.data, raw };
  }

  async function hasLegacyHtml(ctx: ProjectSpecContext): Promise<boolean> {
    return (await readText(ctx, PROJECT_DOCUMENT_PATH)) !== null;
  }

  function subset(spec: ProjectSpec, options: ReadSpecOptions): ProjectSpec | Record<string, unknown> {
    if (options.section) {
      const entry = allSections(spec).find(({ section }) => section.id === options.section);
      if (!entry) throw new ProjectSpecError('SPEC_SECTION_NOT_FOUND', 404, `section ${options.section} is not in the spec`);
      return { version: spec.version, projectId: spec.projectId, fingerprint: spec.fingerprint, section: entry.section, ...(entry.screen ? { screen: { id: entry.screen.id, title: entry.screen.title, file: entry.screen.file } } : {}) };
    }
    if (options.screen) {
      const screen = spec.screens.find((s) => s.id === options.screen);
      if (!screen) throw new ProjectSpecError('SPEC_SCREEN_NOT_FOUND', 404, `screen ${options.screen} is not in the spec`);
      return { version: spec.version, projectId: spec.projectId, fingerprint: spec.fingerprint, meta: spec.meta, screen };
    }
    return spec;
  }

  async function read(ctx: ProjectSpecContext, options: ReadSpecOptions = {}): Promise<ProjectSpec | Record<string, unknown>> {
    await ctx.assertAuthorized?.();
    const loaded = await readSpec(ctx);
    if (!loaded) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec', { legacyHtml: await hasLegacyHtml(ctx) });
    return subset(loaded.spec, options);
  }

  // ------------------------------------------------------------ facts ----

  function flowFacts(flow: ProjectFlowResponse): SpecFlowFacts {
    return { sourceDigest: flow.sourceDigest, nodes: flow.nodes, edges: flow.edges };
  }

  async function pageFacts(ctx: ProjectSpecContext, files: readonly string[], catalog: DesignComponentCatalog | null) {
    const elementIdsByFile = new Map<string, Set<string>>();
    const presence = new Map<string, Set<string> | null>();
    const componentIndex = new Map<string, (elementId: string) => ComponentRef | null>();
    const fingerprint = createPrototypeFingerprinter(async (name) => {
      try { return (await deps.readProjectFile(projectsRoot, ctx.projectId, name, ctx.metadata, { actor: ctx.actor })).buffer; }
      catch { return null; }
    });
    const fingerprints = new Map<string, string | null>();
    for (const file of new Set(files)) {
      const html = await readText(ctx, file);
      if (html === null) { presence.set(file, null); fingerprints.set(file, null); continue; }
      const facts = readPageFacts(html, catalog);
      elementIdsByFile.set(file, facts.elementIds);
      presence.set(file, facts.elementIds);
      componentIndex.set(file, facts.componentFor);
      try { fingerprints.set(file, (await fingerprint(file))?.digest ?? null); }
      catch { fingerprints.set(file, null); }
    }
    return {
      elementIdsByFile,
      presence,
      fingerprints,
      componentFor: (file: string, elementId: string) => componentIndex.get(file)?.(elementId) ?? null,
    };
  }

  // --------------------------------------------------------- outdated ----

  async function workingVersion(ctx: ProjectSpecContext): Promise<string | null> {
    if (!deps.projectHistory?.available) return null;
    try {
      const history = await deps.projectHistory.list({ id: ctx.projectId, metadata: (ctx.metadata as Record<string, unknown> | null) ?? null }, { limit: 1, actor: ctx.actor });
      return history.available ? history.current : null;
    } catch {
      return null;
    }
  }

  async function computeReport(ctx: ProjectSpecContext, spec: ProjectSpec, flow: ProjectFlowResponse): Promise<SpecOutdatedReport> {
    const project = { id: ctx.projectId, metadata: (ctx.metadata as Record<string, unknown> | null) ?? null };
    const working = await workingVersion(ctx);
    const changesByVersion = new Map<string, Map<string, 'modified' | 'deleted' | 'renamed' | 'added'>>();
    const degradedFiles = new Set<string>();
    let degradedReason: 'history-unavailable' | 'too-many-versions' | null = null;
    const versions = sourceVersionIds(spec);
    for (const [index, versionId] of versions.entries()) {
      if (!working || !deps.projectHistory?.available) { degradedReason = 'history-unavailable'; break; }
      if (index >= SPEC_OUTDATED_COMPARE_LIMIT) { degradedReason = 'too-many-versions'; break; }
      if (versionId === working) { changesByVersion.set(versionId, new Map()); continue; }
      try {
        const compared = await deps.projectHistory.compare(project, versionId, working, { actor: ctx.actor });
        const changes = new Map<string, 'modified' | 'deleted' | 'renamed' | 'added'>();
        for (const change of compared.files) {
          changes.set(change.path, change.status);
          if (change.status === 'renamed' && change.from) changes.set(change.from, 'renamed');
        }
        changesByVersion.set(versionId, changes);
      } catch {
        degradedReason = degradedReason ?? 'history-unavailable';
      }
    }
    const files = sourceFiles(spec);
    const facts = await pageFacts(ctx, files, null);
    const currentFingerprints = new Map<string, string | null>();
    for (const { section } of allSections(spec)) {
      for (const ref of section.sourceRefs) {
        if (ref.versionId !== null && changesByVersion.has(ref.versionId)) continue;
        currentFingerprints.set(ref.file, facts.fingerprints.get(ref.file) ?? null);
        if (ref.versionId !== null) degradedFiles.add(ref.file);
      }
    }
    const lastMerge = await readLastMerge(ctx);
    const rejected = new Map<string, string>();
    for (const row of lastMerge?.rejected ?? []) if (findSection(spec, row.id)) rejected.set(row.id, row.issue);
    const outdatedFacts: OutdatedFacts = {
      changesByVersion,
      currentFingerprints,
      elementIdsByFile: facts.presence,
      flow: flowFacts(flow),
      workingVersionId: working,
      computedAt: now(),
      ...(rejected.size > 0 ? { rejected } : {}),
      ...(degradedReason && degradedFiles.size > 0 ? { degraded: { reason: degradedReason, files: [...degradedFiles].sort() } } : {}),
    };
    return computeSpecOutdated(spec, outdatedFacts);
  }

  async function outdated(ctx: ProjectSpecContext, options: { refresh?: boolean } = {}): Promise<SpecOutdatedReport> {
    await ctx.assertAuthorized?.();
    const loaded = await readSpec(ctx);
    if (!loaded) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec', { legacyHtml: await hasLegacyHtml(ctx) });
    const flow = await deps.flow.status(ctx);
    const working = await workingVersion(ctx);
    const key: SpecOutdatedCache['key'] = { specFingerprint: loaded.spec.fingerprint, workingVersionId: working, flowRevision: flow.revision };
    if (!options.refresh) {
      const cached = await readCache(ctx);
      if (cached && cached.key.specFingerprint === key.specFingerprint && cached.key.workingVersionId === key.workingVersionId && cached.key.flowRevision === key.flowRevision) {
        return cached.report;
      }
    }
    const report = await computeReport(ctx, loaded.spec, flow);
    await ctx.assertAuthorized?.();
    await writeReserved(ctx, PROJECT_SPEC_OUTDATED_CACHE_PATH, `${JSON.stringify({ key, report } satisfies SpecOutdatedCache, null, 2)}\n`);
    return report;
  }

  async function readCache(ctx: ProjectSpecContext): Promise<SpecOutdatedCache | null> {
    const raw = await readReserved(ctx, PROJECT_SPEC_OUTDATED_CACHE_PATH);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as SpecOutdatedCache;
      return value && value.key && value.report ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * Run-end hook (§5.1): recompute the report once the version is recorded,
   * cache it and tell the project. Never generates; only measures.
   */
  async function refreshAfterRun(ctx: ProjectSpecContext): Promise<{ count: number; report: SpecOutdatedReport } | null> {
    if ((await readText(ctx, PROJECT_SPEC_PATH)) === null) return null;
    const report = await outdated(ctx, { refresh: true });
    const count = report.sections.length;
    deps.emitProjectEvent?.(ctx.projectId, { type: 'spec-outdated-changed', projectId: ctx.projectId, count, newScreens: report.newScreens.length, at: deps.clock?.() ?? Date.now() });
    return { count, report };
  }

  // ----------------------------------------------------------- render ----

  async function existingDiagrams(ctx: ProjectSpecContext, spec: ProjectSpec): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const doc of deriveArchifyDocuments(spec)) {
      if ((await readText(ctx, doc.output)) !== null) out[doc.sectionId] = doc.output;
    }
    return out;
  }

  async function renderDocument(ctx: ProjectSpecContext, spec: ProjectSpec, diagrams: Record<string, string>, baseHref?: string): Promise<string> {
    const lock = parseSpecSnapshotLock(await readText(ctx, specSnapshotLockPath(PROJECT_DOCUMENT_PATH)), PROJECT_DOCUMENT_PATH);
    return renderProjectSpecHtml({ spec, snapshotLock: lock, diagrams, lang: spec.meta.lang, ...(baseHref ? { baseHref } : {}) });
  }

  /**
   * `GET /spec/html`: the document as the current JSON + lock + diagrams on
   * disk render it. Its relative URLs (`../od-snapshots/…`, `diagrams/…`) are
   * written for `docs/project.spec.html`; `baseHref` lets a caller that serves
   * it from another URL point them at the document's directory.
   */
  async function html(ctx: ProjectSpecContext, options: { baseHref?: string } = {}): Promise<string> {
    await ctx.assertAuthorized?.();
    const loaded = await readSpec(ctx);
    if (!loaded) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec', { legacyHtml: await hasLegacyHtml(ctx) });
    return renderDocument(ctx, loaded.spec, await existingDiagrams(ctx, loaded.spec), options.baseHref);
  }

  /**
   * Writes spec.json, the rendered HTML and (best-effort) the diagrams in one
   * atomic publication: every file is staged first and the JSON's CAS hash is
   * checked right before the renames, so a concurrent edit cannot be lost.
   */
  async function writeDocuments(ctx: ProjectSpecContext, spec: ProjectSpec, options: { expectedSpecHash: string | null; diagrams?: 'render' | 'existing' }): Promise<{ written: string[]; issues: SpecMergeIssue[] }> {
    const issues: SpecMergeIssue[] = [];
    const json = `${JSON.stringify(spec, null, 2)}\n`;
    const docs = deriveArchifyDocuments(spec);
    let rendered: RenderedSpecDiagram[] = [];
    if (deps.renderDiagrams && docs.length > 0 && options.diagrams !== 'existing') {
      try { rendered = await deps.renderDiagrams(docs); }
      catch { rendered = []; }
    }
    const diagrams: Record<string, string> = await existingDiagrams(ctx, spec);
    for (const diagram of rendered) diagrams[diagram.sectionId] = diagram.output;
    let documentHtml: string | null = null;
    try { documentHtml = await renderDocument(ctx, spec, diagrams); }
    catch { issues.push('render_failed'); }
    const conditional: Array<{ name: string; body: string; expectedContentHash: string | null; allowIdentical: true }> = [];
    for (const diagram of rendered) {
      const current = await readText(ctx, diagram.output);
      conditional.push({ name: diagram.output, body: diagram.html, expectedContentHash: current === null ? null : sha256(current), allowIdentical: true });
    }
    if (documentHtml !== null) {
      const current = await readText(ctx, PROJECT_DOCUMENT_PATH);
      conditional.push({ name: PROJECT_DOCUMENT_PATH, body: documentHtml, expectedContentHash: current === null ? null : sha256(current), allowIdentical: true });
    }
    try {
      await deps.writeProjectFile(projectsRoot, ctx.projectId, PROJECT_SPEC_PATH, json, {
        actor: ctx.actor,
        expectedContentHash: options.expectedSpecHash,
        conditionalWrites: conditional,
        beforeCommit: () => ctx.assertAuthorized?.() ?? Promise.resolve(),
      }, ctx.metadata);
    } catch (error) {
      if (error && typeof error === 'object' && (error as { code?: string }).code === 'CONFLICT') {
        throw new ProjectSpecError('CONFLICT', 409, 'the requirement spec changed while it was being written; reload and retry');
      }
      throw error;
    }
    return { written: [PROJECT_SPEC_PATH, ...conditional.map((item) => item.name)], issues };
  }

  // ------------------------------------------------------------ merge ----

  async function mergeDraft(ctx: ProjectSpecContext, input: MergeDraftInput): Promise<MergeProjectSpecResult> {
    await ctx.assertAuthorized?.();
    // A draft on disk is only this run's when this run holds the lock: a draft
    // left by an earlier run (crash, cancel) must never be merged by a later one.
    if (input.draftText === undefined) {
      const lock = await readLock(ctx);
      if (!lock || lock.runId !== input.run.id) return { status: 'incomplete', issues: ['missing_draft'], written: [], sections: [] };
    }
    const draftText = input.draftText === undefined ? await readReserved(ctx, PROJECT_SPEC_DRAFT_PATH) : input.draftText;
    if (draftText === null) return { status: 'incomplete', issues: ['missing_draft'], written: [], sections: [] };
    let draftValue: unknown;
    try { draftValue = JSON.parse(draftText); }
    catch { return { status: 'incomplete', issues: ['invalid_draft'], written: [], sections: [] }; }
    let current: ProjectSpec | null = null;
    let currentRaw: string | null = null;
    try {
      const loaded = await readSpec(ctx);
      current = loaded?.spec ?? null;
      currentRaw = loaded?.raw ?? null;
    } catch {
      // An unreadable spec has no fingerprint: the draft's base must be null to proceed.
      current = null;
    }
    const flow = await deps.flow.status(ctx);
    const catalog = await deps.componentCatalog(ctx);
    const draftRecord = (draftValue && typeof draftValue === 'object' ? draftValue : {}) as { sections?: Array<{ sourceRefs?: Array<{ file?: string }> }>; screens?: Array<{ file?: string }> };
    const files = new Set<string>(current ? sourceFiles(current) : []);
    for (const section of draftRecord.sections ?? []) for (const ref of section.sourceRefs ?? []) if (typeof ref.file === 'string') files.add(ref.file);
    for (const screen of draftRecord.screens ?? []) if (typeof screen.file === 'string') files.add(screen.file);
    const facts = await pageFacts(ctx, [...files], catalog);
    const pageFingerprints = new Map<string, string>();
    for (const [file, digest] of facts.fingerprints) if (digest) pageFingerprints.set(file, digest);
    const merged = mergeProjectSpecDraft(current, draftValue, {
      projectId: ctx.projectId,
      flow: flowFacts(flow),
      elementIdsByFile: facts.elementIdsByFile,
      request: input.request,
      now: now(),
      generatedBy: { runId: input.run.id, agentId: input.run.agentId },
      versionId: input.run.startVersionId,
      pageFingerprints,
      componentFor: facts.componentFor,
    });
    if (!merged.spec) {
      const result: MergeProjectSpecResult = { status: 'incomplete', issues: merged.issues, written: [], sections: merged.sections };
      await rememberMerge(ctx, input, result);
      return result;
    }
    await ctx.assertAuthorized?.();
    // §7.1: the legacy document is kept as `project.spec.v1.html` BEFORE the
    // render writes over its path, so a failure between the two steps loses nothing.
    const migrationIssues: SpecMergeIssue[] = [];
    const migrated: string[] = [];
    if (input.migrateFrom) {
      try {
        const legacy = await readText(ctx, input.migrateFrom);
        if (legacy !== null) {
          await deps.writeProjectFile(projectsRoot, ctx.projectId, PROJECT_SPEC_LEGACY_DOCUMENT_PATH, legacy, { actor: ctx.actor }, ctx.metadata);
          migrated.push(PROJECT_SPEC_LEGACY_DOCUMENT_PATH);
          if (input.migrateFrom !== PROJECT_DOCUMENT_PATH && deps.deleteProjectFile) {
            await deps.deleteProjectFile(projectsRoot, ctx.projectId, input.migrateFrom, ctx.metadata, { actor: ctx.actor });
            migrated.push(input.migrateFrom);
          }
        }
      } catch {
        migrationIssues.push('migration_failed');
      }
    }
    const { written, issues } = await writeDocuments(ctx, merged.spec, { expectedSpecHash: currentRaw === null ? null : sha256(currentRaw) });
    written.push(...migrated);
    issues.push(...migrationIssues);
    await removeReserved(ctx, PROJECT_SPEC_DRAFT_PATH);
    await removeReserved(ctx, PROJECT_SPEC_OUTDATED_CACHE_PATH);
    const status = issues.length > 0 && merged.status === 'delivered' ? 'partial' : merged.status;
    const result: MergeProjectSpecResult = { status, issues: [...merged.issues, ...issues], written, sections: merged.sections };
    await rememberMerge(ctx, input, result);
    return result;
  }

  async function readLastMerge(ctx: ProjectSpecContext): Promise<ProjectSpecLastMerge | null> {
    const raw = await readReserved(ctx, PROJECT_SPEC_LAST_MERGE_PATH);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as ProjectSpecLastMerge;
      return value && typeof value.runId === 'string' && Array.isArray(value.rejected) ? value : null;
    } catch {
      return null;
    }
  }

  /** The merge's memory: which sections were rejected (→ `section-rejected` in the next report) and where the conversation was. */
  async function rememberMerge(ctx: ProjectSpecContext, input: MergeDraftInput, result: MergeProjectSpecResult): Promise<void> {
    const previous = await readLastMerge(ctx);
    // §7.4: the answer cursor moves only past a merge that wrote the spec; a
    // rejected draft must not make the answers it never folded in disappear.
    const wrote = result.written.length > 0;
    const memory: ProjectSpecLastMerge = {
      runId: input.run.id,
      conversationId: wrote ? (input.run.conversationId ?? null) : (previous?.conversationId ?? null),
      assistantMessageId: wrote ? (input.run.assistantMessageId ?? null) : (previous?.assistantMessageId ?? null),
      at: now(),
      status: result.status,
      rejected: result.sections.filter((row) => row.outcome === 'rejected').map((row) => ({ id: row.id, issue: row.issue ?? 'rejected' })),
    };
    try { await writeReserved(ctx, PROJECT_SPEC_LAST_MERGE_PATH, `${JSON.stringify(memory, null, 2)}\n`); }
    catch { /* memory only; the merge itself has already been written */ }
  }

  // -------------------------------------------------------------- lock ----

  async function readLock(ctx: ProjectSpecContext): Promise<SpecDraftLock | null> {
    const raw = await readReserved(ctx, PROJECT_SPEC_LOCK_PATH);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as SpecDraftLock;
      return value && typeof value.runId === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  // Lock operations of one project are serialized in-process (the daemon is
  // one process per data root), so two concurrent POSTs cannot both read "no
  // lock" and both write one; on disk the lock is created exclusively.
  const lockQueues = new Map<string, Promise<unknown>>();
  function withLockQueue<T>(ctx: ProjectSpecContext, task: () => Promise<T>): Promise<T> {
    const key = `${ctx.projectId}\u0000${ctx.actor?.hubUserId ?? ''}`;
    const previous = lockQueues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.then(() => undefined, () => undefined);
    lockQueues.set(key, tail);
    void tail.then(() => { if (lockQueues.get(key) === tail) lockQueues.delete(key); });
    return next;
  }

  /** The lock refuses while another run holds it; `null` means no lock or a stale one (its run is gone). */
  async function assertNotBusy(ctx: ProjectSpecContext, isRunActive: (runId: string) => boolean, runId?: string): Promise<SpecDraftLock | null> {
    const current = await readLock(ctx);
    if (current && current.runId !== runId && isRunActive(current.runId)) {
      throw new ProjectSpecError('SPEC_UPDATE_BUSY', 409, 'a requirement-spec run is already in progress for this project', { runId: current.runId });
    }
    return current;
  }

  /**
   * §5.5: one generation run per project at a time. Taking the lock also
   * removes any draft left behind (a crashed or canceled run's), so the only
   * draft a merge can ever see is one written after this lock existed.
   */
  async function acquireLock(ctx: ProjectSpecContext, runId: string, isRunActive: (runId: string) => boolean): Promise<void> {
    await withLockQueue(ctx, async () => {
      const stale = await assertNotBusy(ctx, isRunActive, runId);
      await removeReserved(ctx, PROJECT_SPEC_DRAFT_PATH);
      const target = reservedPath(ctx, PROJECT_SPEC_LOCK_PATH);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const body = `${JSON.stringify({ runId, at: now() } satisfies SpecDraftLock)}\n`;
      if (stale) await fs.rm(target, { force: true });
      try {
        await fs.writeFile(target, body, { flag: 'wx' });
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
        const holder = await readLock(ctx);
        throw new ProjectSpecError('SPEC_UPDATE_BUSY', 409, 'a requirement-spec run is already in progress for this project', { runId: holder?.runId ?? null });
      }
    });
  }

  /** Releases the lock when it belongs to `runId` (or unconditionally when no run is named). */
  async function releaseLock(ctx: ProjectSpecContext, runId?: string): Promise<boolean> {
    return withLockQueue(ctx, async () => {
      const current = await readLock(ctx);
      if (!current) return false;
      if (runId && current.runId !== runId) return false;
      await removeReserved(ctx, PROJECT_SPEC_LOCK_PATH);
      return true;
    });
  }

  /**
   * The final terminal state of a generation run: the draft and the lock go
   * together, and only when they are this run's — another run's lock (and its
   * draft) must survive this run's end.
   */
  async function cleanupAfterRun(ctx: ProjectSpecContext, runId: string): Promise<{ lockReleased: boolean; draftRemoved: boolean }> {
    return withLockQueue(ctx, async () => {
      const current = await readLock(ctx);
      if (!current || current.runId !== runId) return { lockReleased: false, draftRemoved: false };
      const draftExists = (await readReserved(ctx, PROJECT_SPEC_DRAFT_PATH)) !== null;
      if (draftExists) await removeReserved(ctx, PROJECT_SPEC_DRAFT_PATH);
      await removeReserved(ctx, PROJECT_SPEC_LOCK_PATH);
      return { lockReleased: true, draftRemoved: draftExists };
    });
  }

  // ----------------------------------------------------------- request ----

  function questionAnswersFor(conversationId: string | null, lastMerge: ProjectSpecLastMerge | null): ProjectSpecQuestionAnswer[] {
    if (!conversationId || !deps.conversationMessages) return [];
    try {
      const messages = deps.conversationMessages(conversationId);
      // The cursor is a message of ONE conversation; in another one (a CLI run's
      // fresh conversation after a web one) every answer there is new.
      const cursor = lastMerge && lastMerge.conversationId === conversationId && lastMerge.assistantMessageId && messages.some((m) => m.id === lastMerge.assistantMessageId)
        ? lastMerge.assistantMessageId
        : null;
      return collectQuestionFormAnswers(messages, { afterMessageId: cursor });
    } catch {
      return [];
    }
  }

  async function recordUnversionedPages(ctx: ProjectSpecContext, files: readonly string[]): Promise<string[]> {
    if (!deps.projectHistory?.available || !deps.recordHistory) return [];
    const current = await workingVersion(ctx);
    if (!current) return [];
    try {
      const project = { id: ctx.projectId, metadata: (ctx.metadata as Record<string, unknown> | null) ?? null };
      const compared = await deps.projectHistory.compare(project, current, 'working', { actor: ctx.actor });
      const changed = compared.files.filter((change) => files.includes(change.path) && change.status !== 'deleted').map((change) => change.path);
      if (changed.length === 0) return [];
      await deps.recordHistory(ctx, changed, 'record pages before the requirement-spec run');
      return changed;
    } catch {
      return [];
    }
  }

  async function promptPages(ctx: ProjectSpecContext, files: readonly string[], versionId: string | null): Promise<{ pages: ProjectSpecPromptPage[]; pageHtml: Map<string, string> }> {
    const pages: ProjectSpecPromptPage[] = [];
    const pageHtml = new Map<string, string>();
    const facts = await pageFacts(ctx, files, null);
    for (const file of files) {
      const html = await readText(ctx, file);
      if (html === null) continue;
      pageHtml.set(file, html);
      pages.push({ file, versionId, fingerprint: facts.fingerprints.get(file) ?? null, skeleton: pageSkeletonForPrompt(html, PROJECT_SPEC_PAGE_SKELETON_LIMIT) });
    }
    return { pages, pageHtml };
  }

  /**
   * `POST /spec/update` (§3.4, §5.3): validates the request against the current
   * spec (CAS on `baseFingerprint`, known section ids), gathers the facts the
   * model needs and composes the user message. Starting the run and taking the
   * lock are the caller's steps, because the run id is only known then.
   */
  async function prepareUpdate(ctx: ProjectSpecContext, body: ProjectSpecUpdateRequest, options: { conversationId?: string | null; executionProfile?: 'filesystem' | 'text_artifact'; isRunActive?: (runId: string) => boolean } = {}): Promise<PreparedSpecUpdate> {
    await ctx.assertAuthorized?.();
    // Busy is answered before anything is written (the page-version record below is a write).
    if (options.isRunActive) await assertNotBusy(ctx, options.isRunActive);
    if (body.mode !== 'full' && body.mode !== 'sections') throw new ProjectSpecError('BAD_REQUEST', 400, 'mode must be full or sections');
    const loaded = await readSpec(ctx);
    const spec = loaded?.spec ?? null;
    const legacyHtml = await hasLegacyHtml(ctx);
    const currentFingerprint = spec?.fingerprint ?? null;
    const baseFingerprint = body.baseFingerprint === undefined ? null : body.baseFingerprint;
    if (baseFingerprint !== null && (typeof baseFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(baseFingerprint))) throw new ProjectSpecError('BAD_REQUEST', 400, 'baseFingerprint must be a 64-hex fingerprint or null');
    if (baseFingerprint !== currentFingerprint) {
      throw new ProjectSpecError('SPEC_BASE_STALE', 409, spec ? 'the requirement spec changed since the report was computed; refresh and retry' : 'this project has no requirement spec yet; send baseFingerprint: null', { currentFingerprint });
    }
    let migrateFrom: string | null = null;
    if (body.migrateFrom !== undefined && body.migrateFrom !== null) {
      if (body.migrateFrom !== PROJECT_DOCUMENT_PATH) throw new ProjectSpecError('BAD_REQUEST', 400, `migrateFrom must be ${PROJECT_DOCUMENT_PATH}`);
      if (body.mode !== 'full') throw new ProjectSpecError('BAD_REQUEST', 400, 'a migration is a full generation');
      if (spec) throw new ProjectSpecError('BAD_REQUEST', 400, 'this project already has a 2.0 spec; nothing to migrate');
      if (!legacyHtml) throw new ProjectSpecError('BAD_REQUEST', 400, `${PROJECT_DOCUMENT_PATH} does not exist`);
      migrateFrom = PROJECT_DOCUMENT_PATH;
    }
    const flow = await deps.flow.status(ctx);
    const request: ProjectSpecRequest = { mode: body.mode, baseFingerprint };
    let files: string[];
    if (body.mode === 'sections') {
      if (!spec) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec to update sections of', { legacyHtml });
      const sectionIds = Array.isArray(body.sectionIds) ? body.sectionIds.filter((id): id is string => typeof id === 'string') : [];
      const newScreens = Array.isArray(body.newScreens) ? body.newScreens : [];
      if (sectionIds.length === 0 && newScreens.length === 0) throw new ProjectSpecError('BAD_REQUEST', 400, 'sectionIds (or newScreens) is required in sections mode');
      const unknown = sectionIds.filter((id) => !SECTION_ID_RE.test(id) || !findSection(spec, id));
      if (unknown.length > 0) throw new ProjectSpecError('BAD_REQUEST', 400, `unknown section id(s): ${unknown.join(', ')}`, { sectionIds: unknown });
      for (const screen of newScreens) {
        if (!screen || typeof screen.file !== 'string' || !isSafeSpecPagePath(screen.file) || typeof screen.title !== 'string' || !Array.isArray(screen.nodeIds)) throw new ProjectSpecError('BAD_REQUEST', 400, 'newScreens entries need file, title and nodeIds');
        if (!flow.nodes.some((node) => node.file === screen.file)) throw new ProjectSpecError('BAD_REQUEST', 400, `newScreens: ${screen.file} is not a Flow page`);
      }
      request.sectionIds = [...new Set(sectionIds)];
      if (newScreens.length > 0) request.newScreens = newScreens.map((screen) => ({ file: screen.file, title: screen.title, nodeIds: [...screen.nodeIds] }));
      if (Array.isArray(body.reason)) request.reason = body.reason.filter((row) => row && typeof row.sectionId === 'string' && Array.isArray(row.reasons) && request.sectionIds!.includes(row.sectionId));
      const touched = new Set<string>();
      for (const id of request.sectionIds) {
        const found = findSection(spec, id)!;
        for (const ref of found.section.sourceRefs) touched.add(ref.file);
        if (found.screen) touched.add(found.screen.file);
      }
      for (const screen of newScreens) touched.add(screen.file);
      files = [...touched].sort();
    } else {
      const pages = new Set<string>();
      for (const node of flow.nodes) if (!node.retired && node.sourceDigest !== null && isSafeSpecPagePath(node.file)) pages.add(node.file);
      if (spec) for (const file of sourceFiles(spec)) pages.add(file);
      pages.delete(PROJECT_DOCUMENT_PATH);
      pages.delete(PROJECT_SPEC_LEGACY_DOCUMENT_PATH);
      files = [...pages].sort();
      if (files.length === 0) throw new ProjectSpecError('BAD_REQUEST', 400, 'this project has no prototype pages to document');
    }
    // The sections this run writes cite `startVersionId` as the version their
    // pages were read at, so the pages must BE at a recorded version: an
    // uncommitted edit of a source page is recorded first (an `edit` version),
    // else the run's own version would look like a later page change and
    // immediately stale the sections it just produced.
    await recordUnversionedPages(ctx, files);
    const startVersionId = await workingVersion(ctx);
    const lastMerge = await readLastMerge(ctx);
    const legacyText = migrateFrom ? await readText(ctx, migrateFrom) : null;
    const references = body.mode === 'full' && deps.referenceDocuments ? (await deps.referenceDocuments(ctx).catch(() => [])).filter((file) => file !== PROJECT_DOCUMENT_PATH && file !== PROJECT_SPEC_PATH && file !== PROJECT_SPEC_LEGACY_DOCUMENT_PATH) : [];
    const { pages, pageHtml } = await promptPages(ctx, files, startVersionId);
    const { prompt, truncatedPages } = buildProjectSpecRequestPromptWithinBudget({
      spec,
      flow,
      pages,
      pageHtml,
      request,
      questionAnswers: questionAnswersFor(options.conversationId ?? null, lastMerge),
      referenceDocuments: references,
      legacyDocument: legacyText !== null && migrateFrom ? { path: migrateFrom, text: legacyDocumentTextForPrompt(legacyText) } : null,
      executionProfile: options.executionProfile ?? 'filesystem',
      // A run without a file system cannot write the Flow summary file; it is not asked for one.
      includeFlowSummary: options.executionProfile !== 'text_artifact',
    });
    const summary = body.mode === 'sections'
      ? `更新需求说明 · ${request.sectionIds!.length} 节${request.newScreens?.length ? ` + ${request.newScreens.length} 个新页面` : ''}：${request.sectionIds!.slice(0, 6).join('、')}${request.sectionIds!.length > 6 ? ' …' : ''}`
      : migrateFrom ? `迁移需求说明到 2.0（参考 ${migrateFrom}）` : spec ? '重新生成需求说明（全部）' : '生成需求说明';
    return { request, prompt, summary, startVersionId, flowSourceDigest: flow.sourceDigest, migrateFrom, legacyHtml, truncatedPages };
  }

  // ----------------------------------------------------- manual edits ----

  async function writeEdited(ctx: ProjectSpecContext, spec: ProjectSpec, raw: string, title: string): Promise<ProjectSpec> {
    spec.fingerprint = specFingerprint(spec);
    spec.updatedAt = now();
    // A manual edit changes no flow or state machine, so the request keeps the
    // diagrams on disk instead of running Archify (up to a minute per figure).
    const { written } = await writeDocuments(ctx, spec, { expectedSpecHash: sha256(raw), diagrams: 'existing' });
    await removeReserved(ctx, PROJECT_SPEC_OUTDATED_CACHE_PATH);
    await deps.recordHistory?.(ctx, written, title);
    return spec;
  }

  async function removeScreen(ctx: ProjectSpecContext, screenId: string): Promise<ProjectSpec> {
    await ctx.assertAuthorized?.();
    const loaded = await readSpec(ctx);
    if (!loaded) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec', { legacyHtml: await hasLegacyHtml(ctx) });
    const spec = loaded.spec;
    const index = spec.screens.findIndex((screen) => screen.id === screenId);
    if (index < 0) throw new ProjectSpecError('SPEC_SCREEN_NOT_FOUND', 404, `screen ${screenId} is not in the spec`);
    const screen = spec.screens[index]!;
    // The flow section keeps citing the screen until it is regenerated; its steps are left as they are.
    spec.screens = spec.screens.filter((_, i) => i !== index);
    return writeEdited(ctx, spec, loaded.raw, `remove screen ${screen.title} from the requirement spec`);
  }

  async function patchQuestion(ctx: ProjectSpecContext, questionId: string, patch: ProjectSpecQuestionPatchRequest): Promise<ProjectSpec> {
    await ctx.assertAuthorized?.();
    if (!['open', 'answered', 'dropped'].includes(patch.status)) throw new ProjectSpecError('BAD_REQUEST', 400, 'status must be open, answered or dropped');
    if (patch.answer !== undefined && (typeof patch.answer !== 'string' || patch.answer.length > 2000)) throw new ProjectSpecError('BAD_REQUEST', 400, 'answer must be a string of at most 2000 characters');
    const loaded = await readSpec(ctx);
    if (!loaded) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec', { legacyHtml: await hasLegacyHtml(ctx) });
    const spec = loaded.spec;
    let found = false;
    const rewrite = (section: AnySection): AnySection => {
      if (section.kind !== 'questions') return section;
      const items = section.body.items.map((item) => {
        if (item.id !== questionId) return item;
        found = true;
        const { answer: _answer, answeredVia: _via, ...rest } = item;
        return {
          ...rest,
          status: patch.status,
          ...(patch.status === 'answered' ? { answeredVia: 'manual' as const } : {}),
          ...(patch.answer !== undefined && patch.status !== 'open' ? { answer: patch.answer } : {}),
        };
      });
      const base = { id: section.id, kind: section.kind, body: { items }, sourceRefs: section.sourceRefs };
      // A manual answer moves the section's content, so its fingerprint; generation facts stay the model's.
      return { ...section, body: { items }, fingerprint: sectionFingerprint(base) };
    };
    for (const screen of spec.screens) if (screen.sections.questions) screen.sections.questions = rewrite(screen.sections.questions) as typeof screen.sections.questions;
    if (spec.questions) spec.questions = rewrite(spec.questions) as typeof spec.questions;
    if (!found) throw new ProjectSpecError('SPEC_QUESTION_NOT_FOUND', 404, `question ${questionId} is not in the spec`);
    return writeEdited(ctx, spec, loaded.raw, `answer question ${questionId} in the requirement spec`);
  }

  /** The non-retired spec screen for a page, with its state machine when it has one (H5 V3 coverage); null when the spec or screen is absent. */
  async function stateMachineForFile(ctx: ProjectSpecContext, file: string): Promise<{ screenId: string; screenTitle: string; stateMachine: StateMachineBody } | null> {
    const loaded = await readSpec(ctx).catch(() => null);
    if (!loaded) return null;
    const clean = file.replace(/^\/+/, '');
    const screen = loaded.spec.screens.find((candidate) => !candidate.retired && candidate.file === clean) ?? loaded.spec.screens.find((candidate) => candidate.file === clean);
    const section = screen?.sections.stateMachine;
    if (!screen || !section) return null;
    return { screenId: screen.id, screenTitle: screen.title, stateMachine: section.body };
  }

  /**
   * H5 D4 / V3: the host records on spec states which page state shows them
   * (`pageState`) and/or a screenshot of the page in that state (`snapshot`).
   * One manual edit for the whole batch, like `patchQuestion`: each touched
   * section is re-fingerprinted, the documents rewritten once with the
   * diagrams kept, one history version recorded. Snapshot ids share the
   * document's one namespace with the annotations snapshots, so a duplicate
   * owned by another state or section is refused.
   */
  async function patchSpecStates(ctx: ProjectSpecContext, patches: Array<{ screenId: string; stateId: string; pageState?: string | null; snapshot?: SpecSnapshotRef | null }>): Promise<ProjectSpec> {
    await ctx.assertAuthorized?.();
    if (patches.length === 0) throw new ProjectSpecError('BAD_REQUEST', 400, 'nothing to record');
    for (const patch of patches) {
      if (patch.pageState !== undefined && patch.pageState !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(patch.pageState)) throw new ProjectSpecError('BAD_REQUEST', 400, 'pageState must be an od-state name');
    }
    const loaded = await readSpec(ctx);
    if (!loaded) throw new ProjectSpecError('SPEC_NOT_FOUND', 404, 'this project has no requirement spec', { legacyHtml: await hasLegacyHtml(ctx) });
    const spec = loaded.spec;
    // Every snapshot id the document already uses, with its owner.
    const owners = new Map<string, string>();
    for (const screen of spec.screens) {
      if (screen.sections.annotations) owners.set(screen.sections.annotations.body.snapshot.id, `${screen.id}/annotations`);
      for (const state of screen.sections.stateMachine?.body.states ?? []) if (state.snapshot) owners.set(state.snapshot.id, `${screen.id}/${state.id}`);
    }
    const touched = new Set<string>();
    let title = '';
    for (const patch of patches) {
      const screen = spec.screens.find((candidate) => candidate.id === patch.screenId);
      if (!screen) throw new ProjectSpecError('SPEC_SCREEN_NOT_FOUND', 404, `screen ${patch.screenId} is not in the spec`);
      const section = screen.sections.stateMachine;
      if (!section || !section.body.states.some((state) => state.id === patch.stateId)) throw new ProjectSpecError('SPEC_STATE_NOT_FOUND', 404, `state ${patch.stateId} is not in screen ${patch.screenId}`);
      if (patch.snapshot) {
        const owner = owners.get(patch.snapshot.id);
        if (owner && owner !== `${screen.id}/${patch.stateId}`) throw new ProjectSpecError('CONFLICT', 409, `snapshot id ${patch.snapshot.id} is already used by ${owner}`);
        owners.set(patch.snapshot.id, `${screen.id}/${patch.stateId}`);
      }
      const states = section.body.states.map((state) => {
        if (state.id !== patch.stateId) return state;
        const { pageState: _page, snapshot: _snap, ...rest } = state;
        return {
          ...rest,
          ...(patch.pageState === undefined ? (state.pageState ? { pageState: state.pageState } : {}) : patch.pageState ? { pageState: patch.pageState } : {}),
          ...(patch.snapshot === undefined ? (state.snapshot ? { snapshot: state.snapshot } : {}) : patch.snapshot ? { snapshot: patch.snapshot } : {}),
        };
      });
      const body = { ...section.body, states };
      const base = { id: section.id, kind: section.kind, body, sourceRefs: section.sourceRefs };
      screen.sections.stateMachine = { ...section, body, fingerprint: sectionFingerprint(base) };
      touched.add(`${patch.stateId} of ${screen.title}`);
      title = title || `record page state for ${patch.stateId} of ${screen.title}`;
    }
    return writeEdited(ctx, spec, loaded.raw, touched.size > 1 ? `record page states for ${touched.size} spec states` : title);
  }

  async function patchSpecState(ctx: ProjectSpecContext, input: { screenId: string; stateId: string; pageState?: string | null; snapshot?: SpecSnapshotRef | null }): Promise<ProjectSpec> {
    return patchSpecStates(ctx, [input]);
  }

  // ---------------------------------------------------- write guarding ----

  /**
   * Agent write filter: a run that wrote the spec files without going through
   * the merger has its bytes put back to the current version (or removed when
   * the version has none). `allow` names the paths this run's merge wrote.
   */
  async function revertUnmanagedWrites(ctx: ProjectSpecContext, input: { touchedPaths: readonly string[]; allow?: readonly string[]; alsoRevert?: ((rel: string) => boolean) | undefined }): Promise<{ reverted: string[]; unmanaged: string[] }> {
    const specExists = (await readText(ctx, PROJECT_SPEC_PATH)) !== null;
    const allow = new Set(input.allow ?? []);
    // Confirmed requirements versions are daemon-owned too (document-first); an agent's write is put back the same way.
    const owned = [...new Set(input.touchedPaths)].filter((rel) => !allow.has(rel) && (isProjectSpecOwnedPath(rel, specExists) || isProtectedRequirementsPath(rel) || input.alsoRevert?.(rel) === true));
    const reverted: string[] = [];
    const unmanaged: string[] = [];
    if (owned.length === 0) return { reverted, unmanaged };
    const project = { id: ctx.projectId, metadata: (ctx.metadata as Record<string, unknown> | null) ?? null };
    const working = await workingVersion(ctx);
    for (const rel of owned) {
      if (!working || !deps.projectHistory) { unmanaged.push(rel); continue; }
      try {
        const { buffer } = await deps.projectHistory.blob(project, working, rel, { actor: ctx.actor });
        await deps.writeProjectFile(projectsRoot, ctx.projectId, rel, buffer, { actor: ctx.actor }, ctx.metadata);
        reverted.push(rel);
      } catch (error) {
        const code = (error as { code?: string; status?: number }).code;
        const status = (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
        if (code === 'ENOENT' || status === 404 || code === 'HISTORY_NOT_FOUND') {
          // Never in a version: an agent-created spec file is dropped.
          if (deps.deleteProjectFile) { await deps.deleteProjectFile(projectsRoot, ctx.projectId, rel, ctx.metadata, { actor: ctx.actor }).catch(() => undefined); reverted.push(rel); }
          else unmanaged.push(rel);
        } else {
          unmanaged.push(rel);
        }
      }
    }
    return { reverted, unmanaged };
  }

  return { read, readSpec, hasLegacyHtml, outdated, refreshAfterRun, html, mergeDraft, removeScreen, patchQuestion, stateMachineForFile, patchSpecState, patchSpecStates, revertUnmanagedWrites, writeDocuments, prepareUpdate, assertNotBusy, acquireLock, releaseLock, readLock, cleanupAfterRun, readLastMerge };
}

export type ProjectSpecService = ReturnType<typeof createProjectSpecService>;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
