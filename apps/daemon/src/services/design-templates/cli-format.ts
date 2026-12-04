import type { DesignTemplatePagesResponse, PageBasedOnResponse } from '@open-design/contracts';

/**
 * Human output for `od ds templates` and `od page based-on`. Designer-facing
 * words only: template names, kinds and preview links — no element names or
 * attribute ids. The run's `--json` output carries everything.
 */

const KIND_LABEL: Record<string, string> = {
  shell: 'Shell',
  list: 'List',
  detail: 'Detail',
  form: 'Form',
  wizard: 'Step form',
  tabs: 'Tabs',
  cards: 'Cards',
  other: 'Other',
};

export function formatTemplatePages(data: DesignTemplatePagesResponse, options: { daemonUrl?: string } = {}): string {
  if (data.templates.length === 0) return `No template pages in ${data.designSystemId}.`;
  const lines: string[] = [`Template pages of ${data.designSystemId} (${data.templates.length}):`];
  const byKind = new Map<string, DesignTemplatePagesResponse['templates']>();
  for (const template of data.templates) {
    const list = byKind.get(template.kind) ?? [];
    list.push(template);
    byKind.set(template.kind, list);
  }
  for (const [kind, templates] of byKind) {
    lines.push('', `${KIND_LABEL[kind] ?? kind}`);
    for (const template of templates) {
      const url = options.daemonUrl ? `${options.daemonUrl}${template.previewUrl}` : template.previewUrl;
      lines.push(`  ${template.id.padEnd(22)} ${template.displayName}${template.description ? ` — ${template.description}` : ''}`);
      lines.push(`  ${''.padEnd(22)} ${url}`);
    }
  }
  return lines.join('\n');
}

export function formatBasedOn(data: PageBasedOnResponse, options: { daemonUrl?: string } = {}): string {
  if (!data.basedOn) return `${data.file}: not started from a template page.`;
  const name = data.template?.displayName ?? data.basedOn.displayName ?? data.basedOn.templateId;
  const lines = [`${data.file}: based on template page "${name}" (${data.basedOn.designSystemId}), recorded ${data.basedOn.at}.`];
  if (data.template) {
    const url = options.daemonUrl ? `${options.daemonUrl}${data.template.previewUrl}` : data.template.previewUrl;
    lines.push(`  Preview: ${url}`);
  } else {
    lines.push('  The design system no longer lists this template page.');
  }
  if (data.missingRegions && data.missingRegions.length > 0) {
    lines.push(`  The page no longer has ${data.missingRegions.length} of the template's main areas.`);
  }
  return lines.join('\n');
}
