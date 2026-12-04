/**
 * Daemon-side design-conformance service (H1): resolves the design system a
 * project is bound to (through the request actor's catalogue partition —
 * the same visibility rules the run prompt uses), reads a page, runs the
 * pure checker and caches the summary beside the page in its
 * `.artifact.json`. Routes, the run-end hook and the lint endpoint all go
 * through here; nothing else reads the checker directly.
 */

import type {
  DesignConformanceCachedSummary,
  DesignConformanceReport,
  DesignConformanceSources,
  ProjectFileConformanceResponse,
} from '@open-design/contracts';

import { checkDesignConformance, prepareDesignConformanceSources } from './check.js';

export interface DesignConformanceDesignSystem {
  id: string;
  title?: string | null;
  sources: DesignConformanceSources;
}

export interface DesignConformanceProject {
  id: string;
  designSystemId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface DesignConformanceServiceDeps {
  /**
   * Resolve a design system's raw package files as `actor` may see them for
   * `project`; null when it is invisible to that actor, has no `tokens.css`,
   * or does not exist. `project` is null only for inline-source lint calls.
   */
  loadDesignSystem: (designSystemId: string, project: DesignConformanceProject | null, actor: unknown) => Promise<DesignConformanceDesignSystem | null>;
  /** Read a project page's text plus the file facts the cache is keyed on; null when missing or not text. */
  readProjectFile: (project: DesignConformanceProject, name: string, actor: unknown) => Promise<{ content: string; size: number; mtime: number; artifactManifest?: { designSystemId?: string | null } | null } | null>;
  /** Persist the cached summary into the page's `.artifact.json`; best effort. */
  patchArtifactManifestMetadata: (project: DesignConformanceProject, name: string, patch: Record<string, unknown>, actor: unknown) => Promise<unknown>;
  log?: (message: string) => void;
}

export interface DesignConformanceService {
  /** Check raw HTML against a design system id (resolved for `actor`/`project`) or explicit sources. */
  check(input: { html: string; designSystemId?: string; sources?: DesignConformanceSources; project?: DesignConformanceProject | null; actor?: unknown; file?: string }): Promise<DesignConformanceReport | null>;
  /** Full report for a project page (recomputed; cheap and deterministic). */
  checkProjectFile(project: DesignConformanceProject, name: string, actor: unknown): Promise<ProjectFileConformanceResponse>;
  /** Recompute a page after a run wrote it and cache the summary in its sidecar. */
  refreshProjectFile(project: DesignConformanceProject, name: string, actor: unknown): Promise<DesignConformanceCachedSummary | null>;
  /** The design system a page is checked against: the project's binding, else the artifact's. */
  designSystemIdFor(project: DesignConformanceProject, artifactDesignSystemId?: string | null): string | null;
  /**
   * A checker bound to one design system, loaded and prepared ONCE: a caller
   * checking several documents in one job (the H5 run-end hook, a grid of
   * variants) uses this instead of `check`, which reloads the package per call.
   * Null when the design system is unavailable to `actor` for `project`.
   */
  checker(designSystemId: string, project: DesignConformanceProject | null, actor: unknown): Promise<((input: { html: string; file?: string }) => DesignConformanceReport) | null>;
}

const isHtmlPath = (name: string): boolean => /\.html?$/i.test(name);

export function createDesignConformanceService(deps: DesignConformanceServiceDeps): DesignConformanceService {
  const log = deps.log ?? (() => {});

  const designSystemIdFor: DesignConformanceService['designSystemIdFor'] = (project, artifactDesignSystemId) => {
    const own = typeof project.designSystemId === 'string' ? project.designSystemId.trim() : '';
    if (own) return own;
    const fromArtifact = typeof artifactDesignSystemId === 'string' ? artifactDesignSystemId.trim() : '';
    return fromArtifact || null;
  };

  const check: DesignConformanceService['check'] = async ({ html, designSystemId, sources, project, actor, file }) => {
    if (sources) {
      return checkDesignConformance({
        html,
        sources,
        designSystem: { id: designSystemId ?? 'inline' },
        ...(file ? { file } : {}),
      });
    }
    if (!designSystemId) return null;
    const system = await deps.loadDesignSystem(designSystemId, project ?? null, actor ?? null);
    if (!system) return null;
    return checkDesignConformance({
      html,
      sources: system.sources,
      designSystem: { id: system.id, ...(system.title !== undefined ? { title: system.title } : {}) },
      ...(file ? { file } : {}),
    });
  };

  const checker: DesignConformanceService['checker'] = async (designSystemId, project, actor) => {
    const system = await deps.loadDesignSystem(designSystemId, project, actor ?? null);
    if (!system) return null;
    const prepared = prepareDesignConformanceSources(system.sources);
    const designSystem = { id: system.id, ...(system.title !== undefined ? { title: system.title } : {}) };
    return ({ html, file }) => checkDesignConformance({ html, sources: system.sources, prepared, designSystem, ...(file ? { file } : {}) });
  };

  const readPage = async (project: DesignConformanceProject, name: string, actor: unknown) => {
    if (!isHtmlPath(name)) return { response: { designSystemId: designSystemIdFor(project), report: null, reason: 'not-html' } as ProjectFileConformanceResponse };
    const file = await deps.readProjectFile(project, name, actor);
    const designSystemId = designSystemIdFor(project, file?.artifactManifest?.designSystemId);
    if (!designSystemId) return { response: { designSystemId: null, report: null, reason: 'no-design-system' } as ProjectFileConformanceResponse };
    if (!file) return { response: { designSystemId, report: null, reason: 'not-html' } as ProjectFileConformanceResponse };
    const report = await check({ html: file.content, designSystemId, project, actor, file: name });
    if (!report) return { response: { designSystemId, report: null, reason: 'design-system-unavailable' } as ProjectFileConformanceResponse };
    return { response: { designSystemId, report } as ProjectFileConformanceResponse, file };
  };

  const checkProjectFile: DesignConformanceService['checkProjectFile'] = async (project, name, actor) =>
    (await readPage(project, name, actor)).response;

  const refreshProjectFile: DesignConformanceService['refreshProjectFile'] = async (project, name, actor) => {
    try {
      const { response, file } = await readPage(project, name, actor);
      if (!response.report || !response.designSystemId || !file) return null;
      const cached: DesignConformanceCachedSummary = {
        version: 1,
        designSystemId: response.designSystemId,
        designSystemDigest: response.report.designSystem.digest ?? '',
        sourceSha256: response.report.sourceSha256,
        fileSize: file.size,
        fileMtime: file.mtime,
        checkedAt: response.report.checkedAt,
        summary: response.report.summary,
      };
      await deps.patchArtifactManifestMetadata(project, name, { designConformance: cached }, actor);
      return cached;
    } catch (err) {
      log(`[design-conformance] refresh failed for ${project.id}/${name}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  return { check, checkProjectFile, refreshProjectFile, designSystemIdFor, checker };
}
