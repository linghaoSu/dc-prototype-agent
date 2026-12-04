/**
 * Requirement spec 2.0 (H4): `docs/project.spec.json` is the single source of
 * truth of a project's requirement document; `docs/project.spec.html` is the
 * daemon's deterministic rendering of it. The model only ever writes the draft
 * (`od-spec/draft.json`); the daemon's merger is the sole writer of the spec.
 *
 * A *section* is the unit of propagation: every screen carries at most one
 * section of each kind, section ids are derived from their position (never
 * named by the model), and each section carries the pages/versions it was
 * generated from so the daemon can tell which sections a later page change
 * made stale. Design: `specs/current/requirement-spec-v2.md`.
 */
import { z } from 'zod';
import type { ProjectFlowResponse } from './project-flow.js';

export const PROJECT_SPEC_VERSION = 2 as const;
export const PROJECT_SPEC_PATH = 'docs/project.spec.json';
/** Reserved daemon directory (same treatment as `od-flow/`). */
export const PROJECT_SPEC_RESERVED_DIR = 'od-spec';
export const PROJECT_SPEC_DRAFT_PATH = 'od-spec/draft.json';
export const PROJECT_SPEC_OUTDATED_CACHE_PATH = 'od-spec/outdated.json';
/** `{ runId, at }` while a generation run is in flight (slice B); a second `POST /spec/update` is 409 `SPEC_UPDATE_BUSY`. */
export const PROJECT_SPEC_LOCK_PATH = 'od-spec/draft.lock';
/** What the last merge rejected and which assistant message it stamped, so `outdated` can report `section-rejected` and §7.4 can scan newer messages. */
export const PROJECT_SPEC_LAST_MERGE_PATH = 'od-spec/last-merge.json';
/** The legacy HTML document is renamed here after a successful migration run (§7.1). */
export const PROJECT_SPEC_LEGACY_DOCUMENT_PATH = 'docs/project.spec.v1.html';
export const PROJECT_SPEC_DIAGRAM_DIR = 'docs/diagrams';
export const PROJECT_SPEC_DIAGRAM_PREFIX = 'spec-';

export const PROJECT_SPEC_LIMITS = {
  maxBytes: 1024 * 1024,
  maxScreens: 64,
  maxItemsPerSection: 200,
} as const;

export const SECTION_KINDS = [
  'overview', 'flow', 'purpose', 'entryExit', 'stateMachine',
  'rules', 'fields', 'acceptance', 'annotations', 'questions',
] as const;
export type SectionKind = typeof SECTION_KINDS[number];
/** The eight per-screen kinds, in document order. */
export const SCREEN_SECTION_KINDS = [
  'purpose', 'entryExit', 'annotations', 'stateMachine', 'fields', 'rules', 'acceptance', 'questions',
] as const;
export type ScreenSectionKind = typeof SCREEN_SECTION_KINDS[number];
export const FEATURE_OVERVIEW_SECTION_ID = 'feature.overview';
export const GLOBAL_QUESTIONS_SECTION_ID = 'questions';

// Section kinds are camelCase (`entryExit`, `stateMachine`), so the id grammar admits capitals after the first character.
export const SECTION_ID_RE = /^[a-z][A-Za-z0-9.-]{1,120}$/;
export const SCREEN_ID_RE = /^screen\.[a-z0-9][a-z0-9-]{0,80}$/;
const VERSION_ID_RE = /^[0-9a-f]{40}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
/** `data-od-id` values and intra-section ids: short, no whitespace or quotes. */
const ELEMENT_ID_RE = /^[^\s"'<>&]{1,128}$/;
const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const text = (max: number) => z.string().max(max);
const Text = text(2000);
const Short = text(300);
const idList = z.array(z.string().regex(ITEM_ID_RE)).max(PROJECT_SPEC_LIMITS.maxItemsPerSection);
const elementIds = z.array(z.string().regex(ELEMENT_ID_RE)).max(PROJECT_SPEC_LIMITS.maxItemsPerSection);
const items = <T extends z.ZodTypeAny>(schema: T) => z.array(schema).max(PROJECT_SPEC_LIMITS.maxItemsPerSection);

export const ComponentRefSchema = z.object({
  lib: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  displayName: Short.optional(),
  libDisplayName: Short.optional(),
}).strict();
export type ComponentRef = z.infer<typeof ComponentRefSchema>;

export const SourceRefSchema = z.object({
  /** Project-relative page file. */
  file: z.string().min(1).max(512),
  state: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
  /** F13e version id; null when history is off (read-only import). */
  versionId: z.string().regex(VERSION_ID_RE).nullable(),
  /** `fingerprintPrototype(file).digest` at generation time. */
  fingerprint: z.string().min(1).max(128),
  elementIds: elementIds.optional(),
}).strict();
export type SourceRef = z.infer<typeof SourceRefSchema>;

/** What the model writes: the daemon fills `versionId` and `fingerprint`. */
export const DraftSourceRefSchema = z.object({
  file: z.string().min(1).max(512),
  state: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
  elementIds: elementIds.optional(),
}).strict();
export type DraftSourceRef = z.infer<typeof DraftSourceRefSchema>;

export const GeneratedBySchema = z.union([
  z.object({ runId: z.string().min(1).max(128), agentId: z.string().min(1).max(64) }).strict(),
  z.object({ manual: z.literal(true) }).strict(),
]);
export type GeneratedBy = z.infer<typeof GeneratedBySchema>;

// --------------------------------------------------------------- bodies ----

export const FlowBodySchema = z.object({
  flowSourceDigest: z.string().min(1).max(128),
  steps: items(z.object({
    n: z.number().int().positive(),
    title: Short,
    summary: Text,
    nodeId: z.string().min(1).max(1024),
    screenId: z.string().regex(SCREEN_ID_RE),
    via: z.array(z.string().min(1).max(64)).max(32).optional(),
  }).strict()),
  branches: items(z.object({
    from: z.number().int().positive(),
    to: z.number().int().positive(),
    condition: Short,
    edgeIds: z.array(z.string().min(1).max(64)).max(32),
  }).strict()).optional(),
}).strict();
export type FlowBody = z.infer<typeof FlowBodySchema>;

export const OverviewBodySchema = z.object({ text: text(20000) }).strict();
export type OverviewBody = z.infer<typeof OverviewBodySchema>;

export const PurposeBodySchema = z.object({
  text: Text,
  userGoal: Text,
  roles: z.array(Short).max(32).optional(),
}).strict();
export type PurposeBody = z.infer<typeof PurposeBodySchema>;

export const EntryExitBodySchema = z.object({
  entry: items(z.object({
    text: Text,
    fromNodeId: z.string().min(1).max(1024).optional(),
    edgeIds: z.array(z.string().min(1).max(64)).max(32).optional(),
  }).strict()),
  exit: items(z.object({
    text: Text,
    toNodeId: z.string().min(1).max(1024).optional(),
    edgeIds: z.array(z.string().min(1).max(64)).max(32).optional(),
    outcome: z.enum(['success', 'cancel', 'error', 'other']),
  }).strict()),
}).strict();
export type EntryExitBody = z.infer<typeof EntryExitBodySchema>;

/** Same shape as `SpecSnapshotRef` (`runtime/spec-snapshots.ts`); `src` is project-relative. */
export const SpecSnapshotRefSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  src: z.string().min(1).max(512),
  state: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).nullable(),
  selector: z.string().max(200).nullable(),
  viewport: z.object({ width: z.number().int().min(240).max(3840), height: z.number().int().min(240).max(3840) }).strict(),
}).strict();

export const StateMachineBodySchema = z.object({
  entity: Short,
  states: items(z.object({
    id: z.string().regex(ITEM_ID_RE),
    label: Short,
    meaning: Text,
    terminal: z.boolean().optional(),
    lane: Short.optional(),
    /**
     * H5 D4: the page's `?od-state=` name this spec state is shown by, when
     * it differs from the state id. Written by the host (a promotion or an
     * agent-built state), never asked of the model; absent → the page state
     * with the same normalized name, if any.
     */
    pageState: z.string().regex(ITEM_ID_RE).optional(),
    /** H5 V3: a screenshot of the page in this state, captured and stored like the annotations snapshot. */
    snapshot: SpecSnapshotRefSchema.optional(),
  }).strict()),
  events: items(z.object({ id: z.string().regex(ITEM_ID_RE), label: Short }).strict()),
  transitions: items(z.object({
    from: z.string().regex(ITEM_ID_RE),
    event: z.string().regex(ITEM_ID_RE),
    to: z.string().regex(ITEM_ID_RE),
    guard: Text.optional(),
    actions: z.array(Text).max(32).optional(),
    elementIds: elementIds.optional(),
  }).strict()),
}).strict();
export type StateMachineBody = z.infer<typeof StateMachineBodySchema>;

export const RulesBodySchema = z.object({
  rules: items(z.object({
    id: z.string().regex(ITEM_ID_RE),
    text: Text,
    kind: z.enum(['business', 'validation', 'permission', 'edge-case']),
    elementIds: elementIds.optional(),
    fieldIds: idList.optional(),
  }).strict()),
}).strict();
export type RulesBody = z.infer<typeof RulesBodySchema>;

export const FieldsBodySchema = z.object({
  fields: items(z.object({
    id: z.string().regex(ITEM_ID_RE),
    label: Short,
    source: z.enum(['user-input', 'system', 'derived', 'external']),
    required: z.boolean(),
    format: Short.optional(),
    example: Short.optional(),
    elementId: z.string().regex(ELEMENT_ID_RE).optional(),
    /** Filled by the daemon from the page's `data-od-component`; the model's value is overwritten. */
    component: ComponentRefSchema.optional(),
  }).strict()),
}).strict();
export type FieldsBody = z.infer<typeof FieldsBodySchema>;

export const AcceptanceBodySchema = z.object({
  scenarios: items(z.object({
    id: z.string().regex(ITEM_ID_RE),
    title: Short,
    given: z.array(Text).max(32),
    when: z.array(Text).max(32),
    then: z.array(Text).max(32),
    ruleIds: idList.optional(),
    stateIds: idList.optional(),
    elementIds: elementIds.optional(),
  }).strict()),
}).strict();
export type AcceptanceBody = z.infer<typeof AcceptanceBodySchema>;

export const AnnotationsBodySchema = z.object({
  snapshot: SpecSnapshotRefSchema,
  items: items(z.object({
    n: z.number().int().positive(),
    elementId: z.string().regex(ELEMENT_ID_RE),
    component: ComponentRefSchema.optional(),
    label: Short,
    note: Text,
    ruleIds: idList.optional(),
    fieldIds: idList.optional(),
    eventIds: idList.optional(),
    /** Daemon-maintained at merge time (the comment vocabulary `lost`). */
    anchor: z.enum(['present', 'lost']).optional(),
  }).strict()),
}).strict();
export type AnnotationsBody = z.infer<typeof AnnotationsBodySchema>;

export const QuestionsBodySchema = z.object({
  items: items(z.object({
    id: z.string().regex(ITEM_ID_RE),
    text: Text,
    status: z.enum(['open', 'answered', 'dropped']),
    answer: Text.optional(),
    answeredVia: z.enum(['question-form', 'manual', 'run']).optional(),
    sourceMessageId: z.string().max(128).optional(),
    elementIds: elementIds.optional(),
  }).strict()),
}).strict();
export type QuestionsBody = z.infer<typeof QuestionsBodySchema>;

export const SECTION_BODY_SCHEMAS = {
  overview: OverviewBodySchema,
  flow: FlowBodySchema,
  purpose: PurposeBodySchema,
  entryExit: EntryExitBodySchema,
  stateMachine: StateMachineBodySchema,
  rules: RulesBodySchema,
  fields: FieldsBodySchema,
  acceptance: AcceptanceBodySchema,
  annotations: AnnotationsBodySchema,
  questions: QuestionsBodySchema,
} as const satisfies Record<SectionKind, z.ZodTypeAny>;

export type SectionBodyOf<K extends SectionKind> = z.infer<typeof SECTION_BODY_SCHEMAS[K]>;

// ------------------------------------------------------------- envelope ----

export interface SectionEnvelope<K extends SectionKind = SectionKind, B = SectionBodyOf<K>> {
  id: string;
  kind: K;
  body: B;
  sourceRefs: SourceRef[];
  /** ISO 8601; moves only when this section is (re)generated. */
  generatedAt: string;
  generatedBy: GeneratedBy;
  /** sha256(canonicalJSON({id, kind, body, sourceRefs})) — no time, no run id. */
  fingerprint: string;
  /** Only after a failed merge fell back to the previous section (§3.5). */
  state?: 'draft' | undefined;
}

export type AnySection = { [K in SectionKind]: SectionEnvelope<K> }[SectionKind];

function envelope<K extends SectionKind>(kind: K) {
  return z.object({
    id: z.string().regex(SECTION_ID_RE),
    kind: z.literal(kind),
    body: SECTION_BODY_SCHEMAS[kind],
    sourceRefs: z.array(SourceRefSchema).max(64),
    generatedAt: z.string().datetime({ offset: true }),
    generatedBy: GeneratedBySchema,
    fingerprint: z.string().regex(FINGERPRINT_RE),
    state: z.literal('draft').optional(),
  }).strict();
}

export const ScreenSectionsSchema = z.object({
  purpose: envelope('purpose').optional(),
  entryExit: envelope('entryExit').optional(),
  stateMachine: envelope('stateMachine').optional(),
  rules: envelope('rules').optional(),
  fields: envelope('fields').optional(),
  acceptance: envelope('acceptance').optional(),
  annotations: envelope('annotations').optional(),
  questions: envelope('questions').optional(),
}).strict();

export const ProjectSpecScreenSchema = z.object({
  id: z.string().regex(SCREEN_ID_RE),
  title: Short,
  nodeIds: z.array(z.string().min(1).max(1024)).max(64),
  file: z.string().min(1).max(512),
  sections: ScreenSectionsSchema,
  /** The page is gone: kept for history, rendered greyed out. */
  retired: z.boolean().optional(),
}).strict();
export type ProjectSpecScreen = z.infer<typeof ProjectSpecScreenSchema>;

export const ProjectSpecMetaSchema = z.object({
  title: Short,
  summary: Text,
  status: z.enum(['draft', 'review', 'approved']),
  owner: Short.optional(),
  lang: z.string().regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,2}$/),
  facts: z.array(z.object({ label: Short, value: Text }).strict()).max(32),
}).strict();
export type ProjectSpecMeta = z.infer<typeof ProjectSpecMetaSchema>;

export const ProjectSpecSchema = z.object({
  version: z.literal(PROJECT_SPEC_VERSION),
  projectId: z.string().min(1).max(128),
  /** sha256 over every section fingerprint sorted by id (§2.4); the CAS baseline. */
  fingerprint: z.string().regex(FINGERPRINT_RE),
  updatedAt: z.string().datetime({ offset: true }),
  meta: ProjectSpecMetaSchema,
  flow: envelope('flow'),
  overview: envelope('overview').optional(),
  screens: z.array(ProjectSpecScreenSchema).max(PROJECT_SPEC_LIMITS.maxScreens),
  questions: envelope('questions').optional(),
}).strict();
export type ProjectSpec = z.infer<typeof ProjectSpecSchema>;

// ---------------------------------------------------------------- draft ----

export const ProjectSpecDraftSectionSchema = z.object({
  id: z.string().regex(SECTION_ID_RE),
  kind: z.enum(SECTION_KINDS),
  body: z.unknown(),
  sourceRefs: z.array(DraftSourceRefSchema).max(64),
}).strict();
export type ProjectSpecDraftSection = z.infer<typeof ProjectSpecDraftSectionSchema>;

export const ProjectSpecDraftScreenSchema = z.object({
  id: z.string().regex(SCREEN_ID_RE).optional(),
  proposedSlug: z.string().min(1).max(80).optional(),
  title: Short,
  file: z.string().min(1).max(512),
  nodeIds: z.array(z.string().min(1).max(1024)).max(64),
}).strict();

export const ProjectSpecDraftSchema = z.object({
  version: z.literal(PROJECT_SPEC_VERSION),
  mode: z.enum(['full', 'sections']),
  /** Must equal the request's value (the model copies it). */
  baseFingerprint: z.string().regex(FINGERPRINT_RE).nullable(),
  meta: ProjectSpecMetaSchema.optional(),
  screens: z.array(ProjectSpecDraftScreenSchema).max(PROJECT_SPEC_LIMITS.maxScreens).optional(),
  sections: z.array(ProjectSpecDraftSectionSchema).max(PROJECT_SPEC_LIMITS.maxScreens * SCREEN_SECTION_KINDS.length + 8),
}).strict();
export type ProjectSpecDraft = z.infer<typeof ProjectSpecDraftSchema>;

// ------------------------------------------------------------- outdated ----

export type OutdatedReason =
  | { kind: 'page-changed'; file: string; fromVersion: string | null; toVersion: string | null }
  | { kind: 'element-missing'; file: string; elementIds: string[] }
  | { kind: 'page-missing'; file: string }
  | { kind: 'flow-changed'; fromDigest: string; toDigest: string; nodeIds?: string[]; edgeIds?: string[] }
  | { kind: 'state-missing'; file: string; state: string }
  | { kind: 'section-rejected'; issue: string }
  | { kind: 'question-answered'; questionIds: string[] };

export interface SpecOutdatedSection {
  id: string;
  screenId?: string;
  kind: SectionKind;
  reasons: OutdatedReason[];
  /** Sections worth regenerating together with this one (a suggestion, not a default tick). */
  suggestedWith?: string[];
}

export interface SpecOutdatedReport {
  specFingerprint: string;
  /** The project's current version when the report was computed. */
  workingVersionId: string | null;
  flowSourceDigest: string;
  sections: SpecOutdatedSection[];
  /** Flow pages the spec has no screen for. */
  newScreens: Array<{ nodeIds: string[]; file: string; title: string }>;
  computedAt: string;
  /** Pages whose change could not be resolved through history and were compared by fingerprint instead. */
  degraded?: { reason: 'history-unavailable' | 'too-many-versions'; files: string[] };
}

/** Cache file shape (`od-spec/outdated.json`); the key must match before the report is served. */
export interface SpecOutdatedCache {
  key: { specFingerprint: string; workingVersionId: string | null; flowRevision: string };
  report: SpecOutdatedReport;
}

// ------------------------------------------------------------ requests ----

/** Carried on a generation run (slice B); defined here so the draft, merger and request agree. */
export interface ProjectSpecRequest {
  mode: 'full' | 'sections';
  sectionIds?: string[];
  newScreens?: Array<{ nodeIds: string[]; file: string; title: string }>;
  baseFingerprint: string | null;
  reason?: Array<{ sectionId: string; reasons: OutdatedReason[] }>;
}

/** POST /api/projects/:id/spec/update (slice B). */
export interface ProjectSpecUpdateRequest extends ProjectSpecRequest {
  agentId?: string;
  model?: string;
  /** §7.1: only `docs/project.spec.html`; the run reads it as reference and the merge renames it to `docs/project.spec.v1.html`. */
  migrateFrom?: string;
  /** The conversation the run is attached to (the web passes the open one); omitted = a new conversation. */
  conversationId?: string;
  /**
   * Retry: start a new run with the request of this earlier, ended document
   * run (its mode, sections, new screens, migration), against the CURRENT
   * spec fingerprint. The other request fields are ignored when set.
   */
  retryOfRunId?: string;
}
export interface ProjectSpecUpdateResponse {
  runId: string;
  conversationId: string;
  assistantMessageId: string;
}

/** PATCH /api/projects/:id/spec/questions/:qid */
export interface ProjectSpecQuestionPatchRequest {
  status: 'open' | 'answered' | 'dropped';
  answer?: string;
}

/** 404 body of GET /api/projects/:id/spec: `legacyHtml` says an old-style document exists. */
export interface ProjectSpecNotFoundResponse {
  error: { code: 'SPEC_NOT_FOUND'; message: string };
  legacyHtml: boolean;
}

export const PROJECT_SPEC_ERROR_CODES = [
  'SPEC_NOT_FOUND', 'SPEC_INVALID', 'SPEC_BASE_STALE', 'SPEC_UPDATE_BUSY', 'SPEC_SECTION_NOT_FOUND', 'SPEC_SCREEN_NOT_FOUND', 'SPEC_QUESTION_NOT_FOUND', 'SPEC_STATE_NOT_FOUND',
] as const;

/** Memory of the last merge (`od-spec/last-merge.json`). */
export interface ProjectSpecLastMerge {
  runId: string;
  /** §7.4 cursor: the conversation and assistant message of the last merge that WROTE the spec; answers after it are new. */
  conversationId: string | null;
  assistantMessageId: string | null;
  at: string;
  status: MergeProjectSpecResult['status'];
  rejected: Array<{ id: string; issue: string }>;
}
export type ProjectSpecErrorCode = typeof PROJECT_SPEC_ERROR_CODES[number];

// ---------------------------------------------------------------- merge ----

export type SpecValidationIssueCode =
  | 'invalid_schema' | 'id_mismatch' | 'unknown_flow_ref' | 'dangling_element_ref'
  | 'dangling_internal_ref' | 'spec_too_large' | 'unsafe_path' | 'unknown_screen' | 'page_missing';

export interface SpecValidationIssue {
  code: SpecValidationIssueCode;
  sectionId?: string;
  /** JSON path or element/ref name the issue points at. */
  path?: string;
  message: string;
}

export type SpecMergeIssue =
  | 'missing_draft' | 'invalid_draft' | 'spec_conflict' | 'dangling_element_ref'
  | 'unknown_flow_ref' | 'spec_too_large' | 'section_rejected' | 'render_failed' | 'missing_meta'
  /** §7.1: the spec was written but the legacy HTML could not be renamed to `project.spec.v1.html`. */
  | 'migration_failed';

export type SpecSectionOutcome = 'replaced' | 'added' | 'rejected' | 'kept';

export interface SpecMergeSectionResult {
  id: string;
  outcome: SpecSectionOutcome;
  /** For `rejected`: `unrequested`, `spec_conflict` or the first validation issue code. */
  issue?: string;
  issues?: SpecValidationIssue[];
}

export interface MergeProjectSpecResult {
  status: 'delivered' | 'partial' | 'incomplete';
  issues: SpecMergeIssue[];
  written: string[];
  sections: SpecMergeSectionResult[];
}

/** Flow facts the pure validator needs; the daemon derives them from `GET /flow`. */
export type SpecFlowFacts = Pick<ProjectFlowResponse, 'sourceDigest' | 'nodes' | 'edges'>;
