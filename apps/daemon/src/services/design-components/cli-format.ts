import type { AnnotatePageComponentsResponse, PageComponentsResponse } from '@open-design/contracts';

/**
 * Human rendering for `od page components|annotate`. Designer-facing: library
 * and component names first, counts, preview and docs links; the code `tag`
 * only appears behind `--dev`. Pure, so the CLI test can assert it directly.
 * The `--json` path echoes the contract DTO verbatim and never comes here.
 */
export function formatPageComponents(
  body: PageComponentsResponse,
  options: { dev?: boolean; daemonUrl?: string } = {},
): string {
  const lines: string[] = [];
  if (body.components.length === 0) {
    lines.push(`${body.file}: no design-system components marked yet.`);
    if (body.designSystemId) lines.push(`Run \`od page annotate <project> ${body.file}\` to recognize them.`);
    else lines.push('This project has no design system, so nothing can be recognized.');
    return lines.join('\n');
  }
  lines.push(`${body.file}: ${body.total} component instance${body.total === 1 ? '' : 's'} across ${body.components.length} component${body.components.length === 1 ? '' : 's'}`);
  const byLib = new Map<string, PageComponentsResponse['components']>();
  for (const component of body.components) {
    const list = byLib.get(component.lib) ?? [];
    list.push(component);
    byLib.set(component.lib, list);
  }
  for (const [libId, components] of byLib) {
    const lib = body.libs.find((entry) => entry.id === libId);
    const libLine = lib?.docsUrl ? `${lib.displayName} — ${lib.docsUrl}` : (lib?.displayName ?? libId);
    lines.push('', libLine);
    if (lib?.llmsUrl) lines.push(`  LLM docs: ${lib.llmsUrl}`);
    for (const component of components) {
      const parts = [`  ${component.displayName} ×${component.count}`];
      if (!component.known) parts.push('(not in the design system)');
      if (component.previewUrl) parts.push(`preview: ${absolute(component.previewUrl, options.daemonUrl)}`);
      if (options.dev && component.tag) parts.push(`<${component.tag}>`);
      if (options.dev) parts.push(`[${component.ref}]`);
      lines.push(parts.join('  '));
    }
  }
  return lines.join('\n');
}

export function formatAnnotateResult(body: AnnotatePageComponentsResponse, options: { dev?: boolean; daemonUrl?: string } = {}): string {
  const head = body.written
    ? `${body.file}: marked ${body.added} new component instance${body.added === 1 ? '' : 's'} (${body.existing} already marked).`
    : `${body.file}: nothing new to mark (${body.existing} already marked).`;
  const listing = formatPageComponents(
    { file: body.file, designSystemId: body.designSystemId, libs: [], components: body.components, total: body.total },
    options,
  );
  return body.components.length === 0 ? head : `${head}\n${listing.split('\n').slice(1).join('\n')}`;
}

function absolute(url: string, daemonUrl: string | undefined): string {
  if (!daemonUrl || /^https?:/i.test(url)) return url;
  return `${daemonUrl.replace(/\/$/, '')}${url}`;
}
