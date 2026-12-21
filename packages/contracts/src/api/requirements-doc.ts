/**
 * Document-first lifecycle: the project's requirements — MANY per project
 * (`specs/current/multi-requirements.md`), each with its own working draft,
 * review, confirmation and version history.
 *
 * Requirement `main` is the original single document, read in place forever:
 * draft `docs/requirements.md`, versions `docs/requirements/v<n>.md`. Every
 * other requirement lives in `docs/requirements/<reqId>/` (`requirements.md`,
 * `v<n>.md`, `requirement.json`). Confirming freezes the draft into a version
 * file only the daemon writes; git carries those files through work lines,
 * reviews and clones, so the lifecycle needs no table and no status field:
 * everything here is DERIVED from which version files exist on the
 * requester's line and on the team version.
 *
 * Sections are the `##` headings; page linkage and "what changed" compare
 * section hashes. Everything in this file is pure (web, daemon and CLI share it).
 */
import type { PublishResult } from './project-publish.js';
import {
  isRequirementFeishuBinding,
  isRequirementsVersionFeishuMeta,
  type RequirementFeishuBinding,
  type RequirementsFeishuWarning,
  type RequirementsVersionFeishuMeta,
} from './feishu-requirements.js';
import {
  isDraftPrototypeData,
  isLocalizedTextDto,
  isRequirementFeishuDocMetaDto,
  isWorkbenchRequirementSectionDto,
  type LocalizedTextDto,
  type RequirementFeishuDocMetaDto,
  type WorkbenchRequirementSectionDto,
} from './workbench.js';
import { sha256Hex } from '../runtime/sha256.js';

/** The requirement every pre-existing project has: the legacy single document, read in place. */
export const REQUIREMENTS_MAIN_ID = 'main';
/** Requirement `main`'s working draft (legacy path). */
export const REQUIREMENTS_DOC_PATH = 'docs/requirements.md';
/** Root of every requirements file; also requirement `main`'s versions directory (legacy). */
export const REQUIREMENTS_VERSIONS_DIR = 'docs/requirements';
export const REQUIREMENTS_ROOT_DIR = REQUIREMENTS_VERSIONS_DIR;
export const REQUIREMENTS_DRAFT_FILE = 'requirements.md';
export const REQUIREMENTS_META_FILE = 'requirement.json';
/** Requirement `main`'s version files (legacy layout). Version numbers are small positive integers (`v1` … `v999999`). */
export const REQUIREMENTS_VERSION_PATH_RE = /^docs\/requirements\/v([1-9][0-9]{0,5})\.md$/;
export const REQUIREMENTS_LIMITS = {
  /** A requirements document larger than this is refused on confirm. */
  maxBytes: 512 * 1024,
  /** What a run's directive carries at most (shared across a run's targets); the rest is read from the file. */
  promptBytes: 48 * 1024,
  maxSections: 200,
  /** Requirements one design run may be designed from. */
  maxDesignTargets: 8,
  maxTitleChars: 200,
  maxGroupChars: 80,
} as const;

// ------------------------------------------------------------ ids ----

/** Lowercase letters, digits and single inner hyphens, 1–40 characters. */
export const REQUIREMENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Ids that would collide with a route segment, an `od doc req` verb or a version file name. */
export const RESERVED_REQUIREMENT_IDS: ReadonlySet<string> = new Set([
  'pages', 'index', 'new', 'list', 'rename', 'archive', 'unarchive', 'status', 'versions', 'show',
  'confirm', 'withdraw', 'align', 'draft', 'write', 'design', 'sync', 'help', 'digest', 'reid', 'feishu', 'comments',
]);

/** A requirement id that may address files: the pattern, not reserved, not `v<n>`. `main` is valid. */
export function isValidRequirementId(id: unknown): id is string {
  return typeof id === 'string'
    && REQUIREMENT_ID_RE.test(id)
    && !/--/.test(id)
    && !RESERVED_REQUIREMENT_IDS.has(id)
    && !/^v[0-9]+$/.test(id);
}

/**
 * The readable part of an id `POST /requirements` derives from a title: its
 * ASCII words, or null when there are none. The daemon appends a random
 * suffix (`requirementIdWithSuffix`) so two people creating requirements on
 * their own work lines never mint the same id.
 */
export function requirementIdFromTitle(title: string): string | null {
  const slug = String(title ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return isValidRequirementId(slug) && slug !== REQUIREMENTS_MAIN_ID ? slug : null;
}

/** `<base>-<suffix>` cut to the id length limit (`suffix`: lowercase letters and digits). */
export function requirementIdWithSuffix(base: string | null, suffix: string): string {
  const tail = suffix.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || '0';
  const head = (base ?? 'req').slice(0, 40 - tail.length - 1).replace(/-+$/g, '') || 'req';
  return `${head}-${tail}`;
}

// ---------------------------------------------------------- paths ----

function normalizeRel(rel: string): string {
  return String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/)+/, '');
}

function assertRequirementId(reqId: string): void {
  if (!isValidRequirementId(reqId)) throw new Error(`invalid requirement id: ${JSON.stringify(reqId)}`);
}

/** The directory a requirement's own files live in (`main` keeps only its metadata there). */
export function requirementsDirPath(reqId: string): string {
  assertRequirementId(reqId);
  return `${REQUIREMENTS_ROOT_DIR}/${reqId}`;
}

/** The working draft of a requirement. */
export function requirementsDraftPath(reqId: string = REQUIREMENTS_MAIN_ID): string {
  if (reqId === REQUIREMENTS_MAIN_ID) return REQUIREMENTS_DOC_PATH;
  return `${requirementsDirPath(reqId)}/${REQUIREMENTS_DRAFT_FILE}`;
}

/** The directory holding a requirement's version files. */
export function requirementsVersionsDirPath(reqId: string = REQUIREMENTS_MAIN_ID): string {
  return reqId === REQUIREMENTS_MAIN_ID ? REQUIREMENTS_VERSIONS_DIR : requirementsDirPath(reqId);
}

export function requirementsVersionPath(version: number, reqId: string = REQUIREMENTS_MAIN_ID): string {
  return `${requirementsVersionsDirPath(reqId)}/v${version}.md`;
}

export function requirementsMetaPath(reqId: string): string {
  return `${requirementsDirPath(reqId)}/${REQUIREMENTS_META_FILE}`;
}

export type RequirementsPathKind = 'draft' | 'version' | 'meta';
export interface ParsedRequirementsPath { reqId: string; kind: RequirementsPathKind; version?: number }

const SCOPED_PATH_RE = /^docs\/requirements\/([^/]+)\/(requirements\.md|requirement\.json|v([1-9][0-9]{0,5})\.md)$/;

/** Which requirement file `rel` is, or null. `docs/requirements/main/requirements.md` and `…/main/v1.md` are not (main lives at the legacy paths). */
export function parseRequirementsPath(rel: string): ParsedRequirementsPath | null {
  const normalized = normalizeRel(rel);
  if (normalized === REQUIREMENTS_DOC_PATH) return { reqId: REQUIREMENTS_MAIN_ID, kind: 'draft' };
  const legacy = REQUIREMENTS_VERSION_PATH_RE.exec(normalized);
  if (legacy) return { reqId: REQUIREMENTS_MAIN_ID, kind: 'version', version: Number(legacy[1]) };
  const scoped = SCOPED_PATH_RE.exec(normalized);
  if (!scoped || !isValidRequirementId(scoped[1])) return null;
  const reqId = scoped[1]!;
  if (scoped[2] === REQUIREMENTS_META_FILE) return { reqId, kind: 'meta' };
  if (reqId === REQUIREMENTS_MAIN_ID) return null;
  if (scoped[2] === REQUIREMENTS_DRAFT_FILE) return { reqId, kind: 'draft' };
  return { reqId, kind: 'version', version: Number(scoped[3]) };
}

/** Requirement `main`'s version number for `rel` (legacy layout), or null. */
export function requirementsVersionFromPath(rel: string): number | null {
  const match = REQUIREMENTS_VERSION_PATH_RE.exec(normalizeRel(rel));
  return match ? Number(match[1]) : null;
}

/**
 * A confirmed (or pending) version file of ANY requirement — daemon-owned:
 * never written through the file API or by an agent. Shape-based, so
 * `docs/requirements/<anything>/v<n>.md` is covered even when the directory is
 * not a valid requirement id.
 */
export function isRequirementsVersionPath(rel: string): boolean {
  const normalized = normalizeRel(rel);
  return REQUIREMENTS_VERSION_PATH_RE.test(normalized) || /^docs\/requirements\/[^/]+\/v[1-9][0-9]{0,5}\.md$/.test(normalized);
}

/** A requirement's metadata file — daemon-owned like a version file (shape-based). */
export function isRequirementsMetaPath(rel: string): boolean {
  return /^docs\/requirements\/[^/]+\/requirement\.json$/.test(normalizeRel(rel));
}

/** The working draft of any requirement. */
export function isRequirementsDraftPath(rel: string): boolean {
  return parseRequirementsPath(rel)?.kind === 'draft';
}

/** Any file of the requirements lifecycle (draft, version, metadata). */
export function isRequirementsFilePath(rel: string): boolean {
  return parseRequirementsPath(rel) !== null || isRequirementsVersionPath(rel) || isRequirementsMetaPath(rel);
}

// -------------------------------------------------------- metadata ----

/** `docs/requirements/<reqId>/requirement.json`: what a requirement is called and where it sorts. */
export interface RequirementMeta {
  schema: 1;
  id: string;
  title: string;
  /** Optional feature / group label for browsing. */
  group?: string;
  order: number;
  createdAt: string;
  /** Last rename / regroup / reorder / archive / renumbering. */
  updatedAt?: string;
  archived?: boolean;
  /** Set by a renumbering (`reid`): the id this requirement had before. Requests that still name it resolve here. */
  renumberedFrom?: string;
  /** When that renumbering happened (conversations started before it meant this requirement). */
  renumberedAt?: string;
  /** A renumbering into this requirement is in progress (removed when it finishes; only then can it be resumed). */
  renumbering?: true;
  /** sha256 of the draft's bytes as the renumbering left it: run-end relocation copies only onto an unchanged draft. */
  renumberedDraftSha256?: string;
  /** Non-sensitive Feishu document binding (specs/current/feishu-requirements.md §4). */
  feishu?: RequirementFeishuBinding;
  /** Hub receipt digest for a verified group mention, used to resume creating its draft. */
  feishuIntakeId?: string;
  /** Localized requirement title for workbench views. */
  titleI18n?: LocalizedTextDto;
  /** Feature group id in SQLite `feature_groups`. */
  groupId?: string;
  /** Structured bilingual sections persisted alongside the markdown draft. */
  sections?: WorkbenchRequirementSectionDto[];
  /** Per-screen prototype data overrides for the workbench stage. */
  draftPrototypeData?: Record<string, Record<string, unknown>>;
  /** Lightweight Feishu doc link metadata used by workbench cards. */
  feishuDoc?: RequirementFeishuDocMetaDto;
}

export function isRequirementMeta(value: unknown, expectedId?: string): value is RequirementMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schema === 1
    && isValidRequirementId(r.id)
    && (expectedId === undefined || r.id === expectedId)
    && typeof r.title === 'string' && r.title.length <= REQUIREMENTS_LIMITS.maxTitleChars
    && (r.group === undefined || (typeof r.group === 'string' && r.group.length <= REQUIREMENTS_LIMITS.maxGroupChars))
    && typeof r.order === 'number' && Number.isFinite(r.order)
    && typeof r.createdAt === 'string'
    && (r.updatedAt === undefined || typeof r.updatedAt === 'string')
    && (r.archived === undefined || typeof r.archived === 'boolean')
    && (r.renumberedFrom === undefined || isValidRequirementId(r.renumberedFrom))
    && (r.renumberedAt === undefined || typeof r.renumberedAt === 'string')
    && (r.renumbering === undefined || r.renumbering === true)
    && (r.renumberedDraftSha256 === undefined || (typeof r.renumberedDraftSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.renumberedDraftSha256)))
    && (r.feishu === undefined || isRequirementFeishuBinding(r.feishu))
    && (r.feishuIntakeId === undefined || (typeof r.feishuIntakeId === 'string' && /^[0-9a-f]{64}$/u.test(r.feishuIntakeId)))
    && (r.titleI18n === undefined || isLocalizedTextDto(r.titleI18n))
    && (r.groupId === undefined || (typeof r.groupId === 'string' && r.groupId.length <= REQUIREMENTS_LIMITS.maxGroupChars))
    && (r.sections === undefined || (Array.isArray(r.sections) && r.sections.every(isWorkbenchRequirementSectionDto)))
    && (r.draftPrototypeData === undefined || isDraftPrototypeData(r.draftPrototypeData))
    && (r.feishuDoc === undefined || isRequirementFeishuDocMetaDto(r.feishuDoc));
}

export function encodeRequirementMeta(meta: RequirementMeta): string {
  return `${JSON.stringify(meta, null, 2)}\n`;
}

export function decodeRequirementMeta(text: string, expectedId: string): RequirementMeta | null {
  try {
    const value = JSON.parse(String(text ?? ''));
    return isRequirementMeta(value, expectedId) ? value : null;
  } catch {
    return null;
  }
}

/** A requirement's title when it has no metadata: the draft's first `# ` heading, else the id. */
export function requirementTitleFromDraft(reqId: string, draft: string | null): string {
  const heading = draft ? /^#\s+(.+?)\s*#*\s*$/mu.exec(normalizeRequirementsText(draft)) : null;
  const title = heading?.[1]?.trim();
  return title ? title.slice(0, REQUIREMENTS_LIMITS.maxTitleChars) : reqId;
}

// ----------------------------------------------------------- sections ----

export interface RequirementsSection {
  /** Derived from the heading text; `intro` for the text before the first `##`. */
  id: string;
  title: string;
  /** sha256 of the section's normalized text (heading + body). */
  sha: string;
}

/** Line endings to `\n`, trailing whitespace of the whole text trimmed to one final newline. */
export function normalizeRequirementsText(text: string): string {
  const unified = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/u, '');
  return unified.length > 0 ? `${unified}\n` : '';
}

export function requirementsContentSha(text: string): string {
  return sha256Hex(normalizeRequirementsText(text));
}

function slugifyHeading(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[`*_~[\]()<>#"'!?.,:;/\\|]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, '-')
    .slice(0, 64)
    .replace(/-+$/u, '');
  return slug.length > 0 ? slug : 'section';
}

/**
 * Splits the document at `##` headings (not inside fenced code). Ids are the
 * heading slug, made unique with `-2`, `-3` in document order, so the same
 * heading text keeps its id across versions.
 */
export function parseRequirementSections(text: string): RequirementsSection[] {
  const lines = normalizeRequirementsText(text).split('\n');
  const chunks: Array<{ title: string; lines: string[] }> = [{ title: '', lines: [] }];
  let fence: string | null = null;
  for (const line of lines) {
    const fenceMatch = /^\s*(```|~~~)/u.exec(line);
    if (fenceMatch) fence = fence === null ? fenceMatch[1]! : fence === fenceMatch[1] ? null : fence;
    const heading = fence === null ? /^##\s+(.+?)\s*#*\s*$/u.exec(line) : null;
    if (heading && !line.startsWith('###')) chunks.push({ title: heading[1]!.trim(), lines: [line] });
    else chunks[chunks.length - 1]!.lines.push(line);
  }
  const seen = new Map<string, number>();
  const out: RequirementsSection[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const body = chunk.lines.join('\n').trim();
    if (index === 0 && body.length === 0) continue;
    const base = index === 0 ? 'intro' : slugifyHeading(chunk.title);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    out.push({ id: count === 1 ? base : `${base}-${count}`, title: index === 0 ? '' : chunk.title, sha: sha256Hex(body) });
    if (out.length >= REQUIREMENTS_LIMITS.maxSections) break;
  }
  return out;
}

/** Section id → title and text (heading included), in the ids `parseRequirementSections` derives. For the "what changed" view. */
export function requirementSectionTexts(text: string): Record<string, { title: string; text: string }> {
  const lines = normalizeRequirementsText(text).split('\n');
  const chunks: Array<{ title: string; lines: string[] }> = [{ title: '', lines: [] }];
  let fence: string | null = null;
  for (const line of lines) {
    const fenceMatch = /^\s*(```|~~~)/u.exec(line);
    if (fenceMatch) fence = fence === null ? fenceMatch[1]! : fence === fenceMatch[1] ? null : fence;
    const heading = fence === null ? /^##\s+(.+?)\s*#*\s*$/u.exec(line) : null;
    if (heading && !line.startsWith('###')) chunks.push({ title: heading[1]!.trim(), lines: [line] });
    else chunks[chunks.length - 1]!.lines.push(line);
  }
  const ids = parseRequirementSections(text);
  const out: Record<string, { title: string; text: string }> = {};
  let i = 0;
  for (const [index, chunk] of chunks.entries()) {
    const body = chunk.lines.join('\n').trim();
    if (index === 0 && body.length === 0) continue;
    const id = ids[i++]?.id;
    if (!id) break;
    out[id] = { title: chunk.title, text: body };
  }
  return out;
}

export type RequirementsSectionChangeKind = 'added' | 'removed' | 'changed';
export interface RequirementsSectionChange { id: string; title: string; change: RequirementsSectionChangeKind }

/** Section-level changes from `from` (an id → sha map, e.g. a page's record) to `to`. */
export function diffRequirementSections(from: Record<string, string> | readonly RequirementsSection[], to: readonly RequirementsSection[], fromTitles: Record<string, string> = {}): RequirementsSectionChange[] {
  const before: Record<string, string> = Array.isArray(from)
    ? Object.fromEntries((from as readonly RequirementsSection[]).map((s) => [s.id, s.sha]))
    : { ...(from as Record<string, string>) };
  const titles: Record<string, string> = Array.isArray(from)
    ? Object.fromEntries((from as readonly RequirementsSection[]).map((s) => [s.id, s.title]))
    : fromTitles;
  const changes: RequirementsSectionChange[] = [];
  const after = new Set<string>();
  for (const section of to) {
    after.add(section.id);
    const old = before[section.id];
    if (old === undefined) changes.push({ id: section.id, title: section.title, change: 'added' });
    else if (old !== section.sha) changes.push({ id: section.id, title: section.title, change: 'changed' });
  }
  for (const id of Object.keys(before)) {
    if (!after.has(id)) changes.push({ id, title: titles[id] ?? id, change: 'removed' });
  }
  return changes;
}

// ------------------------------------------------------- version files ----

export interface RequirementsActorRef { id: string; name: string }

export type RequirementsConfirmMode = 'direct' | 'review';

/** The record carried at the top of a version file (`docs/requirements/v<n>.md`, `docs/requirements/<reqId>/v<n>.md`). */
export interface RequirementsVersionRecord {
  schema: 1;
  /** The requirement this version belongs to; absent on versions written before many requirements (= `main`). */
  reqId?: string;
  version: number;
  contentSha256: string;
  sections: RequirementsSection[];
  /** The version the confirmed text continued from (null for the first one). */
  basedOn: number | null;
  submittedBy: RequirementsActorRef;
  submittedAt: string;
  /** How it was asked to be confirmed: `local` on a project without a team version. */
  request: RequirementsConfirmMode | 'local';
  /** Unresolved annotations on the document at submission; informative, never gating. */
  openAnnotations: number;
  note?: string;
  /** Feishu source snapshot metadata when confirmed from a Feishu-backed requirement (§7). */
  feishu?: RequirementsVersionFeishuMeta;
}

const RECORD_PREFIX = '<!-- od-requirements-version ';
const RECORD_LINE_RE = /^<!-- od-requirements-version (\{.*\}) -->\n\n?/u;

/** `<!-- od-requirements-version {json} -->` + blank line + the confirmed Markdown. */
export function encodeRequirementsVersionFile(record: RequirementsVersionRecord, content: string): string {
  // `<` and `>` are escaped inside the JSON so the comment can never close early.
  const json = JSON.stringify(record).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `${RECORD_PREFIX}${json} -->\n\n${normalizeRequirementsText(content)}`;
}

export interface DecodedRequirementsVersion {
  record: RequirementsVersionRecord;
  content: string;
  /** The body no longer hashes to `record.contentSha256` (edited outside Design Loom). */
  tampered: boolean;
}

export function isRequirementsVersionRecord(value: unknown): value is RequirementsVersionRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  const actor = r.submittedBy as Record<string, unknown> | undefined;
  return r.schema === 1
    && (r.reqId === undefined || isValidRequirementId(r.reqId))
    && Number.isInteger(r.version) && (r.version as number) > 0
    && typeof r.contentSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.contentSha256)
    && Array.isArray(r.sections) && r.sections.every((s) => s && typeof s === 'object' && typeof (s as RequirementsSection).id === 'string' && typeof (s as RequirementsSection).sha === 'string' && typeof (s as RequirementsSection).title === 'string')
    && (r.basedOn === null || (Number.isInteger(r.basedOn) && (r.basedOn as number) > 0))
    && !!actor && typeof actor.id === 'string' && typeof actor.name === 'string'
    && typeof r.submittedAt === 'string'
    && (r.request === 'direct' || r.request === 'review' || r.request === 'local')
    && Number.isInteger(r.openAnnotations) && (r.openAnnotations as number) >= 0
    && (r.note === undefined || typeof r.note === 'string')
    && (r.feishu === undefined || isRequirementsVersionFeishuMeta(r.feishu));
}

/**
 * Null when the file is not a version file this daemon wrote for that
 * requirement (no record line, bad JSON, wrong number, another requirement's
 * record). A record without `reqId` belongs to `main`.
 */
export function decodeRequirementsVersionFile(text: string, expectedVersion?: number, expectedReqId?: string): DecodedRequirementsVersion | null {
  const unified = String(text ?? '').replace(/\r\n?/g, '\n');
  const match = RECORD_LINE_RE.exec(unified);
  if (!match) return null;
  let record: unknown;
  try { record = JSON.parse(match[1]!); } catch { return null; }
  if (!isRequirementsVersionRecord(record)) return null;
  if (expectedVersion !== undefined && record.version !== expectedVersion) return null;
  if (expectedReqId !== undefined && (record.reqId ?? REQUIREMENTS_MAIN_ID) !== expectedReqId) return null;
  const content = normalizeRequirementsText(unified.slice(match[0].length));
  return { record, content, tampered: sha256Hex(content) !== record.contentSha256 };
}

// ---------------------------------------------------------- lifecycle ----

/**
 * `current`: the newest confirmed version. `superseded`: an older confirmed
 * one. `pending`: on the requester's line only (submitted, waiting for publish
 * or review). `tampered`: the file was changed outside Design Loom.
 */
export type RequirementsVersionState = 'current' | 'superseded' | 'pending' | 'tampered';

export interface RequirementsVersionSummary extends Omit<RequirementsVersionRecord, 'schema'> {
  path: string;
  state: RequirementsVersionState;
  /** Who made it the team version and when (the merge on GitLab; the submission locally). */
  confirmed: { by: RequirementsActorRef | null; at: string } | null;
}

/** `none`: no document · `draft`: differs from every version · `in-review`: equals a pending version · `confirmed`: equals the current version. */
export type RequirementsDocStatus = 'none' | 'draft' | 'in-review' | 'confirmed';

export interface RequirementsStatusResponse {
  /** Which requirement this is (`main` = the original single document). */
  reqId: string;
  /** The requirement's title (metadata, else the draft's first heading, else the id). */
  title: string;
  /** The working draft's path. */
  path: string;
  status: RequirementsDocStatus;
  /** Null when there is no working document. */
  contentSha256: string | null;
  /** Authenticated detail reads only. Captured with contentSha256 in the same read. */
  draftContent?: string;
  sections: RequirementsSection[];
  /** The version a draft continues from (the newest on the line), null before the first confirmation. */
  basedOn: number | null;
  /** Newest confirmed (team) version. */
  current: number | null;
  /** Newest pending version on the requester's line. */
  pending: number | null;
  /** Newest first. */
  versions: RequirementsVersionSummary[];
  /** Unresolved annotations on the working draft; shown, never gating. */
  openAnnotations: number;
  /** True when confirmation goes through the team version (GitLab project). */
  team: boolean;
  /** What changed in the working draft since the version it continues from (a version on the requester's own line). */
  changesSinceBase: RequirementsSectionChange[];
  /**
   * The team version holds a confirmed version newer than anything on the
   * requester's line: update from the team before editing or confirming.
   */
  teamAhead: number | null;
  /** What the requester may do; the server enforces the same rule. */
  permissions: RequirementsPermissions;
  /** Non-sensitive Feishu document binding when linked to Feishu. */
  feishu?: RequirementFeishuBinding;
  /** Paired local projects have no upstream writes or comment subscription. */
  localConfirmationOnly?: true;
  titleI18n?: LocalizedTextDto;
  groupId?: string | null;
  draftSections?: WorkbenchRequirementSectionDto[];
  draftPrototypeData?: Record<string, Record<string, unknown>>;
  feishuDoc?: RequirementFeishuDocMetaDto | null;
}

/** `role`: below Developer on the GitLab group; `identity`: no signed-in GitLab identity; `unknown`: the level could not be read; `viewer`: read-only access. */
export interface RequirementsPermissions {
  canConfirm: boolean;
  reason: 'role' | 'identity' | 'unknown' | 'viewer' | null;
}

export interface RequirementsVersionResponse extends RequirementsVersionSummary {
  content: string;
}

export interface DeriveRequirementsStatusInput {
  /** Default `main`. */
  reqId?: string;
  /** Default: from the draft's first heading, else the id. */
  title?: string;
  working: string | null;
  /** Every version file the requester can see: their own line plus the team version (decoded; undecodable files skipped). */
  versions: Map<number, DecodedRequirementsVersion>;
  /** Version numbers present on the requester's own line. */
  onLine: Set<number>;
  /** Version numbers on the team version; null on a project without one (local). */
  team: Set<number> | null;
  /** Confirmation facts per team version (GitLab merge author/time). */
  confirmedFacts?: Map<number, { by: RequirementsActorRef | null; at: string }>;
  openAnnotations: number;
  permissions?: RequirementsPermissions;
}

/**
 * Only a version that reached the team version counts as confirmed (on a
 * project without a team every version on the line does). A version only on
 * the line is pending; a team version the line has not taken in makes the
 * line "behind" (`teamAhead`), and drafts are measured against the newest
 * version ON THE LINE, never against one the requester has not seen.
 */
export function deriveRequirementsStatus(input: DeriveRequirementsStatusInput): RequirementsStatusResponse {
  const reqId = input.reqId ?? REQUIREMENTS_MAIN_ID;
  const numbers = [...input.versions.keys()].sort((a, b) => b - a);
  const intact = (n: number) => !input.versions.get(n)!.tampered;
  const isConfirmed = (n: number) => intact(n) && (input.team === null ? input.onLine.has(n) : input.team.has(n));
  const confirmedNumbers = numbers.filter(isConfirmed);
  const current = confirmedNumbers[0] ?? null;
  const pendingNumbers = input.team === null ? [] : numbers.filter((n) => intact(n) && input.onLine.has(n) && !input.team!.has(n));
  const versions: RequirementsVersionSummary[] = numbers.map((n) => {
    const decoded = input.versions.get(n)!;
    const { schema: _schema, ...record } = decoded.record;
    const confirmed = isConfirmed(n);
    const state: RequirementsVersionState = decoded.tampered ? 'tampered' : !confirmed ? 'pending' : n === current ? 'current' : 'superseded';
    const facts = !confirmed
      ? null
      : input.team === null
        ? { by: record.submittedBy, at: record.submittedAt }
        : input.confirmedFacts?.get(n) ?? { by: null, at: record.submittedAt };
    return { ...record, path: requirementsVersionPath(n, reqId), state, confirmed: facts };
  });
  const working = input.working === null ? null : normalizeRequirementsText(input.working);
  const exists = working !== null && working.length > 0;
  const sha = exists ? sha256Hex(working!) : null;
  const sections = exists ? parseRequirementSections(working!) : [];
  const newestOnLine = numbers.find((n) => intact(n) && input.onLine.has(n)) ?? null;
  const teamOnly = input.team === null ? [] : [...input.team].filter((n) => !input.onLine.has(n) && input.versions.has(n) && intact(n));
  const teamAheadCandidate = teamOnly.length > 0 ? Math.max(...teamOnly) : null;
  const teamAhead = teamAheadCandidate !== null && (newestOnLine === null || teamAheadCandidate > newestOnLine) ? teamAheadCandidate : null;
  let status: RequirementsDocStatus = 'none';
  if (exists) {
    const match = numbers.find((n) => intact(n) && input.versions.get(n)!.record.contentSha256 === sha);
    if (match !== undefined && match === current) status = 'confirmed';
    else if (match !== undefined && pendingNumbers.includes(match)) status = 'in-review';
    else status = 'draft';
  }
  const base = newestOnLine !== null ? input.versions.get(newestOnLine)!.record : null;
  return {
    reqId,
    title: input.title ?? requirementTitleFromDraft(reqId, input.working),
    path: requirementsDraftPath(reqId),
    status,
    contentSha256: sha,
    sections,
    basedOn: newestOnLine,
    current,
    pending: pendingNumbers[0] ?? null,
    versions,
    openAnnotations: input.openAnnotations,
    team: input.team !== null,
    changesSinceBase: exists && base ? diffRequirementSections(base.sections, sections) : [],
    teamAhead,
    permissions: input.permissions ?? { canConfirm: true, reason: null },
  };
}

/**
 * The number the next confirmation takes: the newest pending version on the
 * line is REPLACED (re-confirming after a review asked for changes never mints
 * a second pending version); otherwise one past every version anyone can see.
 */
export function nextRequirementsVersion(status: Pick<RequirementsStatusResponse, 'pending' | 'versions'>): { version: number; replacesPending: boolean } {
  if (status.pending !== null) return { version: status.pending, replacesPending: true };
  return { version: Math.max(0, ...status.versions.map((v) => v.version)) + 1, replacesPending: false };
}

// ------------------------------------------------------------ actions ----

/** `POST /api/projects/:id/requirements/:reqId/confirm`. */
export interface RequirementsConfirmRequest {
  /** `direct`: confirm now (Developer+); `review`: open a review whose merge confirms it. */
  mode: RequirementsConfirmMode;
  /** The working document the requester looked at; a mismatch is 409 `REQ_DOC_CHANGED`. */
  expectedContentSha256: string;
  note?: string;
  /**
   * Team projects: confirming publishes the requester's work line, so other
   * unpublished changes on it go to the team version too. They must be named
   * in the preview and opted into here; otherwise 409 `REQ_OTHER_CHANGES`.
   */
  includeOtherChanges?: boolean;
}

/** `GET /api/projects/:id/requirements/:reqId/confirm-preview`: what a confirmation would do, for the sheet and `od doc req confirm`. */
export interface RequirementsConfirmPreview {
  version: number;
  /** The pending version this confirmation replaces (same number), when one is waiting on the line. */
  replacesPending: number | null;
  openAnnotations: number;
  /** Other unpublished files on the work line that would reach the team version with it. */
  otherChanges: string[];
  /** Non-null: refused until the line takes in the team's newer version. */
  teamAhead: number | null;
  permissions: RequirementsPermissions;
  team: boolean;
}

/** `POST /api/projects/:id/requirements/:reqId/withdraw`: drop a pending version from the requester's line. */
export interface RequirementsWithdrawRequest {
  version: number;
}

/** `POST /api/projects/:id/requirements/:reqId/pages/align`: the page was brought in line by hand; record the current version. */
export interface RequirementsAlignRequest {
  file: string;
}

export interface RequirementsConfirmResponse {
  version: number;
  /** `pending`: written on the requester's line but the publish did not finish (publish later). */
  outcome: 'confirmed' | 'in_review' | 'pending';
  publish: PublishResult | null;
  publishError?: { code: string; message: string };
  /** Present when Git confirmation succeeded but Feishu snapshot or status update failed (retryable). */
  feishuWarning?: RequirementsFeishuWarning;
  status: RequirementsStatusResponse;
}

/** `POST /api/projects/:id/requirements/:reqId/draft`: put version N's text back into the working document. */
export interface RequirementsDraftRequest {
  fromVersion: number;
  /** The working document's sha the requester looked at (null = it had none); a mismatch is 409. */
  expectedContentSha256?: string | null;
}

export const REQUIREMENTS_ERROR_CODES = [
  'REQ_DOC_NOT_FOUND', 'REQ_DOC_CHANGED', 'REQ_DOC_ALREADY_CONFIRMED', 'REQ_DOC_TOO_LARGE',
  'REQ_CONFIRM_FORBIDDEN', 'REQ_VERSION_NOT_FOUND', 'REQ_CONFIRM_UNAVAILABLE',
  'REQ_TEAM_AHEAD', 'REQ_OTHER_CHANGES', 'REQ_VERSION_IMMUTABLE', 'REQ_NOT_PENDING', 'REQ_DOC_CONTINUATION', 'REQ_PAGE_NOT_LINKED',
  'REQ_NOT_FOUND', 'REQ_EXISTS', 'REQ_INVALID_ID', 'REQ_ID_COLLISION', 'REQ_REID_REFUSED',
] as const;
export type RequirementsErrorCode = typeof REQUIREMENTS_ERROR_CODES[number];


// ---------------------------------------------------------- the list ----

/** One requirement in `GET /api/projects/:id/requirements`. */
export interface RequirementSummary {
  id: string;
  title: string;
  group: string | null;
  order: number;
  archived: boolean;
  /** From the metadata (written at creation), else the first commit that added the draft or a version (a legacy `main`); null only when neither is known yet. */
  createdAt: string | null;
  draftPath: string;
  status: RequirementsDocStatus;
  /** Newest confirmed version. */
  current: number | null;
  pending: number | null;
  /** The working draft differs from every version (status `draft` with text). */
  hasDraftChanges: boolean;
  /** The team holds a confirmed version this line has not taken in. */
  teamAhead: number | null;
  /** Unresolved annotations on the working draft. */
  openAnnotations: number;
  /** Newest of: the last commit touching the draft on this line, the newest version's submission, the last metadata change. Never a file mtime. */
  updatedAt: string | null;
  /** The current confirmed version and when (the team merge on a team project; the submission locally). */
  lastConfirmed: { version: number; at: string; by: RequirementsActorRef | null } | null;
  /** Digest of the confirmed manuscript. The working copy can differ from Feishu. */
  confirmedDigest?: string;
  /** The saved FIG's navigation summary, excluding state frames and editor data. */
  fig?: {
    revision: number;
    count: number;
    firstScreen: string;
    digest: string;
    pages: Array<{
      id: string;
      name: string;
      links: Array<{ target: string; label: string }>;
    }>;
  };
  /** Pages linked to this requirement. */
  linkedPages: number;
  /** Linked pages a newer confirmed version made stale (0 for an archived requirement: it asks for no update). */
  pagesNeedingUpdate: number;
  /** False when the requirement exists only on the team version (take in the team's changes to edit it). */
  onLine: boolean;
  /** Non-sensitive Feishu document binding when linked to Feishu. */
  feishu?: RequirementFeishuBinding;
  /** Authoritative SHA-256 of the current working draft (null when no draft exists). */
  contentSha256?: string | null;
  titleI18n?: LocalizedTextDto;
  groupId?: string | null;
  draftSections?: WorkbenchRequirementSectionDto[];
  draftPrototypeData?: Record<string, Record<string, unknown>>;
  feishuDoc?: RequirementFeishuDocMetaDto | null;
}

export interface RequirementsListResponse {
  /** Sorted by order, then id. Archived ones included (flagged). */
  requirements: RequirementSummary[];
  team: boolean;
  permissions: RequirementsPermissions;
}

/** `POST /api/projects/:id/requirements`: a new requirement (metadata, plus an optional first draft). */
export interface RequirementsCreateRequest {
  title: string;
  /** Stable id; derived from the title (or `req-<n>`) when absent. */
  id?: string;
  group?: string;
  order?: number;
  /** Initial working draft. */
  content?: string;
  titleI18n?: LocalizedTextDto;
  groupId?: string;
  sections?: WorkbenchRequirementSectionDto[];
  draftPrototypeData?: Record<string, Record<string, unknown>>;
  feishuDoc?: RequirementFeishuDocMetaDto;
}

/** `PATCH /api/projects/:id/requirements/:reqId`: rename, regroup, reorder, archive, or rich draft metadata. The id never changes. */
export interface RequirementsUpdateRequest {
  title?: string;
  group?: string | null;
  order?: number;
  archived?: boolean;
  titleI18n?: LocalizedTextDto;
  groupId?: string | null;
  sections?: WorkbenchRequirementSectionDto[];
  draftPrototypeData?: Record<string, Record<string, unknown>>;
  feishuDoc?: RequirementFeishuDocMetaDto | null;
  content?: string;
  expectedContentSha256?: string | null;
}

/** Sorts summaries (or metadata) by order, then id. */
export function compareRequirements(a: { order: number; id: string }, b: { order: number; id: string }): number {
  return a.order - b.order || a.id.localeCompare(b.id);
}

// ------------------------------------------------------ page linkage ----

/**
 * What a page was designed from, for ONE requirement. `scope: 'used'`: the
 * run was told which sections to design and only those are recorded (only a
 * change to one of them makes the page stale); `'all'`: which sections were
 * used is unknown, so every section is recorded.
 */
export interface PageRequirementSource {
  reqId: string;
  /** Confirmed version the page was designed from; null = an unconfirmed draft. */
  docVersion: number | null;
  contentSha256: string;
  /** Section id → sha of the source text. */
  sections: Record<string, string>;
  /** Section id → title, so a removed section can still be named. */
  titles?: Record<string, string>;
  scope: 'used' | 'all';
  /**
   * The run was designed from several requirements and the page did not say
   * which of them it implements (`<meta name="od-requirements">`), so it was
   * linked to all of them.
   */
  assumed?: true;
  at: string;
  runId?: string;
  /** Set by "标记为已对齐": someone brought the page in line by hand instead of a run. */
  alignedBy?: RequirementsActorRef;
}

/**
 * Sidecar record (`metadata.designedFrom`) of a page designed from one or
 * more requirements. The single-document record (`version: 1`) is read as
 * `{ main: … , scope: 'all' }` by `readPageDesignedFrom`.
 */
export interface PageDesignedFrom {
  version: 2;
  requirements: Record<string, PageRequirementSource>;
}

function isSectionMap(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value as Record<string, unknown>).every((v) => typeof v === 'string');
}

function readSource(value: unknown, reqId: string, legacy: boolean): PageRequirementSource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (!(r.docVersion === null || (Number.isInteger(r.docVersion) && (r.docVersion as number) > 0))) return null;
  if (typeof r.contentSha256 !== 'string' || !isSectionMap(r.sections) || typeof r.at !== 'string') return null;
  if (!legacy && r.reqId !== reqId) return null;
  const actor = r.alignedBy as Record<string, unknown> | undefined;
  return {
    reqId,
    docVersion: r.docVersion as number | null,
    contentSha256: r.contentSha256,
    sections: { ...(r.sections as Record<string, string>) },
    ...(isSectionMap(r.titles) ? { titles: { ...r.titles } } : {}),
    scope: !legacy && r.scope === 'used' ? 'used' : 'all',
    ...(!legacy && r.assumed === true ? { assumed: true as const } : {}),
    at: r.at,
    ...(typeof r.runId === 'string' ? { runId: r.runId } : {}),
    ...(actor && typeof actor.id === 'string' && typeof actor.name === 'string' ? { alignedBy: { id: actor.id, name: actor.name } } : {}),
  };
}

/** The page's links (v2), the single-document record (v1) as `main`, or null. Unreadable entries are dropped. */
export function readPageDesignedFrom(value: unknown): PageDesignedFrom | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r.version === 1) {
    const main = readSource(r, REQUIREMENTS_MAIN_ID, true);
    return main ? { version: 2, requirements: { [REQUIREMENTS_MAIN_ID]: main } } : null;
  }
  if (r.version !== 2 || !r.requirements || typeof r.requirements !== 'object' || Array.isArray(r.requirements)) return null;
  const requirements: Record<string, PageRequirementSource> = {};
  for (const [reqId, entry] of Object.entries(r.requirements as Record<string, unknown>)) {
    if (!isValidRequirementId(reqId)) continue;
    const source = readSource(entry, reqId, false);
    if (source) requirements[reqId] = source;
  }
  return Object.keys(requirements).length > 0 ? { version: 2, requirements } : null;
}

/** True for a readable record of either shape. */
export function isPageDesignedFrom(value: unknown): boolean {
  return readPageDesignedFrom(value) !== null;
}

/** The page's existing links with `sources` set (one entry per requirement; other requirements' entries kept). */
export function mergePageDesignedFrom(existing: unknown, sources: readonly PageRequirementSource[]): PageDesignedFrom {
  const base = readPageDesignedFrom(existing)?.requirements ?? {};
  const requirements: Record<string, PageRequirementSource> = { ...base };
  for (const source of sources) requirements[source.reqId] = source;
  return { version: 2, requirements };
}

/**
 * `current`: designed from the newest confirmed version (or no section it read
 * changed since). `stale`: a newer version is confirmed and sections changed.
 * `draft-based`: designed from an unconfirmed draft.
 */
export type RequirementsPageLinkState = 'current' | 'stale' | 'draft-based' | 'unknown-requirement';

/** One page × one requirement. `unknown-requirement`: the page names a requirement this project does not have (removed by hand, or not taken in from the team yet). */
export interface RequirementsPageLink {
  file: string;
  reqId: string;
  /** The requirement's title (null when it is unknown). */
  title: string | null;
  /** The requirement is archived: its links are shown but never ask for an update. */
  archived: boolean;
  designedFrom: PageRequirementSource;
  state: RequirementsPageLinkState;
  /** The requirement's current confirmed version. */
  latest: number | null;
  /** Why it is stale: the sections of `reqId` that changed from `designedFrom.docVersion` to `latest`. */
  changedSections: RequirementsSectionChange[];
}

/** `GET …/requirements/:reqId/pages`. */
export interface RequirementsPagesResponse {
  reqId: string;
  current: number | null;
  pages: RequirementsPageLink[];
}

/** One page with every requirement it is linked to. `state` is the worst of its links. */
export interface RequirementsProjectPage {
  file: string;
  state: RequirementsPageLinkState;
  links: Array<RequirementsPageLink & {
    /** For numbered dependencies, whether that visible version still has the recorded content. */
    appliedVersionAvailable?: boolean;
  }>;
}

/** `GET /api/projects/:id/requirements/pages[?file=]`: every linked page (or one), by page. */
export interface RequirementsProjectPagesResponse {
  pages: RequirementsProjectPage[];
  /** Pages with at least one stale link. */
  stale: number;
}

const LINK_STATE_RANK: Record<RequirementsPageLinkState, number> = { current: 0, 'draft-based': 1, 'unknown-requirement': 2, stale: 3 };

/** The worst of a page's link states (stale > unknown-requirement > draft-based > current). Pass only links of requirements that are not archived. */
export function worstPageLinkState(states: readonly RequirementsPageLinkState[]): RequirementsPageLinkState {
  return states.reduce<RequirementsPageLinkState>((worst, s) => (LINK_STATE_RANK[s] > LINK_STATE_RANK[worst] ? s : worst), 'current');
}

/**
 * One rule for web, CLI, MCP and the route. `latest` is the requirement's
 * current version record (null when none is confirmed). With `scope: 'used'`
 * only the recorded sections count (an added section does not make the page
 * stale); with `'all'` any added, changed or removed section does.
 */
export function requirementsPageLink(file: string, designedFrom: PageRequirementSource, latest: { version: number; sections: readonly RequirementsSection[] } | null, requirement: { title: string; archived: boolean } | null = null): RequirementsPageLink {
  const reqId = designedFrom.reqId;
  const info = { title: requirement?.title ?? null, archived: requirement?.archived ?? false };
  if (latest === null) {
    return { file, reqId, ...info, designedFrom, state: designedFrom.docVersion === null ? 'draft-based' : 'current', latest: null, changedSections: [] };
  }
  let changes = designedFrom.docVersion === latest.version
    ? []
    : diffRequirementSections(designedFrom.sections, latest.sections, designedFrom.titles ?? {});
  if (designedFrom.scope === 'used') changes = changes.filter((c) => c.change !== 'added' && c.id in designedFrom.sections);
  // A draft-based page whose text was later confirmed unchanged is simply current;
  // a page designed from a version newer than the team's (still pending) is not stale.
  const older = designedFrom.docVersion === null || designedFrom.docVersion < latest.version;
  const state: RequirementsPageLinkState = older && changes.length > 0 ? 'stale' : 'current';
  return { file, reqId, ...info, designedFrom, state, latest: latest.version, changedSections: older ? changes : [] };
}

/** A link to a requirement the project does not have: shown as such, never silently current. */
export function unknownRequirementPageLink(file: string, designedFrom: PageRequirementSource): RequirementsPageLink {
  return { file, reqId: designedFrom.reqId, title: null, archived: false, designedFrom, state: 'unknown-requirement', latest: null, changedSections: [] };
}

/**
 * Host contract for design runs with several requirements: each page says
 * which of them it implements in `<meta name="od-requirements" content="a b">`
 * (space- or comma-separated ids), so the run-end hook links it only to those.
 */
export const REQUIREMENTS_PAGE_META_NAME = 'od-requirements';

/** The requirement ids a page declares, or null when it declares none. Invalid ids are dropped. */
export function readPageRequirementIds(html: string): string[] | null {
  const tags = String(html ?? '').match(/<meta\b[^>]*>/giu) ?? [];
  for (const tag of tags) {
    const name = /\bname\s*=\s*(["'])(.*?)\1/iu.exec(tag)?.[2];
    if (name?.trim().toLowerCase() !== REQUIREMENTS_PAGE_META_NAME) continue;
    const content = /\bcontent\s*=\s*(["'])(.*?)\1/isu.exec(tag)?.[2] ?? '';
    return [...new Set(content.split(/[\s,]+/u).map((id) => id.trim()).filter((id) => isValidRequirementId(id)))];
  }
  return null;
}

/**
 * Builds a page's link to one requirement from the text a design run
 * received. `sections` (ids) narrows it to the sections the run was asked to
 * design (`scope: 'used'`); unknown ids are ignored, and when none is known
 * every section is recorded (`scope: 'all'`).
 */
export function pageDesignedFromRecord(input: { reqId?: string; docVersion: number | null; content: string; at: string; runId?: string; sections?: readonly string[] }): PageRequirementSource {
  const all = parseRequirementSections(input.content);
  const wanted = input.sections && input.sections.length > 0 ? new Set(input.sections) : null;
  const used = wanted ? all.filter((s) => wanted.has(s.id)) : [];
  const picked = used.length > 0 ? used : all;
  return {
    reqId: input.reqId ?? REQUIREMENTS_MAIN_ID,
    docVersion: input.docVersion,
    contentSha256: requirementsContentSha(input.content),
    sections: Object.fromEntries(picked.map((s) => [s.id, s.sha])),
    titles: Object.fromEntries(picked.map((s) => [s.id, s.title])),
    scope: used.length > 0 ? 'used' : 'all',
    at: input.at,
    ...(input.runId ? { runId: input.runId } : {}),
  };
}

// ---------------------------------------------------------- run input ----

/** One requirement a design run is designed from. `sections`: the section ids to design (all when absent). */
export interface RequirementsDesignTarget {
  reqId: string;
  version: number | 'draft';
  sections?: string[];
}

/**
 * `ChatRequest.requirementsDoc`: what a run does with a requirement (`reqId`,
 * default `main`). `author` writes that requirement's draft (no pages);
 * `design` designs pages from a confirmed version (or the unconfirmed draft),
 * optionally of several requirements (`also`); `sync-from-pages` rewrites the
 * draft from the existing pages (always a new draft).
 */
export type ChatRequirementsDocRef =
  | { mode: 'author'; reqId?: string }
  | { mode: 'design'; reqId?: string; version: number | 'draft'; sections?: string[]; also?: RequirementsDesignTarget[] }
  | { mode: 'sync-from-pages'; reqId?: string };

/** The requirement an `author` / `sync-from-pages` run writes, or a `design` run's first target. */
export function requirementsRefReqId(ref: ChatRequirementsDocRef): string {
  return ref.reqId ?? REQUIREMENTS_MAIN_ID;
}

/** Every requirement a design run is designed from (first = `reqId`), de-duplicated by id. */
export function requirementsDesignTargets(ref: ChatRequirementsDocRef): RequirementsDesignTarget[] {
  if (ref.mode !== 'design') return [];
  const first: RequirementsDesignTarget = { reqId: requirementsRefReqId(ref), version: ref.version, ...(ref.sections ? { sections: ref.sections } : {}) };
  const out: RequirementsDesignTarget[] = [];
  for (const target of [first, ...(ref.also ?? [])]) {
    if (!out.some((t) => t.reqId === target.reqId)) out.push(target);
  }
  return out;
}

function parseVersion(value: unknown): number | 'draft' | null {
  if (value === 'draft') return 'draft';
  return Number.isInteger(value) && (value as number) > 0 && (value as number) < 1_000_000 ? (value as number) : null;
}

function parseSections(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > REQUIREMENTS_LIMITS.maxSections) return null;
  if (!value.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 80)) return null;
  return [...new Set(value as string[])];
}

function parseTarget(value: unknown): RequirementsDesignTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const reqId = r.reqId === undefined ? REQUIREMENTS_MAIN_ID : r.reqId;
  const version = parseVersion(r.version);
  const sections = parseSections(r.sections);
  if (!isValidRequirementId(reqId) || version === null || sections === null) return null;
  return { reqId, version, ...(sections ? { sections } : {}) };
}

/** Validates a request's `requirementsDoc`; the result always carries `reqId`. Null for anything else (bad id included). */
export function parseChatRequirementsDocRef(value: unknown): ChatRequirementsDocRef | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const reqId = r.reqId === undefined ? REQUIREMENTS_MAIN_ID : r.reqId;
  if (!isValidRequirementId(reqId)) return null;
  if (r.mode === 'author') return { mode: 'author', reqId };
  if (r.mode === 'sync-from-pages') return { mode: 'sync-from-pages', reqId };
  if (r.mode === 'design') {
    const first = parseTarget({ reqId, version: r.version, sections: r.sections });
    if (!first) return null;
    let also: RequirementsDesignTarget[] | undefined;
    if (r.also !== undefined) {
      if (!Array.isArray(r.also) || r.also.length > REQUIREMENTS_LIMITS.maxDesignTargets - 1) return null;
      also = [];
      for (const item of r.also) {
        const target = parseTarget(item);
        if (!target) return null;
        if (target.reqId !== first.reqId && !also.some((t) => t.reqId === target.reqId)) also.push(target);
      }
    }
    return { mode: 'design', reqId: first.reqId, version: first.version, ...(first.sections ? { sections: first.sections } : {}), ...(also && also.length > 0 ? { also } : {}) };
  }
  return null;
}

/** A design run's draft texts, by requirement (as captured when the run was created). A bare string is `main`'s (older runs). */
export type RequirementsDraftTexts = Record<string, string>;

export function readRequirementsDraftTexts(value: unknown): RequirementsDraftTexts | null {
  if (typeof value === 'string') return { [REQUIREMENTS_MAIN_ID]: value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: RequirementsDraftTexts = {};
  for (const [reqId, text] of Object.entries(value as Record<string, unknown>)) {
    if (isValidRequirementId(reqId) && typeof text === 'string') out[reqId] = text;
  }
  return Object.keys(out).length > 0 ? out : null;
}

// ------------------------------------------------- department digest ----

/** One project's requirements at a glance (cheap: no "who confirmed", no times). */
export interface RequirementsProjectDigest {
  /** Requirements that are not archived. */
  requirements: number;
  /** Requirements with a version waiting for review / publish on the requester's line. */
  inReview: number;
  /** Requirements (not archived) with at least one linked page a newer version made stale. */
  requirementsWithStalePages: number;
  /** Pages with at least one stale link to a requirement that is not archived. */
  stalePages: number;
}

/** `GET /api/workspaces/:workspaceId/requirements/digest`: every project of the department the requester can see. */
export interface RequirementsWorkspaceDigestResponse {
  workspaceId: string;
  projects: Array<{
    projectId: string;
    name: string;
    /** Runs in progress in the project. */
    generating: number;
    /** Null when the requirements could not be read (e.g. the requester's copy of a team project is not set up yet); `error` says why. */
    digest: RequirementsProjectDigest | null;
    error?: string;
  }>;
}

// ------------------------------------------------------------ re-id ----

/**
 * `POST /api/projects/:id/requirements/:reqId/reid`: move the requester's
 * requirement to a new id on their own line — the way out of
 * `REQ_ID_COLLISION`. `newId` absent = mint one (readable part + suffix).
 */
export interface RequirementsReidRequest {
  newId?: string;
}

export interface RequirementsReidResponse {
  from: string;
  to: string;
  /** Every file moved (draft, metadata, unpublished versions, anything else in the directory). */
  moved: Array<{ from: string; to: string }>;
  /** Pages whose link to `from` (designed from this requirement's text) now names `to`. */
  relinkedPages: string[];
  /** The requester's annotations that followed the moved files. */
  movedAnnotations: number;
  /** This call finished a renumbering that had stopped half-way (same `to` as before). */
  resumed: boolean;
  summary: RequirementSummary;
}

/**
 * The project event every requirements change emits (`requirements-changed`
 * on the project event stream). `renumbered`: `reqId` is the new id and
 * `previousReqId` the old one.
 */
export interface RequirementsChangedEvent {
  type: 'requirements-changed';
  projectId: string;
  reqId?: string;
  previousReqId?: string;
  version?: number;
  outcome?: 'confirmed' | 'in_review' | 'pending' | 'withdrawn' | 'created' | 'updated' | 'renumbered';
  at: number;
}
