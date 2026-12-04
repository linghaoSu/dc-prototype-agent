import type { ChatRequirementsDocRef } from '../api/requirements-doc.js';
import { REQUIREMENTS_DOC_PATH, REQUIREMENTS_LIMITS, REQUIREMENTS_MAIN_ID, REQUIREMENTS_PAGE_META_NAME, REQUIREMENTS_VERSIONS_DIR } from '../api/requirements-doc.js';

/** User-chosen text (titles, section ids) set inline in the directive: one line, no backticks or quotes that could close the span. */
function inline(text: string, max = 120): string {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f`"\\]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);
}

/**
 * Host contract: a run that writes the requirements document, designs pages
 * from it, or syncs it back from the pages (document-first lifecycle).
 *
 * The daemon resolves `ChatRequest.requirementsDoc` to the text the run needs
 * (a confirmed version, the working draft, or nothing for `author`) and every
 * prompt path renders THIS directive from it: classic and slim
 * (`apps/daemon/src/prompts/system.ts`), API/BYOK
 * (`packages/contracts/src/prompts/system.ts`) and OD Next
 * (`od-next-strategy.ts`, `<od-next-context kind="instruction" name="requirements-document">`).
 * Same one-source shape as `design-template-page.ts`.
 */

export const REQUIREMENTS_DOC_HEADING = '## Requirements document' as const;

/** One requirement's text as a design run receives it. */
export interface RequirementsDocPromptSource {
  reqId: string;
  title: string;
  /** Confirmed version number the text is, or null for the unconfirmed draft. */
  version: number | null;
  content: string | null;
  truncated: boolean;
  /** Where the full text lives (the version file or the working draft). */
  sourcePath: string;
  /** The section ids this run designs (all when absent). */
  sections?: string[];
}

export interface RequirementsDocPromptContext {
  mode: ChatRequirementsDocRef['mode'];
  /** The requirement an author / sync run writes, or a design run's first target. Absent = `main`. */
  reqId?: string;
  title?: string;
  /** Confirmed version number the text is, or null for the working draft / nothing. */
  version: number | null;
  /** The document text (design: the source of truth; author / sync: the current draft, if any). */
  content: string | null;
  /** The text was cut to `REQUIREMENTS_LIMITS.promptBytes`; the rest is in the file. */
  truncated: boolean;
  /** Where the full text lives (the version file or the working draft). */
  sourcePath: string;
  /** Design runs: every requirement designed from (first = the fields above). Absent = just the fields above. */
  sources?: RequirementsDocPromptSource[];
}

const SECTION_OUTLINE = [
  '背景与目标 (Background and goals)',
  '用户与角色 (Users and roles)',
  '功能范围 (Scope: in / out)',
  '主要流程 (Main flows)',
  '页面清单 (Pages: one line per page with its purpose)',
  '业务规则 (Business rules)',
  '数据字段 (Data fields)',
  '验收标准 (Acceptance criteria, Given/When/Then)',
  '待确认问题 (Open questions)',
];

/** Cut to `maxBytes` on a line boundary. */
export function clipRequirementsForPrompt(text: string, maxBytes: number = REQUIREMENTS_LIMITS.promptBytes): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return { text, truncated: false };
  const lines = text.split('\n');
  const out: string[] = [];
  let size = 0;
  for (const line of lines) {
    const next = encoder.encode(`${line}\n`).length;
    if (size + next > maxBytes) break;
    out.push(line);
    size += next;
  }
  return { text: out.join('\n'), truncated: true };
}

function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}markdown\n${text.replace(/\s+$/u, '')}\n${fence}`;
}

export function renderRequirementsDocDirective(context: RequirementsDocPromptContext | null | undefined): string | null {
  if (!context) return null;
  const truncatedNote = context.truncated ? `\n(The text above is cut short; read the full document from \`${context.sourcePath}\`.)` : '';
  const reqId = context.reqId ?? REQUIREMENTS_MAIN_ID;
  const draftPath = context.mode === 'design' ? REQUIREMENTS_DOC_PATH : context.sourcePath;
  const named = context.title && context.title !== reqId ? `"${inline(context.title)}" (id \`${reqId}\`)` : `\`${reqId}\``;
  if (context.mode === 'author') {
    return [
      REQUIREMENTS_DOC_HEADING,
      '',
      `This turn writes the requirement ${named}, \`${draftPath}\`, BEFORE any interface is designed. The project may hold several requirements; this turn is about this one only. A product manager will read it, confirm it, and only then are pages designed from it.`,
      '',
      'Rules:',
      `- Write or update only \`${draftPath}\` (Markdown). Do not create or change HTML pages, prototypes, other requirements or other deliverables in this turn.`,
      `- Never write a version file (\`v<n>.md\`) or \`requirement.json\` anywhere under \`${REQUIREMENTS_VERSIONS_DIR}/\`: those are confirmed versions and metadata, and only the host writes them.`,
      '- Build it from the brief, the conversation and any attached sketches, screenshots or files. Where something is unknown, list it under the open-questions section instead of inventing it; you may also ask with a <question-form>.',
      '- Use one `## ` heading per section, in the language the user writes in. Suggested sections:',
      ...SECTION_OUTLINE.map((s) => `  - ${s}`),
      '- Keep headings stable when you revise the document: pages designed from it are linked section by section.',
      ...(context.content ? ['', 'The current draft (revise it; keep what still holds):', fenced(context.content) + truncatedNote] : []),
    ].join('\n');
  }
  if (context.mode === 'sync-from-pages') {
    return [
      REQUIREMENTS_DOC_HEADING,
      '',
      `This turn brings the requirement ${named}, \`${draftPath}\`, in line with the pages that exist now. The result is a new DRAFT that has to be confirmed again; confirmed versions are never changed.`,
      '',
      'Rules:',
      `- Read the project's pages and update only \`${draftPath}\`. Do not change the pages or other requirements.`,
      '- Describe only what belongs to this requirement; other requirements of the project are written separately.',
      `- Never write a version file (\`v<n>.md\`) or \`requirement.json\` under \`${REQUIREMENTS_VERSIONS_DIR}/\`.`,
      '- Keep the existing `## ` headings and their order where they still apply; add a section rather than renaming one.',
      '- Describe what the pages actually do; mark anything the pages imply but no one decided under the open-questions section.',
      ...(context.content ? ['', 'The current document:', fenced(context.content) + truncatedNote] : []),
    ].join('\n');
  }
  const sources: RequirementsDocPromptSource[] = context.sources && context.sources.length > 0
    ? context.sources
    : [{ reqId, title: context.title ?? reqId, version: context.version, content: context.content, truncated: context.truncated, sourcePath: context.sourcePath }];
  const describe = (src: RequirementsDocPromptSource) => {
    const label = src.version === null ? 'the UNCONFIRMED draft' : `confirmed version v${src.version}`;
    const name = src.title && src.title !== src.reqId ? `"${inline(src.title)}" (id \`${src.reqId}\`)` : `\`${src.reqId}\``;
    return `${name}, ${label} (\`${src.sourcePath}\`)`;
  };
  const anyDraft = sources.some((src) => src.version === null);
  const scoped = sources.filter((src) => src.sections && src.sections.length > 0);
  const lead = sources.length === 1
    ? `Design the interface from the project's requirement ${describe(sources[0]!)}. It is the source of truth for what the pages do: their purpose, flows, fields, rules and acceptance criteria.`
    : `Design the interface from these ${sources.length} requirements of the project; together they are the source of truth for what the pages do (purpose, flows, fields, rules, acceptance criteria):\n${sources.map((src) => `- ${describe(src)}`).join('\n')}`;
  const body = sources.map((src) => {
    const note = src.truncated ? `\n(The text above is cut short; read the full document from \`${src.sourcePath}\`.)` : '';
    const heading = sources.length > 1 ? `### ${inline(src.title || src.reqId)} (\`${src.reqId}\`, ${src.version === null ? 'draft' : `v${src.version}`})\n` : '';
    return `${heading}${src.content ? fenced(src.content) + note : `(The document is empty; read \`${src.sourcePath}\`.)`}`;
  });
  return [
    REQUIREMENTS_DOC_HEADING,
    '',
    lead,
    '',
    'Rules:',
    '- Cover what the requirements ask for; do not add features, fields or flows they do not mention. If they are silent or contradictory on something the design needs, say so in your reply (or ask with a <question-form>) instead of deciding it silently.',
    '- Follow the project\'s design system for every visual decision; the requirements decide content and behaviour, not styling.',
    ...scoped.map((src) => `- From \`${src.reqId}\`, design only the sections ${src.sections!.map((id) => `\`${inline(id, 80)}\``).join(', ')} (by their \`## \` heading); the rest of that document is context.`),
    ...(sources.length > 1 ? [`- In the \`<head>\` of every page you create or change, say which of these requirements it implements: \`<meta name="${REQUIREMENTS_PAGE_META_NAME}" content="${sources.map((src) => src.reqId).join(' ')}">\` with only the ids that apply to that page. The page is linked only to those requirements, so a later change to another one does not flag it.`] : []),
    `- Do not edit any requirements document (\`${REQUIREMENTS_DOC_PATH}\` or \`requirements.md\` files) or anything else under \`${REQUIREMENTS_VERSIONS_DIR}/\` in this turn.`,
    ...(anyDraft ? ['- A requirement marked as a draft is not confirmed yet; mention in your reply that the design follows an unconfirmed draft.'] : []),
    '',
    body.join('\n\n'),
  ].join('\n');
}
