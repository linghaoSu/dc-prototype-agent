/**
 * Resolves the design system a conformance check reads, the same way the run
 * prompt does: through the request actor's catalogue partition (A1). Lives
 * apart from server.ts so the refusal rules are unit-testable with fakes.
 */

import type { DesignConformanceSources } from '@open-design/contracts';

import type { DesignConformanceDesignSystem, DesignConformanceProject } from './service.js';

export interface DesignSystemCatalogSummary {
  id: string;
  title?: string | null;
  source?: string;
}

export interface DesignSystemCatalogPartition<S extends DesignSystemCatalogSummary = DesignSystemCatalogSummary> {
  listOptions: Record<string, unknown>;
  visible: (summary: S) => boolean;
  userRootFor: (summary: S) => string;
}

export interface DesignSystemConformanceLoaderDeps<S extends DesignSystemCatalogSummary = DesignSystemCatalogSummary> {
  multiUser: boolean;
  builtInRoot: string;
  /** The run-path partition for a project and actor (`runDesignSystemCatalog`). */
  catalogFor: (project: DesignConformanceProject | null, actor: unknown) => Promise<DesignSystemCatalogPartition<S>>;
  listDesignSystems: (listOptions: Record<string, unknown>) => Promise<readonly S[]>;
  readSources: (root: string, designSystemId: string) => Promise<DesignConformanceSources | null>;
}

export function createDesignSystemConformanceLoader<S extends DesignSystemCatalogSummary>(deps: DesignSystemConformanceLoaderDeps<S>) {
  return async (designSystemId: string, project: DesignConformanceProject | null, actor: unknown): Promise<DesignConformanceDesignSystem | null> => {
    // Without a project there is no partition to resolve in: on a multi-user
    // daemon a bare id is refused rather than guessed from shared roots.
    if (!project && deps.multiUser) return null;
    const catalog = await deps.catalogFor(project, actor);
    const summary = (await deps.listDesignSystems(catalog.listOptions)).find(
      (system) => system.id === designSystemId && catalog.visible(system),
    );
    if (!summary) return null;
    const userRoot = catalog.userRootFor(summary);
    const roots = summary.source === 'built-in'
      ? [deps.builtInRoot]
      : designSystemId.startsWith('user:') ? [userRoot] : [deps.builtInRoot, userRoot];
    for (const root of roots) {
      const sources = await deps.readSources(root, designSystemId);
      if (sources) return { id: designSystemId, title: summary.title ?? null, sources };
    }
    return null;
  };
}
