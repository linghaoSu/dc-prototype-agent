import {
  requirementSectionTexts,
  requirementsContentSha,
  splitSectionIntoSubblocks,
  type FigAnchor,
  type FigElement,
  type FigLink,
  type FigRequirement,
  type FigScreen,
} from '@open-design/contracts';

/** The private revision journal contains only source text and association decisions.
 * Its node identities always resolve against the FIG freshly read for this revision. */
export type RequirementJournal = {
  markdown: string;
  digest: string;
  choices: { link: FigLink; remove: boolean; fingerprint: string; digest: string }[];
};
type SourcePart = FigAnchor & { title: string; body: string };
type Target = { node: FigElement; screen: FigScreen };
const key = (a: FigAnchor) => JSON.stringify([a.section, a.block?.granularity, a.block?.id]);
const targetKey = (a: FigLink) => JSON.stringify([a.screen, a.node]);
const partKey = (a: FigLink) => key(a) + targetKey(a);
const fingerprint = (a: SourcePart) =>
  a.block ? requirementsContentSha(a.title + '\n' + a.body) : a.section;

function documentParts(markdown: string, atomic: boolean) {
  const parts: SourcePart[] = [];
  for (const [section, entry] of Object.entries(requirementSectionTexts(markdown))) {
    const body = (
      entry.title ? entry.text.split('\n').slice(1).join('\n') : entry.text.replace(/^# [^\n]+(?:\n|$)/u, '')
    ).trim();
    if (!entry.title && !body) continue;
    parts.push({ section, title: entry.title, body });
    for (const granularity of ['subheading', 'block'] as const) {
      if (!atomic && granularity === 'block') continue;
      for (const part of splitSectionIntoSubblocks(body, section, granularity)) {
        parts.push({
          section,
          block: { granularity, id: part.id },
          title: part.title ?? '',
          body: part.body,
        });
      }
    }
  }
  return parts;
}

function targets(screens: FigScreen[]) {
  const nodes = new Map<string, Target>();
  for (const screen of screens) {
    for (const root of screen.elements) {
      for (const node of [root, ...(root.nativePreview?.fields ?? [])]) {
        nodes.set(targetKey({ section: '', screen: screen.id, node: node.id }), { screen, node });
      }
    }
  }
  return nodes;
}

function plain(text: string) {
  return text
    .toLowerCase()
    .replace(/[（(](?:p[0-9o]|非?mvp)[)）]/gu, '')
    .replace(/模版/gu, '模板')
    .replace(/[^\p{L}\p{N}]/gu, '');
}
function matchTitle(title: string, label: string) {
  const name = plain(label);
  if (name.length < 2 || title.length < 2) return 0;
  if (title === name) return 100;
  if (title.includes(name) || name.includes(title))
    return 45 + Math.min(25, Math.min(name.length, title.length));
  return 0;
}

// Prefer original board headings and named controls. A heading with no evidence
// stays unlinked; a generic match must not jump to the first page in the file.
function sourceLinks(parts: SourcePart[], screens: FigScreen[]): FigLink[] {
  const result: FigLink[] = [];
  const pages = screens.filter((s) => !s.scene?.state);
  const headings = new Map<string, string>();
  function add(part: SourcePart, screen: FigScreen, node: FigElement) {
    result.push({
      section: part.section,
      ...(part.block ? { block: part.block } : {}),
      screen: screen.id,
      node: node.id,
    });
  }
  const header = (screen: FigScreen) =>
    screen.elements.find((n) => n.id.endsWith('/page-header') || n.id.endsWith('/heading'));
  for (const part of parts) {
    if (part.block?.granularity === 'block') continue;
    const title = plain(part.title);
    const parent = part.block && pages.find((s) => s.id === headings.get(part.section));
    const deployment =
      parent &&
      screens.find(
        (s) => s.scene?.deployment?.owner === parent.id && plain(s.scene.deployment.method) === title,
      );
    const ranked = pages
      .map((screen) => ({ screen, score: matchTitle(title, screen.name) }))
      .filter((t) => t.score > 0)
      .sort((a, b) => b.score - a.score);
    const best = ranked[0]?.score !== ranked[1]?.score ? ranked[0]?.screen : undefined;
    const page = deployment || best || parent;
    if (page && !part.block) headings.set(part.section, page.id);
    if (!part.block) {
      for (const screen of pages) {
        const label = header(screen);
        if (label && (part.body.includes(screen.id + '.html') || (screen.scene?.records?.pageName && part.body.includes(screen.scene.records.pageName)))) add(part, screen, label);
      }
    }
    if (!page) continue;
    const main = header(page);
    if (main && best && !deployment) add(part, page, main);
    // A method is a whole form state. Start at its source-backed selector
    // before offering matches such as the search field inside the panel.
    if (deployment) {
      const panel = page.elements.find((el) => el.id.endsWith('/base') && el.nativePreview);
      if (panel) add(part, page, panel);
    }
    const body = plain(part.body);
    const candidates = page.elements
      .flatMap((root) => [root, ...(root.nativePreview?.fields ?? [])])
      .filter((n) => n !== main && !/\/(?:bar|navigation|surface)$/.test(n.id))
      .map((node) => {
        const name = plain(node.dataKey || node.name);
        const score = Math.max(
          matchTitle(title, node.name),
          matchTitle(title, node.text),
          name.length >= 3 && body.includes(name) ? Math.min(name.length, 15) : 0,
        );
        return { node, score };
      })
      .filter((t) => t.score > 0)
      .sort((a, b) => b.score - a.score);
    for (const candidate of candidates.slice(0, 16)) add(part, page, candidate.node);
    if (!best && main && !candidates.length) add(part, page, main);
  }
  return result;
}

export function journalFor(markdown: string, previous?: RequirementJournal): RequirementJournal {
  return { markdown, digest: requirementsContentSha(markdown), choices: previous?.choices ?? [] };
}

export function setLink(journal: RequirementJournal, screens: FigScreen[], input: FigLink, remove = false) {
  const invalid = () => {
    throw Object.assign(Error('需求区块或 FIG 节点不存在，请重新选择'), { status: 400, code: 'BAD_REQUEST' });
  };
  if (
    !input ||
    typeof input.section !== 'string' ||
    typeof input.screen !== 'string' ||
    typeof input.node !== 'string' ||
    typeof remove !== 'boolean' ||
    !targets(screens).has(targetKey(input))
  )
    return invalid();
  const part = documentParts(journal.markdown, input.block?.granularity === 'block').find(
    (p) => key(p) === key(input),
  );
  if (!part || !!part.block !== !!input.block) return invalid();
  const link: FigLink = {
    section: part.section,
    ...(part.block ? { block: part.block } : {}),
    screen: input.screen,
    node: input.node,
  };
  const choices = journal.choices.filter((c) => {
    if (
      targetKey(c.link) !== targetKey(link) ||
      c.link.section !== link.section ||
      c.link.block?.granularity !== link.block?.granularity
    )
      return true;
    // Within the same document, identical paragraphs are distinguished by
    // their ordinal. After a move, replace by the unique original content.
    return c.digest === journal.digest ? key(c.link) !== key(link) : c.fingerprint !== fingerprint(part);
  });
  if (choices.length >= 2000)
    throw Object.assign(Error('关联数量已达上限'), { status: 400, code: 'BAD_REQUEST' });
  return {
    ...journal,
    choices: [...choices, { link, remove, fingerprint: fingerprint(part), digest: journal.digest }],
  };
}

export function projectRequirement(journal: RequirementJournal, screens: FigScreen[]): FigRequirement {
  const { markdown, digest, choices } = journal;
  const parts = documentParts(
    markdown,
    choices.some((c) => c.link.block?.granularity === 'block'),
  );
  const nodes = targets(screens);
  const links = new Map<string, FigRequirement['links'][number]>();
  const unresolved: FigLink[] = [];
  // Explicit choices are ordered before suggestions in both directions.
  const disabled = new Set<string>();
  const partsByContent = new Map<string, SourcePart[]>();
  if (choices.length)
    for (const part of parts) {
      const id = JSON.stringify([part.section, part.block?.granularity, fingerprint(part)]);
      const group = partsByContent.get(id) ?? [];
      group.push(part);
      partsByContent.set(id, group);
    }
  for (const choice of choices) {
    const prev = choice.link;
    const matched = partsByContent.get(
      JSON.stringify([prev.section, prev.block?.granularity, choice.fingerprint]),
    );
    const resolved =
      choice.digest === digest
        ? matched?.find((item) => key(item) === key(prev))
        : matched?.length === 1
          ? matched[0]
          : undefined;
    if (!resolved || !nodes.has(targetKey(prev))) {
      if (!choice.remove) unresolved.push(prev);
      continue;
    }
    const link = { ...prev, ...(resolved.block ? { block: resolved.block } : {}) };
    const id = partKey(link);
    disabled.add(id);
    if (choice.remove) links.delete(id);
    else links.set(id, { ...link, origin: 'manual' });
  }
  for (const link of sourceLinks(parts, screens)) {
    const id = partKey(link);
    if (!disabled.has(id)) links.set(id, { ...link, origin: 'source' });
  }
  return { markdown, digest, links: [...links.values()], unresolved };
}
