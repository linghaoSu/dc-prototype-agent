import type {
  DesignTemplatePage,
  DesignTemplateRegion,
  DesignTemplateStructure,
} from '../design-systems/template-pages.js';
import { DESIGN_TEMPLATE_PAGE_ATTRIBUTE, designTemplateSkeletonIds } from '../design-systems/template-pages.js';

/**
 * Host contract: a page started from a design-system template page (样板页).
 *
 * The daemon resolves the chosen template to its skeleton (regions, headings,
 * components, control counts — never the page's HTML) and every prompt path
 * renders THIS directive from it: classic and slim (`apps/daemon/src/prompts/system.ts`),
 * API/BYOK (`packages/contracts/src/prompts/system.ts`) and OD Next
 * (`od-next-strategy.ts`, as an `<od-next-context kind="instruction">` block).
 * One source, the same shape as `deck-framework.ts` and `design-components.ts`.
 *
 * The directive asks for `data-od-template-page="<id>"` on `<body>` so the
 * run-end hook can record `basedOn` on exactly the pages that follow the
 * template, and for the skeleton's `data-od-id`s so a later check can tell
 * whether a page still follows it.
 */

export const DESIGN_TEMPLATE_PAGE_HEADING = '## Template page baseline' as const;

export interface DesignTemplatePromptContext {
  designSystemId: string;
  template: DesignTemplatePage;
  structure: DesignTemplateStructure;
}

const MAX_SKELETON_LINES = 48;
/** Size caps: the directive is a summary and must stay one, whatever the page contains. */
export const DESIGN_TEMPLATE_DIRECTIVE_LIMITS = {
  heading: 80,
  componentsPerRegion: 12,
  name: 200,
  description: 200,
  idToken: 64,
  skeletonIds: 24,
  totalBytes: 6 * 1024,
} as const;

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function renderDesignTemplatePageDirective(context: DesignTemplatePromptContext | null | undefined): string | null {
  if (!context) return null;
  const { template, structure } = context;
  const limits = DESIGN_TEMPLATE_DIRECTIVE_LIMITS;
  const displayName = clip(template.displayName, limits.name);
  const description = template.description ? clip(template.description, limits.description) : '';
  const templateId = clip(template.id, limits.idToken);
  const lines: string[] = [];
  renderRegions(structure.regions, 0, lines);
  const allSkeletonIds = designTemplateSkeletonIds(structure).map((id) => clip(id, limits.idToken));
  const skeletonIds = allSkeletonIds.slice(0, limits.skeletonIds);
  const skeletonIdNote = allSkeletonIds.length > skeletonIds.length ? `, +${allSkeletonIds.length - skeletonIds.length} more` : '';
  const out = [
    DESIGN_TEMPLATE_PAGE_HEADING,
    '',
    `This page starts from the design system's template page "${displayName}" (\`${clip(template.page, limits.name)}\`, kind: ${template.kind}).${description ? ` ${description}` : ''}`,
    '',
    'Rules:',
    `- Keep the template's skeleton: the same regions in the same order and nesting, each region root carrying the same \`data-od-id\` as below${skeletonIds.length > 0 ? ` (${skeletonIds.map((id) => `\`${id}\``).join(', ')}${skeletonIdNote})` : ''}. Add regions only when the brief needs them; drop none without saying so.`,
    `- Put \`${DESIGN_TEMPLATE_PAGE_ATTRIBUTE}="${templateId}"\` on \`<body>\`.`,
    '- Reuse the same design-system components the template uses in each region (marked with `data-od-component` as listed) and keep the top bar, navigation and action bar where the template has them.',
    '- Fill every region with THIS brief\'s content: its titles, fields, columns, actions and copy. Never carry over the template\'s sample text, sample data or sample entity names.',
    '- The skeleton below is a summary, not the page: write the page yourself from the design system; do not fetch or copy the template file.',
    '',
    `Skeleton of "${displayName}":`,
    ...(lines.length > 0 ? lines : ['- (the template page has no landmark regions; follow its kind and the design system)']),
  ];
  return capBytes(out.join('\n'), limits.totalBytes);
}

/** Hard ceiling on the whole directive: drop trailing skeleton lines until it fits. */
function capBytes(text: string, maxBytes: number): string {
  const size = (value: string) => new TextEncoder().encode(value).length;
  if (size(text) <= maxBytes) return text;
  const lines = text.split('\n');
  while (lines.length > 1 && size(lines.join('\n')) > maxBytes) {
    lines.pop();
    if (lines[lines.length - 1] !== '- …') lines.push('- …');
    if (size(lines.join('\n')) > maxBytes) lines.pop();
  }
  return lines.join('\n');
}

function renderRegions(regions: DesignTemplateRegion[], depth: number, out: string[]): void {
  for (const region of regions) {
    if (out.length >= MAX_SKELETON_LINES) {
      if (out[out.length - 1] !== '- …') out.push('- …');
      return;
    }
    out.push(`${'  '.repeat(depth)}- ${describeRegion(region)}`);
    renderRegions(region.children, depth + 1, out);
  }
}

function describeRegion(region: DesignTemplateRegion): string {
  const limits = DESIGN_TEMPLATE_DIRECTIVE_LIMITS;
  const tag = clip(region.tag, limits.idToken);
  const head = region.odId ? `<${tag} data-od-id="${clip(region.odId, limits.idToken)}">` : `<${tag}>`;
  const parts: string[] = [`${head} ${region.role}`];
  if (region.heading) parts.push(`"${clip(region.heading, limits.heading)}"`);
  const details: string[] = [];
  const components = countBy(region.components);
  if (components.length > 0) {
    const shown = components.slice(0, limits.componentsPerRegion).map(([ref, count]) => (count > 1 ? `${clip(ref, limits.idToken)} ×${count}` : clip(ref, limits.idToken)));
    if (components.length > shown.length) shown.push(`+${components.length - shown.length} more`);
    details.push(shown.join(', '));
  }
  const { buttons, inputs, links } = region.controls;
  const controls: string[] = [];
  if (buttons > 0) controls.push(`${buttons} button${buttons > 1 ? 's' : ''}`);
  if (inputs > 0) controls.push(`${inputs} input${inputs > 1 ? 's' : ''}`);
  if (links > 0) controls.push(`${links} link${links > 1 ? 's' : ''}`);
  if (controls.length > 0) details.push(controls.join(', '));
  if (details.length > 0) parts.push(`— ${details.join('; ')}`);
  return parts.join(' ');
}

function countBy(values: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()];
}
