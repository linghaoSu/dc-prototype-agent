import type { VariantAxesResponse, VariantPlanResponse, VariantsIndexResponse } from '@open-design/contracts';

/**
 * Human output for `od page expand` / `od page variants`: axis and value names
 * the designer gave the page, never selectors or attribute names (those ride
 * `--json`).
 */

const SOURCE_LABEL: Record<string, string> = {
  controls: 'from a control on the page',
  'page-state': 'a state the page declares',
  spec: 'from the requirement spec',
  manual: 'added by hand',
  component: 'component variants',
};

export function formatVariantAxes(data: VariantAxesResponse): string {
  if (data.axes.length === 0) return `${data.file}: no switchable controls or declared states were found. Add a state by hand with the picker, or ask the agent to add one.`;
  const lines = [`${data.file}: ${data.axes.length} axis${data.axes.length === 1 ? '' : 'es'} to expand on`];
  for (const axis of data.axes) {
    const values = axis.values.map((value) => value.label).join(' / ');
    const more = axis.moreValues?.length ? ` (+${axis.moreValues.length} more)` : '';
    lines.push(`  ${axis.id.padEnd(28)} ${axis.label || axis.id} — ${values}${more}  · ${SOURCE_LABEL[axis.source] ?? axis.source}${axis.selectedByDefault ? '' : '  (off by default)'}`);
  }
  lines.push('', 'Plan a grid with: od page expand <project> <file> --axis <axisId>=<value>,<value> [--axis …] --plan');
  return lines.join('\n');
}

export function formatVariantPlan(plan: VariantPlanResponse): string {
  if (plan.overflow?.suggestion === 'too-many') {
    return `${plan.file}: ${plan.overflow.total} combinations is more than the limit of ${plan.overflow.cap}. Pick fewer values per axis, or fewer axes.`;
  }
  const lines = [`${plan.file}: ${plan.variants.length} state${plan.variants.length === 1 ? '' : 's'} across ${plan.axes.map((axis) => axis.label || axis.id).join(' × ')}`];
  if (plan.overflow) {
    lines.push(`  More than ${plan.overflow.cap} at once — ${plan.overflow.suggestion === 'group' ? `split into ${plan.groups?.length ?? 0} groups by ${plan.axes[0]?.label ?? 'the first axis'}` : 'sample first / middle / last values of each axis'}.`);
  }
  const needsAgent = plan.variants.filter((variant) => variant.apply === 'agent').length;
  for (const variant of plan.variants.slice(0, 40)) lines.push(`  ${variant.state.padEnd(36)} ${variant.label}${variant.apply === 'agent' ? '  (needs the agent)' : ''}`);
  if (plan.variants.length > 40) lines.push(`  … ${plan.variants.length - 40} more`);
  if (needsAgent > 0) lines.push('', `${needsAgent} state${needsAgent === 1 ? '' : 's'} cannot be switched by the page itself and would need the agent to build them.`);
  return lines.join('\n');
}

export function formatVariantsIndex(data: VariantsIndexResponse): string {
  const lines: string[] = [];
  const states = data.index?.states ?? [];
  if (states.length === 0 && data.discoveredStates.length === 0) lines.push(`${data.file}: the page has no named states yet.`);
  else {
    lines.push(`${data.file}: ${data.discoveredStates.length} named state${data.discoveredStates.length === 1 ? '' : 's'} on the page`);
    for (const state of data.discoveredStates) {
      const recorded = states.find((entry) => entry.state === state);
      lines.push(`  ${state.padEnd(36)} ${recorded?.label ?? ''}${recorded ? `  · ${recorded.source === 'promoted' ? 'promoted from the grid' : recorded.source === 'agent' ? 'built by the agent' : 'declared by the page'}` : ''}`.trimEnd());
    }
  }
  if (data.specCoverage && data.specCoverage.total > 0) {
    const coverage = data.specCoverage;
    lines.push('', `Requirement spec states covered ${coverage.covered.length}/${coverage.total} (${coverage.entity})${coverage.missing.length > 0 ? ` · no page yet: ${coverage.missing.map((state) => state.label).join(', ')}` : ''}`);
  }
  if (data.axes.length > 0) lines.push('', `${data.axes.length} axis${data.axes.length === 1 ? '' : 'es'} available — run \`od page expand\` to list them.`);
  return lines.join('\n');
}

export function formatVariantSnapshotResult(data: { file: string; screenId: string; attached: Array<{ stateId: string; pageState: string; snapshotId: string }>; captured: unknown }): string {
  const lines = [`${data.file}: ${data.attached.length} state${data.attached.length === 1 ? '' : 's'} attached to the requirement spec (${data.screenId})`];
  for (const entry of data.attached) lines.push(`  ${entry.stateId.padEnd(24)} ← ${entry.pageState}`);
  const captured = data.captured as { error?: string } | null;
  lines.push(captured && typeof captured.error === 'string' ? `  Screenshots not captured yet (${captured.error}); the document captures them when a browser is available.` : '  Screenshots captured into the requirement spec document.');
  return lines.join('\n');
}
