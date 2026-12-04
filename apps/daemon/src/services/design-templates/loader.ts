/**
 * Resolves the design system a template-page read belongs to the same way
 * the run prompt and the H1 conformance check do: through the request
 * actor's catalogue partition (A1), then that partition's root. A sidecar's
 * `designSystemId` is agent-written data, so `/based-on` and the run-end
 * fallback must not turn it into a filesystem path on their own.
 */

import type { DesignTemplatePage } from '@open-design/contracts';

import type { DesignSystemCatalogPartition, DesignSystemCatalogSummary } from '../design-conformance/loader.js';

export interface DesignTemplateLoaderProject {
  id: string;
  designSystemId?: string | null | undefined;
  metadata?: Record<string, unknown> | null | undefined;
}

export interface DesignTemplateLoaderDeps<S extends DesignSystemCatalogSummary = DesignSystemCatalogSummary> {
  multiUser: boolean;
  builtInRoot: string;
  catalogFor: (project: DesignTemplateLoaderProject | null, actor: unknown) => Promise<DesignSystemCatalogPartition<S>>;
  listDesignSystems: (listOptions: Record<string, unknown>) => Promise<readonly S[]>;
  readTemplatePage: (root: string, designSystemId: string, templateId: string) => Promise<{ template: DesignTemplatePage; html: string } | null>;
}

export type DesignTemplatePageLoader = (
  designSystemId: string,
  templateId: string,
  project: DesignTemplateLoaderProject | null,
  actor: unknown,
) => Promise<{ template: DesignTemplatePage; html: string } | null>;

export function createDesignTemplatePageLoader<S extends DesignSystemCatalogSummary>(deps: DesignTemplateLoaderDeps<S>): DesignTemplatePageLoader {
  return async (designSystemId, templateId, project, actor) => {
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
      const detail = await deps.readTemplatePage(root, designSystemId, templateId);
      if (detail) return detail;
    }
    return null;
  };
}
