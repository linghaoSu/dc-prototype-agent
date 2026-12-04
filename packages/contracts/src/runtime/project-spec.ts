/**
 * Pure requirement-spec helpers shared by the daemon (merger, outdated
 * computation) and the web (section identity, fingerprint checks). No I/O, no
 * clocks: every input that varies with time or environment is a parameter.
 */
import {
  FEATURE_OVERVIEW_SECTION_ID,
  GLOBAL_QUESTIONS_SECTION_ID,
  PROJECT_SPEC_LIMITS,
  PROJECT_SPEC_VERSION,
  ProjectSpecDraftSchema,
  ProjectSpecMetaSchema,
  ProjectSpecSchema,
  SCREEN_ID_RE,
  SCREEN_SECTION_KINDS,
  SECTION_BODY_SCHEMAS,
  type AnySection,
  type ComponentRef,
  type GeneratedBy,
  type OutdatedReason,
  type ProjectSpec,
  type ProjectSpecDraft,
  type ProjectSpecDraftSection,
  type ProjectSpecRequest,
  type ProjectSpecScreen,
  type ScreenSectionKind,
  type SectionEnvelope,
  type SectionKind,
  type SourceRef,
  type SpecFlowFacts,
  type SpecMergeIssue,
  type SpecMergeSectionResult,
  type SpecOutdatedReport,
  type SpecOutdatedSection,
  type SpecValidationIssue,
} from '../api/project-spec.js';
import { HTML_TAG_PATTERNS, findRealElementRange } from './html-injection-points.js';
import { sha256Hex } from './sha256.js';

// ------------------------------------------------------------ identity ----

/** JSON with object keys sorted at every level; `undefined` members are dropped like `JSON.stringify` does. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError('requirement spec contains a value JSON cannot carry');
  return encoded;
}

export function sectionIdFor(screenId: string, kind: ScreenSectionKind): string {
  return `${screenId}.${kind}`;
}

export function flowSectionIdFor(slug: string): string {
  return `flow.${slug}`;
}

/** `screen.<slug>` from a Flow node title; falls back to the page's base name, then `screen`. */
export function screenSlugFromTitle(title: string, taken: ReadonlySet<string>, file?: string): string {
  const slugify = (input: string) => input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  const fromFile = file ? slugify(file.split('/').pop()!.replace(/\.html?$/i, '')) : '';
  const base = slugify(title) || fromFile || 'screen';
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base}-${n}`;
  return candidate;
}

export function screenIdFromSlug(slug: string): string {
  return `screen.${slug}`;
}

export function sectionFingerprint(section: Pick<SectionEnvelope, 'id' | 'kind' | 'body' | 'sourceRefs'>): string {
  return sha256Hex(canonicalJson({ id: section.id, kind: section.kind, body: section.body, sourceRefs: section.sourceRefs }));
}

/** Every section of the document in rendering order: flow, overview, screens (each in `SCREEN_SECTION_KINDS` order), questions. */
export function allSections(spec: Pick<ProjectSpec, 'flow' | 'overview' | 'screens' | 'questions'>): Array<{ section: AnySection; screen: ProjectSpecScreen | null }> {
  const out: Array<{ section: AnySection; screen: ProjectSpecScreen | null }> = [{ section: spec.flow, screen: null }];
  if (spec.overview) out.push({ section: spec.overview, screen: null });
  for (const screen of spec.screens) {
    for (const kind of SCREEN_SECTION_KINDS) {
      const section = screen.sections[kind];
      if (section) out.push({ section, screen });
    }
  }
  if (spec.questions) out.push({ section: spec.questions, screen: null });
  return out;
}

export function findSection(spec: ProjectSpec, sectionId: string): { section: AnySection; screen: ProjectSpecScreen | null } | null {
  return allSections(spec).find((entry) => entry.section.id === sectionId) ?? null;
}

export function specFingerprint(spec: Pick<ProjectSpec, 'flow' | 'overview' | 'screens' | 'questions'>): string {
  const lines = allSections(spec)
    .map(({ section }) => `${section.id}:${section.fingerprint}`)
    .sort();
  return sha256Hex(lines.join('\n'));
}

// --------------------------------------------------------------- paths ----

/** The Flow/file-API rule: relative, no dot segments, no reserved directory, an HTML page. */
export function isSafeSpecPagePath(file: string): boolean {
  if (!file || file.startsWith('/') || /[\\%?#\x00-\x1f]/.test(file)) return false;
  const parts = file.split('/');
  if (parts.some((part) => !part || part.startsWith('.'))) return false;
  if (parts.some((part) => RESERVED_DIRS.has(part.toLowerCase()))) return false;
  return /\.html?$/i.test(file);
}
const RESERVED_DIRS = new Set(['od-flow', 'od-spec', 'od-snapshots', 'node_modules', '.git']);

// ---------------------------------------------------------- validation ----

export interface SpecValidationContext {
  flow: SpecFlowFacts;
  /** `data-od-id` values per page; a page absent from the map does not exist. */
  elementIdsByFile: ReadonlyMap<string, ReadonlySet<string>>;
}

function flowIndex(flow: SpecFlowFacts) {
  const nodes = new Map(flow.nodes.map((node) => [node.id, node]));
  const edges = new Set(flow.edges.map((edge) => edge.id));
  return { nodes, edges };
}

function elementRefsOf(section: AnySection): string[] {
  const body = section.body as Record<string, unknown>;
  const out: string[] = [];
  const push = (ids: unknown) => { if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') out.push(id); };
  switch (section.kind) {
    case 'annotations':
      for (const item of (body.items as Array<{ elementId: string }>)) out.push(item.elementId);
      break;
    case 'fields':
      for (const field of (body.fields as Array<{ elementId?: string }>)) if (field.elementId) out.push(field.elementId);
      break;
    case 'rules':
      for (const rule of (body.rules as Array<{ elementIds?: string[] }>)) push(rule.elementIds);
      break;
    case 'stateMachine':
      for (const transition of (body.transitions as Array<{ elementIds?: string[] }>)) push(transition.elementIds);
      break;
    case 'acceptance':
      for (const scenario of (body.scenarios as Array<{ elementIds?: string[] }>)) push(scenario.elementIds);
      break;
    case 'questions':
      for (const item of (body.items as Array<{ elementIds?: string[] }>)) push(item.elementIds);
      break;
    default:
      break;
  }
  return out;
}

/** All `data-od-id` references a section makes, through its items and its sourceRefs. */
export function sectionElementIds(section: AnySection): string[] {
  const ids = new Set(elementRefsOf(section));
  for (const ref of section.sourceRefs) for (const id of ref.elementIds ?? []) ids.add(id);
  return [...ids];
}

function expectedSectionId(section: AnySection, screen: ProjectSpecScreen | null): string | null {
  if (screen) return sectionIdFor(screen.id, section.kind as ScreenSectionKind);
  if (section.kind === 'overview') return FEATURE_OVERVIEW_SECTION_ID;
  if (section.kind === 'questions') return GLOBAL_QUESTIONS_SECTION_ID;
  if (section.kind === 'flow') return /^flow\.[a-z0-9][a-z0-9-]{0,80}$/.test(section.id) ? section.id : null;
  return null;
}

/**
 * Rules §2.8 for one section. `screen` is the screen the section sits in (null
 * for flow/overview/global questions). The schema has already accepted the
 * section when this runs; it checks identity, references and limits.
 */
export function validateSection(
  section: AnySection,
  screen: ProjectSpecScreen | null,
  spec: Pick<ProjectSpec, 'screens'>,
  ctx: SpecValidationContext,
): SpecValidationIssue[] {
  const issues: SpecValidationIssue[] = [];
  const issue = (code: SpecValidationIssue['code'], message: string, path?: string) =>
    issues.push({ code, sectionId: section.id, message, ...(path ? { path } : {}) });
  const expected = expectedSectionId(section, screen);
  if (expected === null || expected !== section.id) issue('id_mismatch', `section id must be ${expected ?? 'derived from its position'}`);

  const { nodes, edges } = flowIndex(ctx.flow);
  const screenIds = new Set(spec.screens.map((s) => s.id));
  const checkNode = (id: string | undefined, path: string) => { if (id && !nodes.has(id)) issue('unknown_flow_ref', `unknown Flow node ${id}`, path); };
  const checkEdges = (ids: readonly string[] | undefined, path: string) => { for (const id of ids ?? []) if (!edges.has(id)) issue('unknown_flow_ref', `unknown Flow relation ${id}`, path); };

  for (const ref of section.sourceRefs) {
    if (!isSafeSpecPagePath(ref.file)) { issue('unsafe_path', `sourceRefs.file ${ref.file} is not a safe page path`, ref.file); continue; }
    // A section generated from a page that does not exist cannot be re-measured later (and its
    // fingerprint would be empty, which the schema refuses): the page must exist now.
    if (!ctx.elementIdsByFile.has(ref.file)) issue('page_missing', `page ${ref.file} does not exist`, ref.file);
  }

  const body = section.body as Record<string, unknown>;
  if (section.kind === 'flow') {
    const flowBody = section.body as SectionEnvelope<'flow'>['body'];
    flowBody.steps.forEach((step, index) => {
      checkNode(step.nodeId, `steps[${index}].nodeId`);
      checkEdges(step.via, `steps[${index}].via`);
      if (!screenIds.has(step.screenId)) issue('unknown_screen', `step ${step.n} names unknown screen ${step.screenId}`, `steps[${index}].screenId`);
    });
    flowBody.branches?.forEach((branch, index) => checkEdges(branch.edgeIds, `branches[${index}].edgeIds`));
  }
  if (section.kind === 'entryExit') {
    const entryExit = section.body as SectionEnvelope<'entryExit'>['body'];
    entryExit.entry.forEach((row, index) => { checkNode(row.fromNodeId, `entry[${index}].fromNodeId`); checkEdges(row.edgeIds, `entry[${index}].edgeIds`); });
    entryExit.exit.forEach((row, index) => { checkNode(row.toNodeId, `exit[${index}].toNodeId`); checkEdges(row.edgeIds, `exit[${index}].edgeIds`); });
  }

  // Element references resolve on the section's own source pages (or, with no
  // page listed, on the screen's page).
  const pages = section.sourceRefs.length > 0 ? section.sourceRefs.map((ref) => ref.file) : screen ? [screen.file] : [];
  const refs = elementRefsOf(section);
  if (refs.length > 0) {
    const known = new Set<string>();
    let anyPage = false;
    for (const page of pages) {
      const ids = ctx.elementIdsByFile.get(page);
      if (!ids) { if (section.sourceRefs.length === 0) issue('page_missing', `page ${page} does not exist`, page); continue; }
      anyPage = true;
      for (const id of ids) known.add(id);
    }
    if (anyPage || pages.length === 0) {
      for (const id of new Set(refs)) if (!known.has(id)) issue('dangling_element_ref', `no element with data-od-id="${id}" on ${pages.join(', ') || 'the screen'}`, id);
    }
  }

  // Intra-screen references.
  if (screen) {
    const fieldIds = new Set((screen.sections.fields?.body.fields ?? []).map((f) => f.id));
    const ruleIds = new Set((screen.sections.rules?.body.rules ?? []).map((r) => r.id));
    const stateIds = new Set((screen.sections.stateMachine?.body.states ?? []).map((s) => s.id));
    const eventIds = new Set((screen.sections.stateMachine?.body.events ?? []).map((e) => e.id));
    const check = (ids: readonly string[] | undefined, pool: Set<string>, what: string, path: string) => {
      for (const id of ids ?? []) if (!pool.has(id)) issue('dangling_internal_ref', `${what} ${id} is not defined on this screen`, path);
    };
    if (section.kind === 'rules') (body.rules as Array<{ fieldIds?: string[] }>).forEach((r, i) => check(r.fieldIds, fieldIds, 'field', `rules[${i}].fieldIds`));
    if (section.kind === 'acceptance') (body.scenarios as Array<{ ruleIds?: string[]; stateIds?: string[] }>).forEach((s, i) => {
      check(s.ruleIds, ruleIds, 'rule', `scenarios[${i}].ruleIds`);
      check(s.stateIds, stateIds, 'state', `scenarios[${i}].stateIds`);
    });
    if (section.kind === 'annotations') (body.items as Array<{ ruleIds?: string[]; fieldIds?: string[]; eventIds?: string[] }>).forEach((a, i) => {
      check(a.ruleIds, ruleIds, 'rule', `items[${i}].ruleIds`);
      check(a.fieldIds, fieldIds, 'field', `items[${i}].fieldIds`);
      check(a.eventIds, eventIds, 'event', `items[${i}].eventIds`);
    });
    if (section.kind === 'stateMachine') {
      const sm = section.body as SectionEnvelope<'stateMachine'>['body'];
      const own = new Set(sm.states.map((s) => s.id)), ownEvents = new Set(sm.events.map((e) => e.id));
      sm.transitions.forEach((t, i) => {
        if (!own.has(t.from)) issue('dangling_internal_ref', `state ${t.from} is not defined`, `transitions[${i}].from`);
        if (!own.has(t.to)) issue('dangling_internal_ref', `state ${t.to} is not defined`, `transitions[${i}].to`);
        if (!ownEvents.has(t.event)) issue('dangling_internal_ref', `event ${t.event} is not defined`, `transitions[${i}].event`);
      });
    }
  }
  return issues;
}

export type ValidateProjectSpecResult =
  | { ok: true; spec: ProjectSpec }
  | { ok: false; issues: SpecValidationIssue[] };

/** Structure (zod) + §2.8 rules for a whole document. */
export function validateProjectSpec(value: unknown, ctx: SpecValidationContext): ValidateProjectSpecResult {
  const parsed = ProjectSpecSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.slice(0, 50).map((issue) => ({ code: 'invalid_schema', path: issue.path.join('.'), message: issue.message })) };
  }
  const spec = parsed.data;
  const issues: SpecValidationIssue[] = [];
  const size = JSON.stringify(spec).length;
  if (size > PROJECT_SPEC_LIMITS.maxBytes) issues.push({ code: 'spec_too_large', message: `spec is ${size} bytes; the limit is ${PROJECT_SPEC_LIMITS.maxBytes}` });
  const seen = new Set<string>();
  for (const screen of spec.screens) {
    if (seen.has(screen.id)) issues.push({ code: 'id_mismatch', message: `duplicate screen id ${screen.id}`, path: screen.id });
    seen.add(screen.id);
    if (!isSafeSpecPagePath(screen.file)) issues.push({ code: 'unsafe_path', message: `screen file ${screen.file} is not a safe page path`, path: screen.id });
  }
  for (const { section, screen } of allSections(spec)) {
    if (sectionFingerprint(section) !== section.fingerprint) issues.push({ code: 'id_mismatch', sectionId: section.id, message: 'section fingerprint does not match its content' });
    issues.push(...validateSection(section, screen, spec, ctx));
  }
  if (specFingerprint(spec) !== spec.fingerprint) issues.push({ code: 'id_mismatch', message: 'document fingerprint does not match its sections' });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, spec };
}

// ---------------------------------------------------------------- merge ----

export interface MergeContext extends SpecValidationContext {
  projectId: string;
  request: ProjectSpecRequest;
  /** ISO time stamped on every section this merge (re)generates and on the document. */
  now: string;
  generatedBy: GeneratedBy;
  /** F13e version the generation run started from; null when history is off. */
  versionId: string | null;
  /** `fingerprintPrototype(file).digest` for every page the draft names. */
  pageFingerprints: ReadonlyMap<string, string>;
  /** H2: the component an element (or its nearest ancestor) is marked with. */
  componentFor?: (file: string, elementId: string) => ComponentRef | null;
}

export interface MergeProjectSpecDraftResult {
  /** The spec to write, or null when nothing may be written (conflict / all rejected with no base). */
  spec: ProjectSpec | null;
  status: 'delivered' | 'partial' | 'incomplete';
  issues: SpecMergeIssue[];
  sections: SpecMergeSectionResult[];
  /** Section ids whose object changed (replaced or added); the HTML of every other section is byte-identical. */
  changed: string[];
}

function pushUnique<T>(list: T[], value: T) { if (!list.includes(value)) list.push(value); }

const MERGE_KIND_ORDER: readonly SectionKind[] = ['flow', 'overview', 'purpose', 'entryExit', 'stateMachine', 'fields', 'rules', 'annotations', 'acceptance', 'questions'];

/**
 * §3.5 steps 2–6 as a pure function. Requested sections that validate replace
 * (or add) their slot; a section that fails keeps the previous object and is
 * reported `rejected`; every section the request did not name is carried over
 * by reference, so `JSON.stringify` emits its bytes unchanged.
 */
export function mergeProjectSpecDraft(current: ProjectSpec | null, draftValue: unknown, ctx: MergeContext): MergeProjectSpecDraftResult {
  const issues: SpecMergeIssue[] = [];
  const results: SpecMergeSectionResult[] = [];
  const parsedDraft = ProjectSpecDraftSchema.safeParse(draftValue);
  if (!parsedDraft.success) return { spec: null, status: 'incomplete', issues: ['invalid_draft'], sections: [], changed: [] };
  const draft: ProjectSpecDraft = parsedDraft.data;

  // The request decides the mode; a draft that claims another one (a full draft
  // for a sections request would replace the whole document) is invalid.
  if (draft.mode !== ctx.request.mode) {
    return { spec: null, status: 'incomplete', issues: ['invalid_draft'], changed: [], sections: draft.sections.map((section) => ({ id: section.id, outcome: 'rejected', issue: 'mode_mismatch' })) };
  }
  const baseFingerprint = current?.fingerprint ?? null;
  if (draft.baseFingerprint !== baseFingerprint || ctx.request.baseFingerprint !== baseFingerprint) {
    return {
      spec: null, status: 'incomplete', issues: ['spec_conflict'], changed: [],
      sections: draft.sections.map((section) => ({ id: section.id, outcome: 'rejected', issue: 'spec_conflict' })),
    };
  }
  if (!current && ctx.request.mode === 'sections') {
    return { spec: null, status: 'incomplete', issues: ['invalid_draft'], changed: [], sections: draft.sections.map((s) => ({ id: s.id, outcome: 'rejected', issue: 'no_base_spec' })) };
  }
  const meta = draft.meta ?? current?.meta ?? null;
  if (!meta) return { spec: null, status: 'incomplete', issues: ['missing_meta'], changed: [], sections: [] };
  if (draft.meta && !ProjectSpecMetaSchema.safeParse(draft.meta).success) return { spec: null, status: 'incomplete', issues: ['invalid_draft'], changed: [], sections: [] };

  const requested = ctx.request.mode === 'sections' ? new Set(ctx.request.sectionIds ?? []) : null;
  const flowNodes = new Map(ctx.flow.nodes.map((node) => [node.id, node]));

  // Screens: existing ones keep their id, title and sections; new ones are
  // defined by the draft (`id` for an existing screen, `proposedSlug` for a new one).
  const screens: ProjectSpecScreen[] = current ? current.screens.map((screen) => ({ ...screen, sections: { ...screen.sections } })) : [];
  const taken = new Set(screens.map((screen) => screen.id.slice('screen.'.length)));
  // A sections-mode run may only add the screens the request asked for; an
  // existing screen's title/file/nodeIds change only in a full generation, so
  // the flow and annotation sections that cite screen titles keep their bytes.
  const allowedNewFiles = ctx.request.mode === 'sections' ? new Set((ctx.request.newScreens ?? []).map((screen) => screen.file)) : null;
  for (const draftScreen of draft.screens ?? []) {
    if (!isSafeSpecPagePath(draftScreen.file)) continue;
    const existing = draftScreen.id ? screens.find((screen) => screen.id === draftScreen.id) : null;
    if (existing) {
      if (ctx.request.mode === 'sections') continue;
      existing.title = draftScreen.title;
      existing.nodeIds = draftScreen.nodeIds.filter((id) => flowNodes.has(id));
      if (existing.nodeIds.length === 0) existing.nodeIds = draftScreen.nodeIds;
      existing.file = draftScreen.file;
      continue;
    }
    if (allowedNewFiles && !allowedNewFiles.has(draftScreen.file)) continue;
    if (screens.some((screen) => screen.file === draftScreen.file)) continue;
    const slugSource = draftScreen.proposedSlug ?? draftScreen.title;
    const slug = screenSlugFromTitle(slugSource, taken, draftScreen.file);
    taken.add(slug);
    screens.push({ id: screenIdFromSlug(slug), title: draftScreen.title, nodeIds: draftScreen.nodeIds, file: draftScreen.file, sections: {} });
  }
  if (screens.length > PROJECT_SPEC_LIMITS.maxScreens) return { spec: null, status: 'incomplete', issues: ['spec_too_large'], changed: [], sections: [] };

  const next: ProjectSpec = {
    version: PROJECT_SPEC_VERSION,
    projectId: ctx.projectId,
    fingerprint: '',
    updatedAt: ctx.now,
    meta,
    flow: current?.flow ?? (null as unknown as ProjectSpec['flow']),
    ...(current?.overview ? { overview: current.overview } : {}),
    screens,
    ...(current?.questions ? { questions: current.questions } : {}),
  };

  const changed: string[] = [];
  const envelopeFor = (draftSection: ProjectSpecDraftSection): AnySection | null => {
    const bodySchema = SECTION_BODY_SCHEMAS[draftSection.kind];
    const parsed = bodySchema.safeParse(draftSection.body);
    if (!parsed.success) return null;
    const sourceRefs: SourceRef[] = draftSection.sourceRefs.map((ref) => ({
      file: ref.file,
      ...(ref.state ? { state: ref.state } : {}),
      versionId: ctx.versionId,
      fingerprint: ctx.pageFingerprints.get(ref.file) ?? '',
      ...(ref.elementIds ? { elementIds: [...ref.elementIds] } : {}),
    }));
    const body = fillDaemonFields(draftSection.kind, parsed.data, sourceRefs, ctx);
    const base = { id: draftSection.id, kind: draftSection.kind, body, sourceRefs } as Pick<AnySection, 'id' | 'kind' | 'body' | 'sourceRefs'>;
    return { ...base, generatedAt: ctx.now, generatedBy: ctx.generatedBy, fingerprint: sectionFingerprint(base) } as AnySection;
  };

  const place = (section: AnySection): { screen: ProjectSpecScreen | null; slot: () => void } | null => {
    if (section.kind === 'flow') return { screen: null, slot: () => { next.flow = section as ProjectSpec['flow']; } };
    if (section.kind === 'overview') return { screen: null, slot: () => { next.overview = section as ProjectSpec['overview']; } };
    const dot = section.id.lastIndexOf('.');
    const screenId = section.id.slice(0, dot), kind = section.id.slice(dot + 1);
    if (section.kind === 'questions' && section.id === GLOBAL_QUESTIONS_SECTION_ID) return { screen: null, slot: () => { next.questions = section as ProjectSpec['questions']; } };
    const screen = screens.find((s) => s.id === screenId);
    if (!screen || kind !== section.kind || !SCREEN_ID_RE.test(screenId)) return null;
    return { screen, slot: () => { (screen.sections as Record<string, AnySection>)[kind] = section; } };
  };

  const seenIds = new Set<string>();
  // Definitions before their readers: a rules section may cite a field the
  // same draft introduces, whatever order the model emitted them in.
  const ordered = draft.sections.map((section, index) => ({ section, index }))
    .sort((a, b) => (MERGE_KIND_ORDER.indexOf(a.section.kind) - MERGE_KIND_ORDER.indexOf(b.section.kind)) || (a.index - b.index))
    .map((entry) => entry.section);
  for (const draftSection of ordered) {
    const id = draftSection.id;
    if (seenIds.has(id)) { results.push({ id, outcome: 'rejected', issue: 'duplicate' }); continue; }
    seenIds.add(id);
    if (requested && !requested.has(id)) { results.push({ id, outcome: 'rejected', issue: 'unrequested' }); continue; }
    const section = envelopeFor(draftSection);
    if (!section) { results.push({ id, outcome: 'rejected', issue: 'invalid_schema' }); pushUnique(issues, 'section_rejected'); continue; }
    const target = place(section);
    if (!target) { results.push({ id, outcome: 'rejected', issue: 'unknown_screen' }); pushUnique(issues, 'section_rejected'); continue; }
    const previous = findSection(nextWithFlowGuard(next, current), id);
    const validation = validateSection(section, target.screen, next, ctx);
    if (validation.length > 0) {
      results.push({ id, outcome: 'rejected', issue: validation[0]!.code, issues: validation });
      pushUnique(issues, 'section_rejected');
      for (const v of validation) {
        if (v.code === 'dangling_element_ref') pushUnique(issues, 'dangling_element_ref');
        if (v.code === 'unknown_flow_ref') pushUnique(issues, 'unknown_flow_ref');
      }
      continue;
    }
    target.slot();
    changed.push(id);
    results.push({ id, outcome: previous ? 'replaced' : 'added' });
  }
  for (const id of requested ?? []) if (!seenIds.has(id)) results.push({ id, outcome: 'kept', issue: 'missing_in_draft' });
  // Reported in the draft's own order, whatever order they were applied in.
  const draftIndex = new Map(draft.sections.map((section, index) => [section.id, index]));
  results.sort((a, b) => (draftIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (draftIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER));

  if (!next.flow) {
    // A first full generation must deliver the flow section.
    return { spec: null, status: 'incomplete', issues: [...issues, 'section_rejected'], changed: [], sections: results };
  }
  next.fingerprint = specFingerprint(next);
  const accepted = results.filter((r) => r.outcome === 'replaced' || r.outcome === 'added').length;
  const rejected = results.filter((r) => r.outcome === 'rejected').length;
  if (accepted === 0 && rejected > 0) return { spec: null, status: 'incomplete', issues, changed: [], sections: results };
  const serialized = JSON.stringify(next).length;
  if (serialized > PROJECT_SPEC_LIMITS.maxBytes) return { spec: null, status: 'incomplete', issues: [...issues, 'spec_too_large'], changed: [], sections: results };
  // What the merger writes must be what `readSpec` accepts back; otherwise every
  // route would answer SPEC_INVALID until a full regeneration.
  if (!ProjectSpecSchema.safeParse(next).success) return { spec: null, status: 'incomplete', issues: [...issues, 'invalid_draft'], changed: [], sections: results };
  return { spec: next, status: rejected > 0 ? 'partial' : 'delivered', issues, sections: results, changed };
}

/** `findSection` needs a flow section; before the first merge there is none. */
function nextWithFlowGuard(next: ProjectSpec, current: ProjectSpec | null): ProjectSpec {
  if (next.flow) return next;
  return { ...next, flow: current?.flow ?? ({ id: 'flow.none', kind: 'flow', body: { flowSourceDigest: '', steps: [] }, sourceRefs: [], generatedAt: next.updatedAt, generatedBy: { manual: true }, fingerprint: '0'.repeat(64) } as ProjectSpec['flow']) };
}

/** Daemon-owned fields the model never writes: `component` (H2) and `anchor`. */
function fillDaemonFields(kind: SectionKind, body: unknown, sourceRefs: SourceRef[], ctx: MergeContext): unknown {
  const page = sourceRefs[0]?.file ?? null;
  const component = (elementId: string): ComponentRef | undefined => {
    if (!page || !ctx.componentFor) return undefined;
    return ctx.componentFor(page, elementId) ?? undefined;
  };
  const present = (elementId: string): 'present' | 'lost' => {
    for (const ref of sourceRefs) if (ctx.elementIdsByFile.get(ref.file)?.has(elementId)) return 'present';
    return 'lost';
  };
  if (kind === 'annotations') {
    const annotations = body as SectionEnvelope<'annotations'>['body'];
    return {
      ...annotations,
      items: annotations.items.map((item) => {
        const { component: _ignored, anchor: _anchor, ...rest } = item;
        const found = component(item.elementId);
        return { ...rest, ...(found ? { component: found } : {}), anchor: present(item.elementId) };
      }),
    };
  }
  if (kind === 'fields') {
    const fields = body as SectionEnvelope<'fields'>['body'];
    return {
      ...fields,
      fields: fields.fields.map((field) => {
        const { component: _ignored, ...rest } = field;
        const found = field.elementId ? component(field.elementId) : undefined;
        return { ...rest, ...(found ? { component: found } : {}) };
      }),
    };
  }
  return body;
}

// ------------------------------------------------------------- outdated ----

export interface OutdatedFacts {
  /** Per source-ref version id: the files `compare(versionId, 'working')` reported, with their change status. */
  changesByVersion: ReadonlyMap<string, ReadonlyMap<string, 'modified' | 'deleted' | 'renamed' | 'added'>>;
  /** Pages whose ref carried no version (or whose version could not be compared): current fingerprint, null = page gone. */
  currentFingerprints: ReadonlyMap<string, string | null>;
  /** Current `data-od-id` sets of the pages that changed; null = page gone. */
  elementIdsByFile: ReadonlyMap<string, ReadonlySet<string> | null>;
  flow: SpecFlowFacts;
  workingVersionId: string | null;
  computedAt: string;
  /** Sections the last merge rejected (`od-spec` keeps no memory of this in slice A; pass what the caller knows). */
  rejected?: ReadonlyMap<string, string>;
  /** Question ids answered in the conversation since the questions section was generated (§7.4). */
  answeredQuestionIds?: readonly string[];
  degraded?: SpecOutdatedReport['degraded'];
}

const SUGGESTIONS: Partial<Record<SectionKind, ScreenSectionKind[]>> = {
  fields: ['rules', 'acceptance', 'annotations'],
  stateMachine: ['acceptance', 'entryExit'],
  rules: ['acceptance'],
  annotations: ['fields'],
};

export function computeSpecOutdated(spec: ProjectSpec, facts: OutdatedFacts): SpecOutdatedReport {
  const sections: SpecOutdatedSection[] = [];
  const nodes = new Map(facts.flow.nodes.map((node) => [node.id, node]));
  // The Flow digest covers page bytes, so it moves on every edit; the flow
  // section is stale only when the journey's STRUCTURE moved: a cited node or
  // relation is gone, or the Flow has a page no screen covers.
  const flowChanged = facts.flow.sourceDigest !== spec.flow.body.flowSourceDigest && flowStructureChanged(spec, facts.flow);

  for (const { section, screen } of allSections(spec)) {
    const reasons: OutdatedReason[] = [];
    const changedFiles = new Set<string>();
    for (const ref of section.sourceRefs) {
      const status = ref.versionId !== null ? facts.changesByVersion.get(ref.versionId)?.get(ref.file) ?? null : null;
      const compared = ref.versionId !== null && facts.changesByVersion.has(ref.versionId);
      if (compared) {
        if (status === 'deleted') { reasons.push({ kind: 'page-missing', file: ref.file }); continue; }
        if (status === 'modified' || status === 'renamed' || status === 'added') {
          reasons.push({ kind: 'page-changed', file: ref.file, fromVersion: ref.versionId, toVersion: facts.workingVersionId });
          changedFiles.add(ref.file);
        }
        continue;
      }
      // No version to compare against: the recorded fingerprint is the baseline.
      const current = facts.currentFingerprints.get(ref.file);
      if (current === null) { reasons.push({ kind: 'page-missing', file: ref.file }); continue; }
      if (current !== undefined && current !== ref.fingerprint) {
        reasons.push({ kind: 'page-changed', file: ref.file, fromVersion: ref.versionId, toVersion: facts.workingVersionId });
        changedFiles.add(ref.file);
      }
    }
    // Element references on a changed page.
    const wanted = sectionElementIds(section);
    if (wanted.length > 0) {
      const pages = section.sourceRefs.length > 0 ? section.sourceRefs.map((ref) => ref.file) : screen ? [screen.file] : [];
      for (const page of pages) {
        if (!changedFiles.has(page) && !facts.elementIdsByFile.has(page)) continue;
        const ids = facts.elementIdsByFile.get(page);
        if (ids === undefined || ids === null) continue;
        const refsOnPage = section.sourceRefs.length > 0
          ? [...new Set([...(section.sourceRefs.find((r) => r.file === page)?.elementIds ?? []), ...elementRefsOf(section)])]
          : wanted;
        const missing = refsOnPage.filter((id) => !ids.has(id));
        if (missing.length > 0) reasons.push({ kind: 'element-missing', file: page, elementIds: missing.sort() });
      }
    }
    if (section.kind === 'flow' && flowChanged) {
      reasons.push({ kind: 'flow-changed', fromDigest: spec.flow.body.flowSourceDigest, toDigest: facts.flow.sourceDigest });
    }
    // §5.1 step 4: a retired Flow node stales the screen's entry/exit section and the flow section.
    const retiredNodes = (ids: readonly string[]) => ids.map((id) => nodes.get(id)).filter((node) => node?.retired);
    if (screen && section.kind === 'entryExit') {
      for (const node of retiredNodes(screen.nodeIds)) reasons.push({ kind: 'state-missing', file: node!.file, state: node!.state ?? '' });
    }
    if (section.kind === 'flow') {
      const seenNodes = new Set<string>();
      for (const node of retiredNodes(section.body.steps.map((step) => step.nodeId))) {
        if (seenNodes.has(node!.id)) continue;
        seenNodes.add(node!.id);
        reasons.push({ kind: 'state-missing', file: node!.file, state: node!.state ?? '' });
      }
    }
    if (section.kind === 'questions' && facts.answeredQuestionIds && facts.answeredQuestionIds.length > 0) {
      const open = new Set(section.body.items.filter((item) => item.status === 'open').map((item) => item.id));
      const answered = facts.answeredQuestionIds.filter((id) => open.has(id));
      if (answered.length > 0) reasons.push({ kind: 'question-answered', questionIds: [...answered].sort() });
    }
    const rejected = facts.rejected?.get(section.id);
    if (rejected) reasons.push({ kind: 'section-rejected', issue: rejected });
    if (reasons.length > 0) {
      sections.push({ id: section.id, ...(screen ? { screenId: screen.id } : {}), kind: section.kind, reasons });
    }
  }

  // Suggestions: a stale fields section suggests the sections that read it.
  const byId = new Map(sections.map((row) => [row.id, row]));
  for (const row of sections) {
    if (!row.screenId) continue;
    const screen = spec.screens.find((s) => s.id === row.screenId);
    const suggested = (SUGGESTIONS[row.kind] ?? [])
      .filter((kind) => screen?.sections[kind])
      .map((kind) => sectionIdFor(row.screenId!, kind))
      .filter((id) => !byId.has(id));
    if (suggested.length > 0) row.suggestedWith = suggested;
  }

  const known = new Set(spec.screens.flatMap((screen) => screen.nodeIds));
  const knownFiles = new Set(spec.screens.map((screen) => screen.file));
  const newScreens = new Map<string, { nodeIds: string[]; file: string; title: string }>();
  for (const node of facts.flow.nodes) {
    if (node.retired || known.has(node.id) || knownFiles.has(node.file)) continue;
    const entry = newScreens.get(node.file) ?? { nodeIds: [], file: node.file, title: node.title };
    entry.nodeIds.push(node.id);
    newScreens.set(node.file, entry);
  }

  return {
    specFingerprint: spec.fingerprint,
    workingVersionId: facts.workingVersionId,
    flowSourceDigest: facts.flow.sourceDigest,
    sections,
    newScreens: [...newScreens.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)),
    computedAt: facts.computedAt,
    ...(facts.degraded ? { degraded: facts.degraded } : {}),
  };
}

function flowStructureChanged(spec: ProjectSpec, flow: SpecFlowFacts): boolean {
  const nodes = new Map(flow.nodes.map((node) => [node.id, node]));
  const edges = new Set(flow.edges.filter((edge) => !edge.hidden).map((edge) => edge.id));
  const body = spec.flow.body;
  for (const step of body.steps) {
    const node = nodes.get(step.nodeId);
    if (!node || node.retired) return true;
    for (const id of step.via ?? []) if (!edges.has(id)) return true;
  }
  for (const branch of body.branches ?? []) for (const id of branch.edgeIds) if (!edges.has(id)) return true;
  const coveredFiles = new Set(spec.screens.map((screen) => screen.file));
  const citedNodes = new Set(body.steps.map((step) => step.nodeId));
  for (const node of flow.nodes) {
    if (node.retired || node.sourceDigest === null) continue;
    if (!coveredFiles.has(node.file) && !citedNodes.has(node.id)) return true;
  }
  return false;
}

/** The default tick set: every section with reasons, in document order. */
export function suggestedSectionIds(report: SpecOutdatedReport): string[] {
  return report.sections.filter((row) => row.reasons.length > 0).map((row) => row.id);
}

/** Distinct source-ref version ids, in first-seen order (the compare budget is per id). */
export function sourceVersionIds(spec: ProjectSpec): string[] {
  const out: string[] = [];
  for (const { section } of allSections(spec)) for (const ref of section.sourceRefs) if (ref.versionId && !out.includes(ref.versionId)) out.push(ref.versionId);
  return out;
}

export function sourceFiles(spec: ProjectSpec): string[] {
  const out = new Set<string>();
  for (const { section } of allSections(spec)) for (const ref of section.sourceRefs) out.add(ref.file);
  for (const screen of spec.screens) out.add(screen.file);
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ------------------------------------------------------------- skeleton ----

const SKELETON_KEEP_TAGS = new Set(['input', 'select', 'option', 'textarea', 'button', 'label', 'form', 'h1', 'h2', 'h3', 'h4', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'ul', 'ol', 'li', 'a', 'nav', 'main', 'section', 'header', 'footer', 'dialog', 'fieldset', 'legend']);
const SKELETON_KEEP_ATTRS = ['data-od-id', 'data-od-component', 'data-od-nav', 'type', 'name', 'placeholder', 'aria-label', 'title', 'alt', 'value', 'for', 'href', 'disabled', 'required', 'checked', 'selected', 'role'];

/**
 * §9.8 — the page as the model sees it for a section-level regeneration:
 * no `<style>`/`<script>`/comments/`<svg>` bodies, only elements that carry a
 * `data-od-id`, form controls and their labels, structural/text tags, and
 * visible text; capped at `limitBytes` on a tag boundary.
 */
export function pageSkeletonForPrompt(html: string, limitBytes = 60 * 1024): string {
  // The head is located structurally (a `<head>` written into a script string
  // or attribute must not cut the document); scripts/styles are removed after
  // comments so a commented-out tag cannot unbalance the scan.
  let src = html;
  const head = findRealElementRange(src, HTML_TAG_PATTERNS.headOpen, 'head');
  if (head) src = src.slice(0, head.start) + src.slice(head.end);
  src = src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const out: string[] = [];
  const tokenRe = /<\/?([A-Za-z][\w-]*)\b([^>]*)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  let length = 0;
  const push = (chunk: string) => {
    const bytes = chunk.length;
    if (length + bytes > limitBytes) return false;
    out.push(chunk);
    length += bytes;
    return true;
  };
  while ((m = tokenRe.exec(src))) {
    if (m[3] !== undefined) {
      const text = m[3].replace(/\s+/g, ' ');
      if (text.trim()) { if (!push(text.trim() + ' ')) break; }
      continue;
    }
    const tag = m[1]!.toLowerCase();
    const closing = m[0].startsWith('</');
    const attrs = m[2] ?? '';
    const kept = SKELETON_KEEP_TAGS.has(tag) || /\bdata-od-id\s*=/.test(attrs);
    if (!kept) continue;
    if (closing) { if (!push(`</${tag}>`)) break; continue; }
    const attrRe = /([^\s=<>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    const keep: string[] = [];
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(attrs))) {
      const name = a[1]!.toLowerCase();
      if (!SKELETON_KEEP_ATTRS.includes(name)) continue;
      const value = a[2] ?? a[3] ?? a[4];
      keep.push(value === undefined ? name : `${name}="${value.replace(/"/g, '&quot;').slice(0, 200)}"`);
    }
    const open = `<${tag}${keep.length ? ' ' + keep.join(' ') : ''}>`;
    if (!push(open)) break;
  }
  const truncated = m !== null;
  src = '';
  return out.join('').replace(/\s+</g, '<').replace(/>\s+/g, '>') + (truncated ? '<!-- truncated -->' : '');
}
