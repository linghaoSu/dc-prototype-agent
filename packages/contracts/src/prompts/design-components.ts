import type { DesignComponentCatalog, DesignComponentCatalogEntry } from '../design-systems/component-catalog.js';

/**
 * Host contract: component marks on generated HTML.
 *
 * When a design system is active, every element that is an instance of one of
 * its components carries `data-od-component="<lib>/<name>"` on its root. The
 * viewer's component-annotation layer, the comment anchors, the page component
 * inventory (`GET …/files/<file>/components`, `od page components`) and the H1
 * conformance checker all read this attribute. The rule lives here, in one
 * place, so the classic, slim, API/BYOK and OD Next prompt paths cannot drift
 * — the same shape as `deck-framework.ts`.
 *
 * The directive is only ever rendered when a catalog with entries exists; a
 * run without a design system never sees it.
 */

export const DESIGN_COMPONENT_MARKS_HEADING = '## Design system component marks' as const;

export const DESIGN_COMPONENT_MARKS_MAX_LISTED = 80;

export function renderDesignComponentMarksDirective(catalog: DesignComponentCatalog | null | undefined): string | null {
  if (!catalog || catalog.entries.length === 0) return null;
  const listed = catalog.entries.slice(0, DESIGN_COMPONENT_MARKS_MAX_LISTED);
  const rest = catalog.entries.slice(DESIGN_COMPONENT_MARKS_MAX_LISTED);
  const lines = listed.map(renderEntryLine);
  // Beyond the detailed rows, the remaining refs still have to be nameable;
  // the model sees nothing else, so list them bare.
  if (rest.length > 0) lines.push(`- Also: ${rest.map((entry) => `\`${entry.ref}\``).join(', ')}`);

  return [
    DESIGN_COMPONENT_MARKS_HEADING,
    '',
    'Every element that is an instance of a design-system component gets `data-od-component="<lib>/<name>"` on its ROOT element only, next to its `data-od-id`. Use exactly the `<lib>/<name>` values below — they are the manifest identities the viewer, the comment anchors and the page component inventory read back. Do not invent names, do not mark the inner parts of a component (icon, label, caret), and do not mark plain layout wrappers or page text that is not a component.',
    'Example: `<button class="btn b-primary" data-od-id="create-cluster" data-od-component="core/button">创建集群</button>`.',
    '',
    `Components of ${catalog.brandId}:`,
    ...lines,
  ].join('\n');
}

function renderEntryLine(entry: DesignComponentCatalogEntry): string {
  const parts = [`\`${entry.ref}\``];
  if (entry.displayName && entry.displayName !== entry.name) parts.push(entry.displayName);
  const selectors = [...entry.selectors, ...(entry.hintSelectors ?? [])];
  if (selectors.length > 0) parts.push(`(${selectors.slice(0, 4).join(', ')})`);
  return `- ${parts.join(' — ')}`;
}
