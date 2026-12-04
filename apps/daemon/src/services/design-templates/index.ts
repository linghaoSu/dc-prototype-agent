import type {
  DesignTemplatePage,
  DesignTemplatePagesResponse,
  DesignTemplatePromptContext,
  PageBasedOn,
} from '@open-design/contracts';
import {
  missingDesignTemplateRegions,
  readDesignTemplatePageMarker,
  summarizeDesignTemplateStructure,
} from '@open-design/contracts';

/**
 * H3 template pages (样板页) — daemon service.
 *
 * Pure glue over the design-system readers: resolves a chosen template to
 * the prompt context (its skeleton, never its HTML), builds the designer-
 * facing listing, and plans the `basedOn` sidecar records a finished run
 * writes. Nothing here touches the filesystem; the readers are injected so
 * the root walk stays in `design-systems/server-services.ts` and the
 * run-end hook in `server.ts` stays a few lines that are easy to test.
 */

export interface DesignTemplateReadScope {
  workspaceId?: string | null;
  workspaceMemberId?: string | null;
  exactTeam?: boolean;
}

export interface DesignTemplateReaders {
  listTemplatePages: (designSystemId: string, scope?: DesignTemplateReadScope) => Promise<DesignTemplatePage[] | null>;
}

/**
 * Bare daemon URL of a template page. Workspace scoping of the URL is the
 * browser's job (`workspaceResourceUrl`), the same as the H2 preview URL.
 */
export function designTemplatePreviewUrl(designSystemId: string, page: string): string {
  const encodedPath = page.split('/').map(encodeURIComponent).join('/');
  return `/api/design-systems/${encodeURIComponent(designSystemId)}/static/${encodedPath}`;
}

export function withDesignTemplatePreviewUrl(
  designSystemId: string,
  template: DesignTemplatePage,
  previewUrlFor: (page: string) => string = (page) => designTemplatePreviewUrl(designSystemId, page),
): DesignTemplatePage & { previewUrl: string } {
  return { ...template, previewUrl: previewUrlFor(template.page) };
}

export async function listDesignTemplatePages(
  readers: Pick<DesignTemplateReaders, 'listTemplatePages'>,
  designSystemId: string,
  scope?: DesignTemplateReadScope,
  options: { previewUrlFor?: (page: string) => string } = {},
): Promise<DesignTemplatePagesResponse | null> {
  const templates = await readers.listTemplatePages(designSystemId, scope);
  if (templates === null) return null;
  return {
    designSystemId,
    templates: templates.map((template) => withDesignTemplatePreviewUrl(designSystemId, template, options.previewUrlFor)),
  };
}

/** The prompt context for a template page already read from its package: the skeleton summary, never the HTML. */
export function designTemplatePromptContext(designSystemId: string, detail: { template: DesignTemplatePage; html: string }): DesignTemplatePromptContext {
  return { designSystemId, template: detail.template, structure: summarizeDesignTemplateStructure(detail.html) };
}

export interface BasedOnPlanInput {
  /** HTML pages the run touched, with their current contents. */
  files: ReadonlyArray<{ relPath: string; html: string }>;
  context: DesignTemplatePromptContext;
  runId?: string;
  now: () => Date;
}

export interface BasedOnPlanEntry {
  relPath: string;
  basedOn: PageBasedOn;
  /** Skeleton ids the page does not carry (informational; the record is written regardless). */
  missingRegions: string[];
}

/**
 * Which touched pages follow the run's template. A page that declares the
 * marker (`data-od-template-page`) is attributed by it; when no touched page
 * declares any marker the run was still asked to start from the template,
 * so every touched page is attributed. A page that declares a DIFFERENT
 * template is never attributed to this one.
 */
export function planDesignTemplateBasedOn(input: BasedOnPlanInput): BasedOnPlanEntry[] {
  const { template, designSystemId, structure } = input.context;
  const marked = input.files.map((file) => ({ ...file, marker: readDesignTemplatePageMarker(file.html) }));
  const anyMarker = marked.some((file) => file.marker !== null);
  const chosen = anyMarker
    ? marked.filter((file) => file.marker === template.id)
    : marked;
  const at = input.now().toISOString();
  return chosen.map((file) => ({
    relPath: file.relPath,
    basedOn: {
      version: 1,
      designSystemId,
      templateId: template.id,
      templatePage: template.page,
      displayName: template.displayName,
      at,
      ...(input.runId ? { runId: input.runId } : {}),
    },
    missingRegions: missingDesignTemplateRegions(structure, file.html),
  }));
}
