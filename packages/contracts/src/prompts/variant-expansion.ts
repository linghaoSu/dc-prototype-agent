import { VARIANT_COPY_OF_ATTRIBUTE, VARIANT_EXPANSION_LIMITS, variantCopiesDir, variantCopyFile, type ChatVariantExpansionRef } from '../api/variant-expansion.js';

/**
 * Host contract: add named states to a page (H5 variant expansion, agent path).
 *
 * The daemon sets `variantExpansion` from the run — never from prompt text —
 * and every prompt path renders THIS directive: classic and slim
 * (`apps/daemon/src/prompts/system.ts`), API/BYOK
 * (`packages/contracts/src/prompts/system.ts`) and OD Next
 * (`od-next-strategy.ts`, as an `<od-next-context kind="instruction">` block).
 * One source, the same shape as `design-template-page.ts` and `project-spec.ts`.
 *
 * `add-state` asks for the page's own convention (`prototype-spec-doc` §Prototype
 * states): one `?od-state=<name>` branch per state, declared as a literal
 * comparison so the Flow discoverer and the run-end hook can see it, with the
 * default behaviour untouched. `copy-page` asks for one complete copy per state
 * under `<page>.variants/`, marked with `data-od-variant-of`, and forbids
 * touching the original.
 */

export const VARIANT_EXPANSION_HEADING = '## Page states to add' as const;

/** Size caps: the directive lists states; it must stay a list whatever the designer typed. */
export const VARIANT_EXPANSION_DIRECTIVE_LIMITS = {
  states: VARIANT_EXPANSION_LIMITS.agentStatesPerRun,
  label: 80,
  hint: 240,
  axisValue: 64,
  file: 200,
  totalBytes: 6 * 1024,
} as const;

export interface VariantExpansionDirectiveInput extends ChatVariantExpansionRef {
  /** `text_artifact` runs cannot write files: the page travels as an `<artifact>` block instead. */
  executionProfile?: 'filesystem' | 'text_artifact' | undefined;
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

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

export function renderVariantExpansionDirective(input: VariantExpansionDirectiveInput | null | undefined): string | null {
  if (!input || !Array.isArray(input.states) || input.states.length === 0) return null;
  const limits = VARIANT_EXPANSION_DIRECTIVE_LIMITS;
  const file = clip(input.file, limits.file);
  const states = input.states.slice(0, limits.states);
  const stateLines = states.map((entry) => {
    const axes = Object.entries(entry.axes ?? {}).map(([axis, value]) => `${clip(axis, limits.axisValue)} = ${clip(value, limits.axisValue)}`).join(', ');
    const meaning = entry.hint ? clip(entry.hint, limits.hint) : '';
    const target = input.mode === 'copy-page' ? ` → \`${clip(variantCopyFile(input.file, entry.state), limits.file)}\`` : '';
    return `- \`${entry.state}\` — "${clip(entry.label, limits.label)}"${axes ? ` (${axes})` : ''}${meaning ? `: ${meaning}` : ''}${target}`;
  });
  const artifactNote = input.executionProfile === 'text_artifact'
    ? 'This run cannot write files: return the complete page as one `<artifact>` block with the same path.'
    : null;
  const rules = input.mode === 'copy-page'
    ? [
      'Rules:',
      `- Do NOT edit \`${file}\`. For each state write ONE complete copy of the page at the path given above (create the \`.variants\` directory), showing that state on load.`,
      `- Put \`${VARIANT_COPY_OF_ATTRIBUTE}="<state>"\` on each copy's \`<body>\` so the host can attribute it.`,
      '- Each copy keeps the page\'s layout, design-system components, navigation and copy; only what the state changes differs (sample data, visibility, messages). Deterministic, no randomness, no network.',
      '- Do not add states that are not listed, and do not rename the ones that are.',
    ]
    : [
      'Rules:',
      `- Edit \`${file}\` in place. Each state is a branch the page renders on load when \`?od-state=<name>\` is present:`,
      '  `var state = new URLSearchParams(location.search).get(\'od-state\'); if (state === \'<name>\') { … }` — one literal comparison (or `switch` case) per state, exactly these names.',
      '- The default page (no parameter) must render exactly as before: no changed markup, text, data or behaviour outside the branches.',
      '- A branch changes only what the state means: sample data, visibility, messages, selected controls. Deterministic, no randomness, no network, no new pages.',
      '- Keep every `data-od-id` the page already has; a branch may add elements but never removes or renames existing anchors.',
      '- Do not add states that are not listed, and do not rename the ones that are.',
    ];
  const out = [
    VARIANT_EXPANSION_HEADING,
    '',
    `The page \`${file}\` needs ${states.length} named state${states.length > 1 ? 's' : ''} it cannot show yet${input.mode === 'copy-page' ? ', each as its own copy' : ''}:`,
    '',
    ...stateLines,
    '',
    ...rules,
    ...(artifactNote ? ['', artifactNote] : []),
  ];
  return capBytes(out.join('\n'), limits.totalBytes);
}

/**
 * The user message of a variant-expansion run: what the designer asked for, in
 * their words, so the conversation reads naturally. The rules live in the
 * directive above; this only names the page and the states. Composed on the
 * daemon so the web grid, `od page expand --generate` and MCP `expand_variants`
 * start the identical run.
 */
export function buildVariantExpansionMessage(input: ChatVariantExpansionRef): string {
  const limits = VARIANT_EXPANSION_DIRECTIVE_LIMITS;
  const states = input.states.slice(0, limits.states);
  const list = states.map((entry) => `- ${clip(entry.label, limits.label)}${entry.hint ? `: ${clip(entry.hint, limits.hint)}` : ''}`).join('\n');
  const head = input.mode === 'copy-page'
    ? `Add ${states.length} named state${states.length > 1 ? 's' : ''} for the page \`${clip(input.file, limits.file)}\` as separate copies under \`${variantCopiesDir(input.file)}/\`, without editing the page itself:`
    : `Add ${states.length} named state${states.length > 1 ? 's' : ''} to the page \`${clip(input.file, limits.file)}\`, keeping its default view unchanged:`;
  return `${head}\n${list}\n\nFollow the "${VARIANT_EXPANSION_HEADING.replace(/^#+\s*/, '')}" rules above.`;
}

/**
 * What the designer sees as their own turn in the conversation (and the
 * conversation title): product words, no state ids, no mention of prompts —
 * the same split H4 makes between the model-facing request and the summary row.
 */
export function buildVariantExpansionSummary(input: ChatVariantExpansionRef): string {
  const labels = input.states.slice(0, VARIANT_EXPANSION_DIRECTIVE_LIMITS.states).map((entry) => clip(entry.label, 40));
  const shown = labels.slice(0, 4).join('、') + (labels.length > 4 ? ' …' : '');
  const page = clip(input.file.replace(/^.*\//, ''), 60);
  return input.mode === 'copy-page'
    ? `为 ${page} 补 ${labels.length} 个状态（各生成一份副本）：${shown}`
    : `为 ${page} 补 ${labels.length} 个状态：${shown}`;
}
