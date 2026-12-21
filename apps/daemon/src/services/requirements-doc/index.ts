// Document-first lifecycle: the requirements service — MANY requirements per
// project (`specs/current/multi-requirements.md`). Requirement `main` is the
// original single document read in place (`docs/requirements.md`,
// `docs/requirements/v<n>.md`); every other one lives in
// `docs/requirements/<reqId>/` (`requirements.md`, `v<n>.md`,
// `requirement.json`). Version and metadata files are written only here. Status is derived on every
// read from which version files exist on the requester's line (their clone on
// a team daemon) and on the team version (the GitLab default branch), so it is
// right on every personal line and survives clone and sync without a table.
// Pure rules live in `@open-design/contracts` (`requirements-doc.ts`).

import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  REQUIREMENTS_LIMITS,
  REQUIREMENTS_MAIN_ID,
  REQUIREMENTS_ROOT_DIR,
  clipRequirementsForPrompt,
  compareRequirements,
  decodeRequirementMeta,
  encodeRequirementMeta,
  isDraftPrototypeData,
  isLocalizedTextDto,
  isRequirementFeishuDocMetaDto,
  isValidRequirementId,
  isWorkbenchRequirementSectionDto,
  mergePageDesignedFrom,
  parseRequirementsPath,
  readPageDesignedFrom,
  readRequirementsDraftTexts,
  renderWorkbenchSectionsToMarkdown,
  requirementIdFromTitle,
  requirementIdWithSuffix,
  unknownRequirementPageLink,
  requirementsDesignTargets,
  requirementsDirPath,
  requirementsDraftPath,
  requirementsMetaPath,
  requirementsRefReqId,
  requirementsVersionsDirPath,
  requirementTitleFromDraft,
  worstPageLinkState,
  type RequirementMeta,
  type RequirementsSection,
  type RequirementSummary,
  type RequirementsCreateRequest,
  type RequirementsDocPromptSource,
  type RequirementsDraftTexts,
  type RequirementsListResponse,
  type RequirementsPageLinkState,
  type RequirementsProjectPagesResponse,
  type RequirementsProjectDigest,
  type RequirementsReidRequest,
  type RequirementsReidResponse,
  type RequirementsChangedEvent,
  type RequirementsUpdateRequest,
  type PageRequirementSource,
  decodeRequirementsVersionFile,
  deriveRequirementsStatus,
  encodeRequirementsVersionFile,
  normalizeRequirementsText,
  parseRequirementSections,
  requirementsContentSha,
  requirementsPageLink,
  requirementsVersionPath,
  type ChatRequirementsDocRef,
  type DecodedRequirementsVersion,
  type PublishResult,
  type RequirementsActorRef,
  type RequirementsConfirmRequest,
  type RequirementsConfirmResponse,
  type RequirementsDocPromptContext,
  type RequirementsDraftRequest,
  type RequirementsErrorCode,
  type RequirementsPagesResponse,
  type RequirementsStatusResponse,
  type RequirementsVersionResponse,
  type PageDesignedFrom,
  type RequirementsAlignRequest,
  type RequirementsConfirmPreview,
  type RequirementsPageLink,
  type RequirementsPermissions,
  type RequirementsWithdrawRequest,
  nextRequirementsVersion,
  pageDesignedFromRecord,
  pickRequirementFeishuBinding,
  type FeishuDocRead,
  type FeishuDocsResults,
  type LocalizedTextDto,
  type RequirementFeishuBinding,
  type RequirementFeishuDocMetaDto,
  type RequirementsDraftSaveRequest,
  type RequirementsFeishuWarning,
  type WorkbenchRequirementSectionDto,
} from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import type { ProjectFileWriteOptions } from '../../projects.js';
import { isGitLabBacked } from '../../projects.js';
import type { ProjectHistoryService } from '../project-history/index.js';

/** Same shape as the spec / snapshot contexts: one authorized requester or run, on one requirement (`reqId`, default `main`). */
export interface RequirementsDocContext {
  projectId: string;
  metadata: unknown;
  actor: RunActor | null;
  workspace: { workspaceId: string; workspaceMemberId: string } | null;
  assertAuthorized?: () => Promise<void>;
  /** The requirement a per-requirement operation acts on; validated by the caller (route / run parser). Default `main`. */
  reqId?: string;
}

export class RequirementsDocError extends Error {
  constructor(readonly code: RequirementsErrorCode | 'BAD_REQUEST', readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/** GitLab levels: Developer = 30 (the same bar as merging a review). */
export const REQUIREMENTS_CONFIRM_ACCESS_LEVEL = 30;

/** The request-bound GitLab seams a team project's mutations use. */
export interface RequirementsGitLabDeps {
  /** The F14d publish choke point, with the `requireReview` stop. */
  publish: (actor: RunActor, project: { id: string; metadata: Record<string, unknown> }, input: { title: string; note?: string; expectedOwnHead: string; requireReview: boolean }) => Promise<PublishResult>;
  /** The requester's GitLab group level (null = could not be read). */
  memberLevel: (actor: RunActor, project: { id: string; metadata: Record<string, unknown> }) => Promise<number | null>;
  /** Files the requester's line changed since it left the team version (`mergeBase..ownHead`). */
  unpublishedChanges: (actor: RunActor, project: { id: string; metadata: Record<string, unknown> }) => Promise<string[]>;
}

/** Request-bound Feishu Hub seam used when confirming a Feishu-backed requirement. */
export interface RequirementsFeishuDeps {
  readDoc: (doc: string) => Promise<FeishuDocRead>;
  snapshotDoc: (input: { doc: string; title: string; lockedLine?: string }) => Promise<FeishuDocsResults['snapshot']>;
  updateStatus: (input: { doc: string; state: 'draft' | 'confirmed' | 'changed'; version?: number; confirmUrl?: string }) => Promise<FeishuDocsResults['status']>;
}

export interface RequirementsDocServiceDeps {
  /** A paired single-user daemon may read only its configured project through the operator's session. */
  localFeishuProject?: string;
  readLocalFeishu?: (project: string, reqId: string, binding: RequirementFeishuBinding, preview?: boolean) => Promise<FeishuDocRead>;
  projectsRoot: string;
  multiUser: boolean;
  readProjectFile: (root: string, id: string, name: string, metadata?: unknown, opts?: unknown) => Promise<{ buffer: Buffer }>;
  writeProjectFile: (root: string, id: string, name: string, body: string | Buffer, opts?: ProjectFileWriteOptions, metadata?: unknown) => Promise<unknown>;
  deleteProjectFile: (root: string, id: string, name: string, metadata?: unknown, opts?: unknown) => Promise<unknown>;
  resolveProjectDir: (root: string, id: string, metadata?: unknown, opts?: { actor?: RunActor | null }) => string;
  listFiles: (ctx: RequirementsDocContext) => Promise<Array<{ name: string; kind?: string; type?: string; artifactManifest?: { metadata?: Record<string, unknown> | null } | null }>>;
  /** Merges `patch` (or what it returns for the current metadata, under the sidecar lock) into a page's sidecar metadata; null when the page has none. */
  patchPageMetadata: (ctx: RequirementsDocContext, file: string, patch: Record<string, unknown> | ((existing: Record<string, unknown>) => Record<string, unknown>)) => Promise<unknown>;
  projectHistory: Pick<ProjectHistoryService, 'list' | 'files' | 'fileHistory' | 'blob'> | null;
  /** Records the given paths as one `edit` version on the requester's line. */
  recordHistory: (ctx: RequirementsDocContext, paths: string[], title: string) => Promise<void>;
  /** Unresolved annotations on a project file (informative only). */
  openAnnotations: (projectId: string, filePath: string) => number;
  emitProjectEvent?: (projectId: string, payload: Record<string, unknown>) => void;
  /** A run of `actor` is in progress in the project (renumbering waits for it). */
  hasActiveRun?: (projectId: string, actor: RunActor | null) => boolean;
  /** Moves the requester's unresolved annotations from one file path to another; returns how many moved. */
  moveAnnotations?: (ctx: RequirementsDocContext, fromPath: string, toPath: string) => number;
  clock?: () => number;
}

export interface LoadedVersions {
  /** Every version visible to the requester: their line ∪ the team version. */
  versions: Map<number, DecodedRequirementsVersion>;
  /** Version numbers on the requester's own line. */
  line: Set<number>;
  team: Set<number> | null;
  confirmedFacts: Map<number, { by: RequirementsActorRef | null; at: string }>;
}

/** What the requester's GitLab level allows; `undefined` = not a team project (no level applies). */
export type RequirementsAccess = { level: number | null; noIdentity?: true } | undefined;

function actorRef(actor: RunActor | null): RequirementsActorRef {
  if (!actor) return { id: 'local', name: 'Local user' };
  const a = actor as RunActor & { displayName?: string | null; username?: string | null; hubUserId?: string };
  return { id: String(a.hubUserId ?? a.username ?? 'local'), name: String(a.displayName ?? a.username ?? a.hubUserId ?? 'User') };
}

export function requirementsPermissions(team: boolean, access: RequirementsAccess): RequirementsPermissions {
  if (!team || access === undefined) return { canConfirm: true, reason: null };
  if (access.noIdentity) return { canConfirm: false, reason: 'identity' };
  if (access.level === null) return { canConfirm: false, reason: 'unknown' };
  return access.level >= REQUIREMENTS_CONFIRM_ACCESS_LEVEL ? { canConfirm: true, reason: null } : { canConfirm: false, reason: 'role' };
}

/** The team version's tree, read once per request: its head and every file path. */
export interface TeamView { head: string | null; files: string[] }

/** A run-end relocation: writes under an old id go to `to`, only onto a draft still as the renumbering left it. */
export interface RequirementRelocation { to: string; draftSha256: string | null }

export function createRequirementsDocService(deps: RequirementsDocServiceDeps) {
  const { projectsRoot } = deps;
  const now = () => new Date(deps.clock?.() ?? Date.now()).toISOString();

  /** Every requirements change made here: drop the cached digests of the project, then tell listeners. */
  function emitChange(projectId: string, payload: RequirementsChangedEvent): void {
    forgetDigest(projectId);
    deps.emitProjectEvent?.(projectId, payload as unknown as Record<string, unknown>);
  }

  function projectOf(ctx: RequirementsDocContext): { id: string; metadata: Record<string, unknown> } {
    return { id: ctx.projectId, metadata: (ctx.metadata as Record<string, unknown> | null) ?? {} };
  }

  /** The requirement a per-requirement call acts on. Ids are validated before they name a path. */
  function reqOf(ctx: RequirementsDocContext): string {
    const reqId = ctx.reqId ?? REQUIREMENTS_MAIN_ID;
    if (!isValidRequirementId(reqId)) throw new RequirementsDocError('REQ_INVALID_ID', 400, `invalid requirement id ${JSON.stringify(reqId)}`);
    return reqId;
  }

  /** `requirements v3` for main (the wording every existing history title uses), `requirement checkout v3` otherwise. */
  function label(reqId: string): string {
    return reqId === REQUIREMENTS_MAIN_ID ? 'requirements' : `requirement ${reqId}`;
  }

  /** A team version exists: a GitLab-backed project on a multi-user daemon. */
  function hasTeam(ctx: RequirementsDocContext): boolean {
    return deps.multiUser && isGitLabBacked(ctx.metadata as never);
  }

  function workLineKey(ctx: RequirementsDocContext): string {
    return `${ctx.projectId}\u0000${hasTeam(ctx) ? ctx.actor?.hubUserId ?? 'local' : '*'}`;
  }

  // Serialize the SHA check, file writes, history, and readback for a draft.
  // A GitLab member has a private working copy; a shared project has one queue per requirement.
  const draftWriteTails = new Map<string, Promise<void>>();
  function serializeDraftWrite<Args extends unknown[], Result>(
    write: (ctx: RequirementsDocContext, ...args: Args) => Promise<Result>,
  ) {
    return async (ctx: RequirementsDocContext, ...args: Args): Promise<Result> => {
      const key = `${workLineKey(ctx)}\u0000${ctx.reqId ?? REQUIREMENTS_MAIN_ID}`;
      const previous = draftWriteTails.get(key) ?? Promise.resolve();
      const next = previous.then(() => write(ctx, ...args));
      const tail = next.then(() => undefined, () => undefined);
      draftWriteTails.set(key, tail);
      try {
        return await next;
      } finally {
        if (draftWriteTails.get(key) === tail) draftWriteTails.delete(key);
      }
    };
  }

  function teamRef(ctx: RequirementsDocContext): string {
    const g = (ctx.metadata as { gitlab?: { defaultBranch?: unknown } } | null)?.gitlab;
    return typeof g?.defaultBranch === 'string' && g.defaultBranch ? g.defaultBranch : 'main';
  }

  function projectDir(ctx: RequirementsDocContext): string {
    return deps.resolveProjectDir(projectsRoot, ctx.projectId, ctx.metadata, { actor: ctx.actor });
  }

  async function teamView(ctx: RequirementsDocContext): Promise<TeamView | null> {
    if (!hasTeam(ctx)) return null;
    if (!deps.projectHistory) return { head: null, files: [] };
    const project = projectOf(ctx);
    const head = (await deps.projectHistory.list(project, { actor: ctx.actor, ref: teamRef(ctx), limit: 1 })).current;
    if (!head) return { head: null, files: [] };
    const files = await deps.projectHistory.files(project, head, { actor: ctx.actor });
    return { head, files: files.files.map((f) => f.name) };
  }

  async function readLineText(ctx: RequirementsDocContext, rel: string): Promise<string | null> {
    try {
      const file = await deps.readProjectFile(projectsRoot, ctx.projectId, rel, ctx.metadata, { actor: ctx.actor });
      return file.buffer.toString('utf8');
    } catch {
      return null;
    }
  }

  async function readWorking(ctx: RequirementsDocContext, reqId: string = reqOf(ctx)): Promise<string | null> {
    return readLineText(ctx, requirementsDraftPath(reqId));
  }

  async function readLineVersions(ctx: RequirementsDocContext, reqId: string): Promise<Map<number, DecodedRequirementsVersion>> {
    const relDir = requirementsVersionsDirPath(reqId);
    const dir = path.join(projectDir(ctx), ...relDir.split('/'));
    const out = new Map<number, DecodedRequirementsVersion>();
    let names: string[];
    try { names = await fs.readdir(dir); } catch { return out; }
    for (const name of names) {
      const parsed = parseRequirementsPath(`${relDir}/${name}`);
      if (!parsed || parsed.kind !== 'version' || parsed.reqId !== reqId) continue;
      const n = parsed.version!;
      try {
        const stat = await fs.lstat(path.join(dir, name));
        if (!stat.isFile() || stat.size > REQUIREMENTS_LIMITS.maxBytes * 2) continue;
        const decoded = decodeRequirementsVersionFile(await fs.readFile(path.join(dir, name), 'utf8'), n, reqId);
        if (decoded) out.set(n, decoded);
      } catch { /* an unreadable file is not a version */ }
    }
    return out;
  }

  /**
   * `facts`: who confirmed each team version and when (one `git log` per
   * version file). `all` for the version history, `current` for a summary's
   * "last confirmed", `none` where only the text and the numbers matter
   * (stale pages, prompts, digests).
   */
  async function loadVersions(ctx: RequirementsDocContext, reqId: string = reqOf(ctx), view?: TeamView | null, opts: { facts?: 'all' | 'current' | 'none' } = {}): Promise<LoadedVersions> {
    const wantFacts = opts.facts ?? 'all';
    const versions = await readLineVersions(ctx, reqId);
    const line = new Set(versions.keys());
    const confirmedFacts = new Map<number, { by: RequirementsActorRef | null; at: string }>();
    const tv = view === undefined ? await teamView(ctx) : view;
    if (tv === null) return { versions, line, team: null, confirmedFacts };
    const team = new Set<number>();
    if (!tv.head || !deps.projectHistory) return { versions, line, team, confirmedFacts };
    const history = deps.projectHistory;
    const project = projectOf(ctx);
    const ref = teamRef(ctx);
    const head = tv.head;
    const numbers = tv.files.flatMap((name) => {
      const parsed = parseRequirementsPath(name);
      return parsed && parsed.kind === 'version' && parsed.reqId === reqId ? [parsed.version!] : [];
    });
    // The team's copy is the confirmed one: when the line holds different bytes under the same
    // number (a teammate confirmed it first), the team's text wins and the line's is not "pending".
    const decodedTeam = await Promise.all(numbers.map(async (n) => {
      try {
        const { buffer } = await history.blob(project, head, requirementsVersionPath(n, reqId), { actor: ctx.actor });
        return [n, decodeRequirementsVersionFile(buffer.toString('utf8'), n, reqId)] as const;
      } catch { return [n, null] as const; }
    }));
    for (const [n, decoded] of decodedTeam) {
      if (!decoded) continue;
      team.add(n);
      const mine = versions.get(n);
      if (!mine || mine.record.contentSha256 !== decoded.record.contentSha256) {
        versions.set(n, decoded);
        if (mine) line.delete(n);
      }
    }
    const intactTeam = [...team].filter((n) => !versions.get(n)!.tampered).sort((a, b) => b - a);
    const factsFor = wantFacts === 'all' ? intactTeam : wantFacts === 'current' ? intactTeam.slice(0, 1) : [];
    // Who confirmed it: the first-parent commit on the team branch that brought the file in —
    // with `merge_method: merge` and no squash that is the merge, authored by whoever merged.
    await Promise.all(factsFor.map(async (n) => {
      try {
        const fileHistory = await history.fileHistory(project, requirementsVersionPath(n, reqId), { actor: ctx.actor, ref, limit: 50 });
        const first = fileHistory.versions[fileHistory.versions.length - 1];
        if (first) {
          confirmedFacts.set(n, {
            by: { id: String(first.actor.hubUserId ?? first.actor.email ?? first.actor.displayName), name: first.actor.displayName },
            at: new Date(first.createdAt).toISOString(),
          });
        }
      } catch { /* facts are best-effort; the version is still confirmed */ }
    }));
    return { versions, line, team, confirmedFacts };
  }

  // ------------------------------------------------------- discovery ----

  /** Requirement ids on the requester's line: directories with any requirement file, plus `main` when the legacy files exist. */
  async function lineIds(ctx: RequirementsDocContext): Promise<Set<string>> {
    const ids = new Set<string>();
    const root = path.join(projectDir(ctx), ...REQUIREMENTS_ROOT_DIR.split('/'));
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
    try { entries = await fs.readdir(root, { withFileTypes: true }); } catch { /* no requirements directory */ }
    for (const entry of entries) {
      if (entry.isFile()) {
        if (parseRequirementsPath(`${REQUIREMENTS_ROOT_DIR}/${entry.name}`)?.reqId === REQUIREMENTS_MAIN_ID) ids.add(REQUIREMENTS_MAIN_ID);
        continue;
      }
      if (!entry.isDirectory() || !isValidRequirementId(entry.name)) continue;
      let names: string[] = [];
      try { names = await fs.readdir(path.join(root, entry.name)); } catch { continue; }
      if (names.some((name) => parseRequirementsPath(`${REQUIREMENTS_ROOT_DIR}/${entry.name}/${name}`)?.reqId === entry.name)) ids.add(entry.name);
    }
    try {
      const stat = await fs.lstat(path.join(projectDir(ctx), ...requirementsDraftPath(REQUIREMENTS_MAIN_ID).split('/')));
      if (stat.isFile()) ids.add(REQUIREMENTS_MAIN_ID);
    } catch { /* no legacy draft */ }
    return ids;
  }

  function teamIds(view: TeamView | null): Set<string> {
    const ids = new Set<string>();
    for (const name of view?.files ?? []) {
      const parsed = parseRequirementsPath(name);
      if (parsed) ids.add(parsed.reqId);
    }
    return ids;
  }

  async function readMeta(ctx: RequirementsDocContext, reqId: string, view: TeamView | null): Promise<RequirementMeta | null> {
    const rel = requirementsMetaPath(reqId);
    const own = await readLineText(ctx, rel);
    if (own !== null) return decodeRequirementMeta(own, reqId);
    if (view?.head && deps.projectHistory && view.files.includes(rel)) {
      try {
        const { buffer } = await deps.projectHistory.blob(projectOf(ctx), view.head, rel, { actor: ctx.actor });
        return decodeRequirementMeta(buffer.toString('utf8'), reqId);
      } catch { return null; }
    }
    return null;
  }

  /** `main` always exists (a new project's first "write the requirements" run targets it); others need a file. */
  async function exists(ctx: RequirementsDocContext, reqId: string, view?: TeamView | null): Promise<boolean> {
    if (reqId === REQUIREMENTS_MAIN_ID) return true;
    if ((await lineIds(ctx)).has(reqId)) return true;
    const tv = view === undefined ? await teamView(ctx) : view;
    return teamIds(tv).has(reqId);
  }

  /** `main` always answers (status `none` before anything exists); any other unknown id is 404. */
  async function assertExists(ctx: RequirementsDocContext, reqId: string, view?: TeamView | null): Promise<void> {
    if (reqId === REQUIREMENTS_MAIN_ID) return;
    if (!(await exists(ctx, reqId, view))) throw new RequirementsDocError('REQ_NOT_FOUND', 404, `requirement ${reqId} does not exist`);
  }

  // ---------------------------------------------------------- status ----

  function statusWith(ctx: RequirementsDocContext, reqId: string, loaded: LoadedVersions, working: string | null, access: RequirementsAccess, title?: string): RequirementsStatusResponse {
    return deriveRequirementsStatus({
      reqId,
      ...(title !== undefined ? { title } : {}),
      working,
      versions: loaded.versions,
      onLine: loaded.line,
      team: loaded.team,
      confirmedFacts: loaded.confirmedFacts,
      openAnnotations: deps.openAnnotations(ctx.projectId, requirementsDraftPath(reqId)),
      permissions: requirementsPermissions(loaded.team !== null, access),
    });
  }

  async function titleOf(ctx: RequirementsDocContext, reqId: string, view: TeamView | null, working: string | null): Promise<string> {
    return (await readMeta(ctx, reqId, view))?.title || requirementTitleFromDraft(reqId, working);
  }

  function withMetaStatus(st: RequirementsStatusResponse, meta: RequirementMeta | null): RequirementsStatusResponse {
    let next: RequirementsStatusResponse = st;
    if (meta?.feishu) {
      // A Feishu-backed requirement may have no local `requirements.md` draft; if a version is confirmed/pending, do not report `none`.
      const effectiveStatus = st.status === 'none'
        ? (st.current !== null ? 'confirmed' : st.pending !== null ? 'in-review' : 'none')
        : st.status;
      next = { ...next, status: effectiveStatus, feishu: meta.feishu };
    }
    const groupId = meta?.groupId ?? meta?.group;
    return {
      ...next,
      ...(meta?.titleI18n ? { titleI18n: meta.titleI18n } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(meta?.sections !== undefined ? { draftSections: meta.sections } : {}),
      ...(meta?.draftPrototypeData !== undefined ? { draftPrototypeData: meta.draftPrototypeData } : {}),
      ...(meta?.feishuDoc !== undefined ? { feishuDoc: meta.feishuDoc } : {}),
    };
  }

  async function status(ctx: RequirementsDocContext, access?: RequirementsAccess, includeDraft = false): Promise<RequirementsStatusResponse> {
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const [loaded, working, meta] = await Promise.all([loadVersions(ctx, reqId, view), readWorking(ctx, reqId), readMeta(ctx, reqId, view)]);
    const value = withMetaStatus(statusWith(ctx, reqId, loaded, working, access, meta?.title || requirementTitleFromDraft(reqId, working)), meta);
    // Do not re-read the file after statusWith computes its digest. The
    // draft can change between requests while an agent is writing sections.
    if (includeDraft && working !== null) value.draftContent = working;
    if (meta?.feishu && !deps.multiUser && deps.readLocalFeishu && deps.localFeishuProject === ctx.projectId && !hasTeam(ctx))
      return {...value,localConfirmationOnly:true};
    return value;
  }

  async function version(ctx: RequirementsDocContext, n: number): Promise<RequirementsVersionResponse> {
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const [loaded, working] = await Promise.all([loadVersions(ctx, reqId, view), readWorking(ctx, reqId)]);
    const st = statusWith(ctx, reqId, loaded, working, undefined);
    const summary = st.versions.find((v) => v.version === n);
    const decoded = loaded.versions.get(n);
    if (!summary || !decoded) throw new RequirementsDocError('REQ_VERSION_NOT_FOUND', 404, `${label(reqId)} version v${n} does not exist`);
    return { ...summary, content: decoded.content };
  }

  /**
   * Team projects: every lifecycle mutation needs a signed-in GitLab identity
   * at Developer or higher (the review-merge bar). Returns the access it checked.
   */
  async function assertCanMutate(ctx: RequirementsDocContext, gitlab: RequirementsGitLabDeps | null): Promise<RequirementsAccess> {
    if (!hasTeam(ctx)) return undefined;
    if (!gitlab) throw new RequirementsDocError('REQ_CONFIRM_UNAVAILABLE', 503, 'confirming through the team version is not available on this daemon');
    if (!ctx.actor?.gitlab) throw new RequirementsDocError('REQ_CONFIRM_FORBIDDEN', 403, 'this needs a signed-in GitLab identity');
    const level = await gitlab.memberLevel(ctx.actor, projectOf(ctx));
    if (level === null) throw new RequirementsDocError('REQ_CONFIRM_UNAVAILABLE', 503, 'could not check whether you may confirm; try again', { retryable: true });
    if (level < REQUIREMENTS_CONFIRM_ACCESS_LEVEL) throw new RequirementsDocError('REQ_CONFIRM_FORBIDDEN', 403, 'confirming the requirements needs a Developer or higher on this team');
    return { level };
  }

  function assertNotBehind(st: RequirementsStatusResponse): void {
    if (st.teamAhead !== null) {
      throw new RequirementsDocError('REQ_TEAM_AHEAD', 409, `the team already confirmed v${st.teamAhead}; update from the team version before confirming`, { teamAhead: st.teamAhead });
    }
  }

  /** Unpublished files on the line other than this requirement's own (its draft, versions and metadata). */
  async function otherChanges(ctx: RequirementsDocContext, reqId: string, gitlab: RequirementsGitLabDeps | null): Promise<string[]> {
    if (!hasTeam(ctx) || !gitlab || !ctx.actor) return [];
    // A page sidecar belongs to its page: `x.html.artifact.json` is "x.html" for this list.
    const owner = (rel: string) => (rel.endsWith('.artifact.json') ? rel.slice(0, -'.artifact.json'.length) : rel);
    const own = (rel: string) => parseRequirementsPath(owner(rel))?.reqId === reqId;
    return (await gitlab.unpublishedChanges(ctx.actor, projectOf(ctx))).filter((rel) => !own(rel)).sort();
  }

  async function accessFor(ctx: RequirementsDocContext, gitlab: RequirementsGitLabDeps | null): Promise<RequirementsAccess> {
    return !hasTeam(ctx) || !gitlab
      ? undefined
      : !ctx.actor?.gitlab ? { level: null, noIdentity: true } : { level: await gitlab.memberLevel(ctx.actor, projectOf(ctx)) };
  }

  async function preview(ctx: RequirementsDocContext, gitlab: RequirementsGitLabDeps | null): Promise<RequirementsConfirmPreview> {
    const reqId = reqOf(ctx);
    const st = await status(ctx, await accessFor(ctx, gitlab));
    const next = nextRequirementsVersion(st);
    return {
      version: next.version,
      replacesPending: next.replacesPending ? next.version : null,
      openAnnotations: st.openAnnotations,
      otherChanges: st.team ? await otherChanges(ctx, reqId, gitlab).catch(() => []) : [],
      teamAhead: st.teamAhead,
      permissions: st.permissions,
      team: st.team,
    };
  }

  async function confirm(ctx: RequirementsDocContext, input: RequirementsConfirmRequest, gitlab: RequirementsGitLabDeps | null, feishu: RequirementsFeishuDeps | null = null): Promise<RequirementsConfirmResponse> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const meta = await readMeta(ctx, reqId, view);
    const feishuBinding = meta?.feishu ?? null;
    const draftPath = requirementsDraftPath(reqId);
    let text: string;
    let feishuDocRead: FeishuDocRead | null = null;
    if (feishuBinding) {
      if (!deps.multiUser) {
        if (!deps.readLocalFeishu || deps.localFeishuProject !== ctx.projectId || hasTeam(ctx))
          throw Object.assign(new Error('Feishu-backed requirements cannot be confirmed in local mode'), { code: 'NOT_AVAILABLE_IN_LOCAL_MODE', status: 404 });
        feishuDocRead = await deps.readLocalFeishu(ctx.projectId, reqId, feishuBinding);
      } else {
        if (!feishu) {
          throw Object.assign(new Error('Feishu integration is not available'), { code: 'FEISHU_NOT_CONFIGURED', status: 404 });
        }
        feishuDocRead = await feishu.readDoc(feishuBinding.nodeToken || feishuBinding.docToken);
      }
      text = normalizeRequirementsText(feishuDocRead.markdown);
      if (text.length === 0) throw new RequirementsDocError('REQ_DOC_NOT_FOUND', 404, 'the Feishu requirements document is empty');
    } else {
      const working = await readWorking(ctx, reqId);
      text = working === null ? '' : normalizeRequirementsText(working);
      if (text.length === 0) throw new RequirementsDocError('REQ_DOC_NOT_FOUND', 404, `${draftPath} does not exist or is empty`);
    }
    if (Buffer.byteLength(text, 'utf8') > REQUIREMENTS_LIMITS.maxBytes) throw new RequirementsDocError('REQ_DOC_TOO_LARGE', 413, 'the requirements document is too large to confirm');
    const sha = requirementsContentSha(text);
    if (sha !== input.expectedContentSha256) throw new RequirementsDocError('REQ_DOC_CHANGED', 409, 'the document changed since you opened it; check it again', { contentSha256: sha });
    const team = hasTeam(ctx);
    if (!team && input.mode === 'review') throw new RequirementsDocError('REQ_CONFIRM_UNAVAILABLE', 409, 'this project has no team version to review against; confirm it directly');
    const access = await assertCanMutate(ctx, gitlab);
    const loaded = await loadVersions(ctx, reqId, view);
    const title = meta?.title || requirementTitleFromDraft(reqId, text);
    const before = statusWith(ctx, reqId, loaded, text, access, title);
    assertNotBehind(before);
    if (before.status === 'confirmed') throw new RequirementsDocError('REQ_DOC_ALREADY_CONFIRMED', 409, `this text is already confirmed as v${before.current}`);
    const pendingSame = before.status === 'in-review' ? before.versions.find((v) => v.version === before.pending) : undefined;
    if (pendingSame && pendingSame.request === input.mode) throw new RequirementsDocError('REQ_DOC_ALREADY_CONFIRMED', 409, `this text is already submitted as v${before.pending}`);
    if (team) {
      const others = await otherChanges(ctx, reqId, gitlab);
      if (others.length > 0 && input.includeOtherChanges !== true) {
        throw new RequirementsDocError('REQ_OTHER_CHANGES', 409, `${others.length} other unpublished change(s) on your work line would go to the team version too`, { otherChanges: others });
      }
    }
    // A pending version is replaced in place (same number); otherwise the next number anyone can see.
    const next = nextRequirementsVersion(before);
    const basedOn = next.replacesPending ? (loaded.versions.get(next.version)?.record.basedOn ?? null) : before.basedOn;
    const rel = requirementsVersionPath(next.version, reqId);
    const feishuVersionMeta = feishuDocRead && feishuBinding
      ? {
          docToken: feishuDocRead.doc.docToken || feishuBinding.docToken,
          revision: feishuDocRead.revision,
          sections: Object.fromEntries(feishuDocRead.sections.map((s) => [s.key, s.fp])),
        }
      : undefined;
    const body = encodeRequirementsVersionFile({
      schema: 1,
      reqId,
      version: next.version,
      contentSha256: sha,
      sections: parseRequirementSections(text),
      basedOn,
      submittedBy: actorRef(ctx.actor),
      submittedAt: now(),
      request: team ? input.mode : 'local',
      openAnnotations: before.openAnnotations,
      ...(input.note && input.note.trim() ? { note: input.note.trim().slice(0, 4000) } : {}),
      ...(feishuVersionMeta ? { feishu: feishuVersionMeta } : {}),
    }, text);
    await deps.writeProjectFile(projectsRoot, ctx.projectId, rel, body, { actor: ctx.actor }, ctx.metadata);
    await deps.recordHistory(ctx, [rel], next.replacesPending ? `Resubmit ${label(reqId)} v${next.version}` : `Confirm ${label(reqId)} v${next.version}`);

    let outcome: RequirementsConfirmResponse['outcome'] = 'confirmed';
    let publish: PublishResult | null = null;
    let publishError: RequirementsConfirmResponse['publishError'];
    if (team && gitlab && ctx.actor && deps.projectHistory) {
      outcome = 'pending';
      try {
        const head = (await deps.projectHistory.list(projectOf(ctx), { actor: ctx.actor, limit: 1 })).current;
        if (!head) throw new RequirementsDocError('REQ_CONFIRM_UNAVAILABLE', 503, 'your work line could not be read');
        publish = await gitlab.publish(ctx.actor, projectOf(ctx), {
          title: reqId === REQUIREMENTS_MAIN_ID ? `Requirements v${next.version}` : `Requirement ${title} v${next.version}`,
          ...(input.note && input.note.trim() ? { note: input.note.trim() } : {}),
          expectedOwnHead: head,
          requireReview: input.mode === 'review',
        });
        outcome = publish.kind === 'merged' ? 'confirmed' : publish.kind === 'nothing_to_publish' ? 'pending' : 'in_review';
      } catch (error) {
        const coded = error as { code?: unknown; message?: unknown };
        publishError = { code: typeof coded.code === 'string' ? coded.code : 'PUBLISH_FAILED', message: typeof coded.message === 'string' ? coded.message : 'publishing failed' };
      }
    }

    const feishuErrors: Array<{ op: 'snapshot' | 'status'; code: string; message: string }> = [];
    const recordFeishuErr = (op: 'snapshot' | 'status', error: unknown) => {
      const coded = error as { code?: unknown; message?: unknown };
      feishuErrors.push({
        op,
        code: typeof coded?.code === 'string' ? coded.code : 'FEISHU_UNAVAILABLE',
        message: typeof coded?.message === 'string' ? coded.message : `Feishu ${op} failed`,
      });
    };

    // Only freeze a Feishu child snapshot & confirmed status once confirmed (never on pending/in_review).
    if (deps.multiUser && feishuBinding && feishu && outcome === 'confirmed') {
      const dateStr = new Date(deps.clock?.() ?? Date.now()).toISOString().slice(0, 10);
      try {
        const snap = await feishu.snapshotDoc({
          doc: feishuBinding.nodeToken || feishuBinding.docToken,
          title: `v${next.version} 已确认 · ${dateStr}`,
          lockedLine: `此版本已锁定 · v${next.version}`,
        });
        const versionEntry = {
          version: next.version,
          nodeToken: snap.node.nodeToken || snap.node.docToken,
          docToken: snap.node.docToken,
          url: snap.node.url ?? null,
        };
        const updatedVersions = [
          ...feishuBinding.versions.filter((v) => v.version !== next.version),
          versionEntry,
        ].sort((a, b) => a.version - b.version);
        const updatedBinding = pickRequirementFeishuBinding({
          ...feishuBinding,
          versions: updatedVersions,
        });
        if (updatedBinding) {
          const baseMeta: RequirementMeta = meta ?? { schema: 1, id: reqId, title, order: 0, createdAt: now() };
          const nextMeta: RequirementMeta = { ...baseMeta, feishu: updatedBinding, updatedAt: now() };
          const metaPath = requirementsMetaPath(reqId);
          await deps.writeProjectFile(projectsRoot, ctx.projectId, metaPath, encodeRequirementMeta(nextMeta), { actor: ctx.actor }, ctx.metadata);
          await deps.recordHistory(ctx, [metaPath], `Record ${label(reqId)} Feishu v${next.version} snapshot`);
        }
      } catch (error) {
        recordFeishuErr('snapshot', error);
      }

      try {
        await feishu.updateStatus({
          doc: feishuBinding.nodeToken || feishuBinding.docToken,
          state: 'confirmed',
          version: next.version,
        });
      } catch (error) {
        recordFeishuErr('status', error);
      }
    }

    const lastFeishuErr = feishuErrors[feishuErrors.length - 1];
    const feishuWarning: RequirementsFeishuWarning | undefined = lastFeishuErr
      ? { code: lastFeishuErr.code, message: lastFeishuErr.message, retryable: true, failedOps: feishuErrors.map((e) => e.op) }
      : undefined;

    emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, version: next.version, outcome, at: Date.now() });
    return {
      version: next.version,
      outcome,
      publish,
      ...(publishError ? { publishError } : {}),
      ...(feishuWarning ? { feishuWarning } : {}),
      status: await status(ctx, access),
    };
  }

  /** Drops a pending version (on the requester's line, not on the team version) — "撤回待确认版本". */
  async function withdraw(ctx: RequirementsDocContext, input: RequirementsWithdrawRequest, gitlab: RequirementsGitLabDeps | null): Promise<RequirementsStatusResponse> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    await assertExists(ctx, reqId);
    const access = await assertCanMutate(ctx, gitlab);
    const loaded = await loadVersions(ctx, reqId);
    const st = statusWith(ctx, reqId, loaded, await readWorking(ctx, reqId), access);
    const v = st.versions.find((x) => x.version === input.version);
    if (!v || v.state !== 'pending' || !loaded.line.has(input.version)) {
      throw new RequirementsDocError('REQ_NOT_PENDING', 409, `v${input.version} is not a pending version on your work line; a confirmed version cannot be withdrawn`);
    }
    const rel = requirementsVersionPath(input.version, reqId);
    await deps.deleteProjectFile(projectsRoot, ctx.projectId, rel, ctx.metadata, { actor: ctx.actor });
    await deps.recordHistory(ctx, [rel], `Withdraw ${label(reqId)} v${input.version}`);
    emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, version: input.version, outcome: 'withdrawn', at: Date.now() });
    return status(ctx, access);
  }

  async function restoreDraft(ctx: RequirementsDocContext, input: RequirementsDraftRequest, gitlab: RequirementsGitLabDeps | null = null): Promise<RequirementsStatusResponse> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const access = await assertCanMutate(ctx, gitlab);
    const [loaded, working, meta] = await Promise.all([loadVersions(ctx, reqId, view), readWorking(ctx, reqId), readMeta(ctx, reqId, view)]);
    const decoded = loaded.versions.get(input.fromVersion);
    if (!decoded || decoded.tampered) throw new RequirementsDocError('REQ_VERSION_NOT_FOUND', 404, `${label(reqId)} version v${input.fromVersion} does not exist`);
    const currentSha = working === null || normalizeRequirementsText(working).length === 0 ? null : requirementsContentSha(working);
    if (input.expectedContentSha256 !== undefined && input.expectedContentSha256 !== currentSha) {
      throw new RequirementsDocError('REQ_DOC_CHANGED', 409, 'the document changed since you opened it; check it again', { contentSha256: currentSha });
    }
    const draftPath = requirementsDraftPath(reqId);
    await deps.writeProjectFile(projectsRoot, ctx.projectId, draftPath, decoded.content, { actor: ctx.actor }, ctx.metadata);
    await deps.recordHistory(ctx, [draftPath], `Start a ${label(reqId)} draft from v${input.fromVersion}`);
    emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, at: Date.now() });
    return withMetaStatus(statusWith(ctx, reqId, loaded, decoded.content, access, meta?.title || requirementTitleFromDraft(reqId, decoded.content)), meta);
  }

  // ------------------------------------------------------- the list ----

  type ListedFile = Awaited<ReturnType<RequirementsDocServiceDeps['listFiles']>>[number];

  /** Every page with a readable `designedFrom`, by file. */
  function linkedPages(files: readonly ListedFile[]): Array<{ file: string; links: Record<string, PageRequirementSource> }> {
    const out: Array<{ file: string; links: Record<string, PageRequirementSource> }> = [];
    for (const file of files) {
      if (file.type === 'dir' || !/\.html?$/i.test(file.name)) continue;
      const record = readPageDesignedFrom(file.artifactManifest?.metadata?.designedFrom);
      if (record) out.push({ file: file.name, links: record.requirements });
    }
    return out.sort((a, b) => a.file.localeCompare(b.file));
  }

  /** Everything one requirement's summary, links and digest need, read once per request. */
  interface ReqInfo {
    reqId: string;
    loaded: LoadedVersions;
    working: string | null;
    meta: RequirementMeta | null;
    st: RequirementsStatusResponse;
    latest: { version: number; sections: RequirementsSection[] } | null;
    onLine: boolean;
  }

  /** Reads requirements in parallel, sharing one team view. `facts`: see `loadVersions`. */
  async function reqInfos(ctx: RequirementsDocContext, view: TeamView | null, ids: Iterable<string>, opts: { facts: 'all' | 'current' | 'none'; access?: RequirementsAccess; onLine?: Set<string> }): Promise<Map<string, ReqInfo>> {
    const onLine = opts.onLine ?? await lineIds(ctx);
    const unique = [...new Set(ids)].filter(isValidRequirementId);
    const infos = await Promise.all(unique.map(async (reqId): Promise<ReqInfo> => {
      const [loaded, working, meta] = await Promise.all([loadVersions(ctx, reqId, view, { facts: opts.facts }), readWorking(ctx, reqId), readMeta(ctx, reqId, view)]);
      const st = withMetaStatus(statusWith(ctx, reqId, loaded, working, opts.access, meta?.title || requirementTitleFromDraft(reqId, working)), meta);
      const latest = st.current !== null ? { version: st.current, sections: loaded.versions.get(st.current)!.record.sections } : null;
      return { reqId, loaded, working, meta, st, latest, onLine: onLine.has(reqId) };
    }));
    return new Map(infos.map((info) => [info.reqId, info]));
  }

  /** Every requirement id that exists on the line or the team version. */
  async function allIds(ctx: RequirementsDocContext, view: TeamView | null): Promise<{ ids: Set<string>; onLine: Set<string> }> {
    const onLine = await lineIds(ctx);
    return { ids: new Set([...onLine, ...teamIds(view)]), onLine };
  }

  /** One page × one requirement, with the requirement's title and archived flag; an unknown id says so. */
  function linkFor(file: string, source: PageRequirementSource, infos: Map<string, ReqInfo>): RequirementsPageLink {
    const info = infos.get(source.reqId);
    if (!info) return unknownRequirementPageLink(file, source);
    return requirementsPageLink(file, source, info.latest, { title: info.st.title, archived: info.meta?.archived === true });
  }

  /** The worst state across a page's links to requirements that are not archived. */
  function pageState(links: readonly RequirementsPageLink[]): RequirementsPageLinkState {
    return worstPageLinkState(links.filter((l) => !l.archived).map((l) => l.state));
  }

  /** The time git last recorded a change to `rel` on the requester's line (null without history). */
  async function lastCommitAt(ctx: RequirementsDocContext, rel: string, oldest = false): Promise<number | null> {
    if (!deps.projectHistory) return null;
    try {
      const h = await deps.projectHistory.fileHistory(projectOf(ctx), rel, { actor: ctx.actor, limit: oldest ? 200 : 1 });
      const entry = oldest ? h.versions[h.versions.length - 1] : h.versions[0];
      return entry ? Number(entry.createdAt) : null;
    } catch {
      return null;
    }
  }

  /**
   * Times from git and the metadata, never a file mtime. `createdAt`: the
   * metadata's, else (a legacy `main`) the earliest of its first version's
   * submission and the oldest commit of its draft. `updatedAt`: the newest of
   * the draft's last commit, the newest version's submission and the last
   * metadata change.
   */
  async function timesOf(ctx: RequirementsDocContext, info: ReqInfo): Promise<{ createdAt: string | null; updatedAt: string | null }> {
    const submitted = info.st.versions.map((v) => Date.parse(v.submittedAt)).filter(Number.isFinite);
    const draftPath = requirementsDraftPath(info.reqId);
    const [draftLast, draftFirst] = await Promise.all([lastCommitAt(ctx, draftPath), info.meta ? Promise.resolve(null) : lastCommitAt(ctx, draftPath, true)]);
    const metaStamps = [info.meta?.updatedAt, info.meta?.createdAt].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
    const updated = [...submitted, ...metaStamps, ...(draftLast !== null ? [draftLast] : [])];
    const created = info.meta?.createdAt ?? (() => {
      const candidates = [...submitted, ...(draftFirst !== null ? [draftFirst] : [])];
      return candidates.length > 0 ? new Date(Math.min(...candidates)).toISOString() : null;
    })();
    return { createdAt: created, updatedAt: updated.length > 0 ? new Date(Math.max(...updated)).toISOString() : null };
  }

  async function summaryOf(ctx: RequirementsDocContext, info: ReqInfo, linked: ReadonlyArray<{ file: string; links: Record<string, PageRequirementSource> }>, infos: Map<string, ReqInfo>): Promise<RequirementSummary> {
    const { st, meta } = info;
    const archived = meta?.archived === true;
    const links = linked.flatMap((p) => (p.links[info.reqId] ? [linkFor(p.file, p.links[info.reqId]!, infos)] : []));
    const current = st.current !== null ? st.versions.find((v) => v.version === st.current) : undefined;
    const times = await timesOf(ctx, info);
    const groupId = meta?.groupId ?? meta?.group;
    return {
      id: info.reqId,
      title: st.title,
      group: meta?.group ?? null,
      order: meta?.order ?? 0,
      archived,
      createdAt: times.createdAt,
      draftPath: st.path,
      status: st.status,
      current: st.current,
      pending: st.pending,
      hasDraftChanges: st.status === 'draft',
      teamAhead: st.teamAhead,
      openAnnotations: st.openAnnotations,
      updatedAt: times.updatedAt,
      lastConfirmed: current?.confirmed ? { version: current.version, at: current.confirmed.at, by: current.confirmed.by } : null,
      ...(current?.confirmed ? { confirmedDigest: current.contentSha256 } : {}),
      linkedPages: links.length,
      // An archived requirement asks for no update.
      pagesNeedingUpdate: archived ? 0 : links.filter((l) => l.state === 'stale').length,
      onLine: info.onLine,
      contentSha256: st.contentSha256,
      ...(meta?.feishu ? { feishu: meta.feishu } : {}),
      ...(meta?.titleI18n ? { titleI18n: meta.titleI18n } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(meta?.sections !== undefined ? { draftSections: meta.sections } : {}),
      ...(meta?.draftPrototypeData !== undefined ? { draftPrototypeData: meta.draftPrototypeData } : {}),
      ...(meta?.feishuDoc !== undefined ? { feishuDoc: meta.feishuDoc } : {}),
    };
  }

  async function list(ctx: RequirementsDocContext, access?: RequirementsAccess): Promise<RequirementsListResponse> {
    const [view, files] = await Promise.all([teamView(ctx), deps.listFiles(ctx).catch(() => [])]);
    const { ids, onLine } = await allIds(ctx, view);
    const infos = await reqInfos(ctx, view, ids, { facts: 'current', ...(access !== undefined ? { access } : {}), onLine });
    const linked = linkedPages(files);
    const requirements = await Promise.all([...infos.values()].map((info) => summaryOf(ctx, info, linked, infos)));
    return {
      requirements: requirements.sort(compareRequirements),
      team: view !== null,
      permissions: requirementsPermissions(view !== null, access),
    };
  }

  /** One requirement's summary — reads only that requirement (plus the page listing). */
  async function summary(ctx: RequirementsDocContext, reqId: string): Promise<RequirementSummary> {
    const [view, files] = await Promise.all([teamView(ctx), deps.listFiles(ctx).catch(() => [])]);
    const infos = await reqInfos(ctx, view, [reqId], { facts: 'current' });
    const info = infos.get(reqId);
    if (!info || !(info.onLine || teamIds(view).has(reqId))) throw new RequirementsDocError('REQ_NOT_FOUND', 404, `requirement ${reqId} does not exist`);
    return summaryOf(ctx, info, linkedPages(files), infos);
  }

  /**
   * A cheap per-project digest for the department overview: requirements in
   * review, requirements with pages needing an update, and those pages. No
   * "who confirmed" lookups and no times; cached briefly per requester and
   * dropped on every requirements change made through this service.
   */
  const digestCache = new Map<string, { at: number; value: RequirementsProjectDigest }>();
  const DIGEST_TTL_MS = 15_000;
  const DIGEST_MAX_ENTRIES = 2_000;
  function forgetDigest(projectId: string): void {
    for (const key of digestCache.keys()) if (key.startsWith(`${projectId}\u0000`)) digestCache.delete(key);
  }

  async function digest(ctx: RequirementsDocContext): Promise<RequirementsProjectDigest> {
    const key = `${ctx.projectId}\u0000${ctx.actor?.hubUserId ?? 'local'}`;
    const hit = digestCache.get(key);
    if (hit && Date.now() - hit.at < DIGEST_TTL_MS) return hit.value;
    const [view, files] = await Promise.all([teamView(ctx), deps.listFiles(ctx).catch(() => [])]);
    const { ids, onLine } = await allIds(ctx, view);
    const infos = await reqInfos(ctx, view, ids, { facts: 'none', onLine });
    const linked = linkedPages(files);
    const staleReqs = new Set<string>();
    let stalePages = 0;
    for (const page of linked) {
      const links = Object.values(page.links).map((source) => linkFor(page.file, source, infos)).filter((l) => !l.archived);
      const stale = links.filter((l) => l.state === 'stale');
      if (stale.length > 0) stalePages += 1;
      for (const l of stale) staleReqs.add(l.reqId);
    }
    const active = [...infos.values()].filter((i) => i.meta?.archived !== true);
    const value: RequirementsProjectDigest = {
      requirements: active.length,
      inReview: active.filter((i) => i.st.pending !== null).length,
      requirementsWithStalePages: staleReqs.size,
      stalePages,
    };
    digestCache.set(key, { at: Date.now(), value });
    // Bounded: drop the oldest entries beyond the cap (Map keeps insertion order).
    while (digestCache.size > DIGEST_MAX_ENTRIES) digestCache.delete(digestCache.keys().next().value!);
    return value;
  }

  function cleanTitle(value: unknown): string {
    const title = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
    if (!title || title.length > REQUIREMENTS_LIMITS.maxTitleChars) throw new RequirementsDocError('BAD_REQUEST', 400, `title must be 1–${REQUIREMENTS_LIMITS.maxTitleChars} characters`);
    return title;
  }

  function cleanGroup(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const group = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : null;
    if (group === null || group.length > REQUIREMENTS_LIMITS.maxGroupChars) throw new RequirementsDocError('BAD_REQUEST', 400, `group must be at most ${REQUIREMENTS_LIMITS.maxGroupChars} characters`);
    return group || undefined;
  }

  function cleanOrder(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e9) throw new RequirementsDocError('BAD_REQUEST', 400, 'order must be a number');
    return value;
  }

  function cleanTitleI18n(value: unknown): LocalizedTextDto | undefined {
    if (value === undefined) return undefined;
    if (!isLocalizedTextDto(value)) throw new RequirementsDocError('BAD_REQUEST', 400, 'titleI18n must be { zh, en } strings');
    const zh = value.zh.trim().slice(0, REQUIREMENTS_LIMITS.maxTitleChars);
    const en = value.en.trim().slice(0, REQUIREMENTS_LIMITS.maxTitleChars);
    return { zh, en };
  }

  function cleanGroupId(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') throw new RequirementsDocError('BAD_REQUEST', 400, 'groupId must be a string or null');
    const trimmed = value.trim();
    if (trimmed.length > REQUIREMENTS_LIMITS.maxGroupChars) throw new RequirementsDocError('BAD_REQUEST', 400, `groupId must be at most ${REQUIREMENTS_LIMITS.maxGroupChars} characters`);
    return trimmed || null;
  }

  function cleanSections(value: unknown): WorkbenchRequirementSectionDto[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > REQUIREMENTS_LIMITS.maxSections || !value.every(isWorkbenchRequirementSectionDto)) {
      throw new RequirementsDocError('BAD_REQUEST', 400, 'sections must be an array of valid workbench sections');
    }
    return value;
  }

  function cleanDraftPrototypeData(value: unknown): Record<string, Record<string, unknown>> | undefined {
    if (value === undefined) return undefined;
    if (!isDraftPrototypeData(value)) throw new RequirementsDocError('BAD_REQUEST', 400, 'draftPrototypeData must be a map of screen records');
    return value;
  }

  function cleanFeishuDoc(value: unknown): RequirementFeishuDocMetaDto | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (!isRequirementFeishuDocMetaDto(value)) throw new RequirementsDocError('BAD_REQUEST', 400, 'feishuDoc must be valid Feishu doc metadata or null');
    return value;
  }

  function cleanExpectedSha(value: unknown): string | null | undefined {
    if (value === undefined || value === null) return value;
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
      throw new RequirementsDocError('BAD_REQUEST', 400, 'expectedContentSha256 must be a 64-character hex sha256 or null');
    }
    return value;
  }

  function draftShaOf(working: string | null): string | null {
    if (working === null) return null;
    const normalized = normalizeRequirementsText(working);
    return normalized.length === 0 ? null : requirementsContentSha(normalized);
  }

  function normalizeDraftForWrite(content: string): string {
    const normalized = normalizeRequirementsText(content);
    if (Buffer.byteLength(normalized, 'utf8') > REQUIREMENTS_LIMITS.maxBytes) {
      throw new RequirementsDocError('REQ_DOC_TOO_LARGE', 413, 'the requirements document is too large');
    }
    return normalized;
  }

  /** A new requirement: its metadata, and the first draft when given. Needs only write access (like editing a draft). */
  async function create(ctx: RequirementsDocContext, input: RequirementsCreateRequest, feishuIntakeId?: string): Promise<RequirementSummary> {
    await ctx.assertAuthorized?.();
    const title = cleanTitle(input.title);
    const group = cleanGroup(input.group);
    const order = cleanOrder(input.order);
    const titleI18n = cleanTitleI18n(input.titleI18n);
    const groupId = cleanGroupId(input.groupId);
    const sections = cleanSections(input.sections);
    const draftPrototypeData = cleanDraftPrototypeData(input.draftPrototypeData);
    const feishuDoc = cleanFeishuDoc(input.feishuDoc);
    const content = input.content === undefined ? null : typeof input.content === 'string' ? input.content : (() => { throw new RequirementsDocError('BAD_REQUEST', 400, 'content must be a string'); })();
    if (content !== null && Buffer.byteLength(content, 'utf8') > REQUIREMENTS_LIMITS.maxBytes) throw new RequirementsDocError('REQ_DOC_TOO_LARGE', 413, 'the requirements document is too large');
    const view = await teamView(ctx);
    const taken = new Set([...(await lineIds(ctx)), ...teamIds(view)]);
    let reqId: string;
    let resumedMeta: RequirementMeta | null = null;
    if (input.id !== undefined) {
      if (!isValidRequirementId(input.id) || input.id === REQUIREMENTS_MAIN_ID) throw new RequirementsDocError('REQ_INVALID_ID', 400, 'id must be 1–40 lowercase letters, digits and single hyphens, not a reserved word, `main` or `v<n>`');
      reqId = input.id;
      if (taken.has(reqId)) {
        if (feishuIntakeId) {
          const existing = await readLineText(ctx, requirementsMetaPath(reqId));
          const meta = existing === null ? null : decodeRequirementMeta(existing, reqId);
          if (meta?.feishuIntakeId === feishuIntakeId) resumedMeta = meta;
        }
        if (!resumedMeta) throw new RequirementsDocError('REQ_EXISTS', 409, `requirement ${reqId} already exists`);
      }
    } else {
      // A random suffix on every minted id: two people creating requirements on their own work lines
      // never see each other's ids until they publish, so "first free" would hand both the same id.
      // Publish, update-from-team and the clash resolver still refuse a collision (`REQ_ID_COLLISION`).
      const readable = requirementIdFromTitle(title);
      do { reqId = requirementIdWithSuffix(readable, randomBytes(5).toString('hex').slice(0, 6)); } while (taken.has(reqId) || !isValidRequirementId(reqId));
    }
    let nextOrder = resumedMeta?.order ?? order;
    if (nextOrder === undefined) {
      const metas = await Promise.all([...taken].filter(isValidRequirementId).map((id) => readMeta(ctx, id, view)));
      nextOrder = Math.max(0, ...metas.map((m) => m?.order ?? 0)) + 1;
    }
    const effectiveGroup = groupId === null ? undefined : group ?? groupId;
    const meta: RequirementMeta = resumedMeta ?? {
      schema: 1,
      id: reqId,
      title,
      ...(effectiveGroup ? { group: effectiveGroup } : {}),
      order: nextOrder,
      createdAt: now(),
      ...(titleI18n ? { titleI18n } : {}),
      ...(typeof groupId === 'string' ? { groupId } : {}),
      ...(sections !== undefined ? { sections } : {}),
      ...(draftPrototypeData !== undefined ? { draftPrototypeData } : {}),
      ...(feishuDoc ? { feishuDoc } : {}),
      ...(feishuIntakeId ? { feishuIntakeId } : {}),
    };
    const initialDraft = content !== null
      ? normalizeDraftForWrite(content)
      : sections && sections.length > 0
        ? normalizeDraftForWrite(renderWorkbenchSectionsToMarkdown(title, sections))
        : '';
    const metaPath = requirementsMetaPath(reqId);
    const draftPath = requirementsDraftPath(reqId);
    const existingDraft = resumedMeta ? await readLineText(ctx, draftPath) : null;
    if (resumedMeta?.archived) return summary(ctx, reqId);
    if (feishuIntakeId) await ctx.assertAuthorized?.();
    if (!resumedMeta) {
      await deps.writeProjectFile(projectsRoot, ctx.projectId, metaPath, encodeRequirementMeta(meta), { actor: ctx.actor }, ctx.metadata);
    }
    const paths = [metaPath];
    if (initialDraft.length > 0) {
      if (existingDraft === null) {
        await deps.writeProjectFile(projectsRoot, ctx.projectId, draftPath, initialDraft, { actor: ctx.actor }, ctx.metadata);
      }
      paths.push(draftPath);
    }
    // The draft exists at this point. Give a transient GitLab lease burst time
    // to settle during history recording and readback without writing it again.
    const retryDeadline = Date.now() + 10_000;
    let recorded = false;
    for (;;) {
      try {
        if (!recorded) {
          await deps.recordHistory(ctx, paths, `Create requirement ${meta.title}`);
          recorded = true;
          emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, outcome: 'created', at: Date.now() });
        }
        return await summary(ctx, reqId);
      } catch (error) {
        const lease = error as { code?: string; status?: number; details?: { retryAfterSec?: number } } | null;
        const seconds = lease?.details?.retryAfterSec;
        if (lease?.code !== 'GITLAB_LEASE_RATE_LIMITED' || lease.status !== 429 || typeof seconds !== 'number'
          || !Number.isSafeInteger(seconds) || seconds <= 0 || Date.now() + seconds * 1000 > retryDeadline) throw error;
        await delay(seconds * 1000);
      }
    }
  }

  /** A Hub receipt determines the requirement id. A retry can finish a partial write or acknowledge an existing draft. */
  async function createFeishuIntakeDraft(ctx: RequirementsDocContext, input: { id: string; text: string }): Promise<RequirementSummary> {
    const text = normalizeRequirementsText(input.text.replace(/\u0000/gu, '')).trim();
    if (!/^[0-9a-f]{64}$/u.test(input.id) || !text) throw new RequirementsDocError('BAD_REQUEST', 400, 'invalid Feishu intake receipt');
    const title = text.split('\n', 1)[0]!.slice(0, REQUIREMENTS_LIMITS.maxTitleChars).trim();
    return create(ctx, {
      id: `feishu-${input.id.slice(0, 32)}`,
      title,
      sections: [{
        id: 'feishu-message', key: 'notes',
        title: { zh: '飞书群消息', en: 'Feishu group message' },
        body: { zh: text, en: text },
      }],
    }, input.id);
  }

  /** Rename, regroup, reorder, archive / unarchive, or update rich metadata/draft. The id never changes; nothing is deleted. */
  async function update(ctx: RequirementsDocContext, input: RequirementsUpdateRequest): Promise<RequirementSummary> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    if (!(await exists(ctx, reqId, view))) throw new RequirementsDocError('REQ_NOT_FOUND', 404, `requirement ${reqId} does not exist`);
    const title = input.title === undefined ? undefined : cleanTitle(input.title);
    const order = cleanOrder(input.order);
    if (input.archived !== undefined && typeof input.archived !== 'boolean') throw new RequirementsDocError('BAD_REQUEST', 400, 'archived must be a boolean');
    const titleI18n = cleanTitleI18n(input.titleI18n);
    const groupId = cleanGroupId(input.groupId);
    const sections = cleanSections(input.sections);
    const draftPrototypeData = cleanDraftPrototypeData(input.draftPrototypeData);
    const feishuDoc = cleanFeishuDoc(input.feishuDoc);
    const expectedSha = cleanExpectedSha(input.expectedContentSha256);
    const content = input.content === undefined
      ? undefined
      : typeof input.content === 'string'
        ? input.content
        : (() => { throw new RequirementsDocError('BAD_REQUEST', 400, 'content must be a string'); })();
    const working = await readWorking(ctx, reqId);
    if (expectedSha !== undefined) {
      const currentSha = draftShaOf(working);
      if (expectedSha !== currentSha) {
        throw new RequirementsDocError('REQ_DOC_CHANGED', 409, 'the document changed since you opened it; check it again', { contentSha256: currentSha });
      }
    }
    const existing = await readMeta(ctx, reqId, view);
    const base: RequirementMeta = existing ?? { schema: 1, id: reqId, title: requirementTitleFromDraft(reqId, working), order: 0, createdAt: now() };
    const next: RequirementMeta = { ...base, ...(title !== undefined ? { title } : {}), ...(order !== undefined ? { order } : {}) };
    if (input.group !== undefined) {
      const group = cleanGroup(input.group);
      if (group) next.group = group; else delete next.group;
    }
    if (input.archived === true) next.archived = true;
    if (input.archived === false) delete next.archived;
    if (titleI18n !== undefined) next.titleI18n = titleI18n;
    if (groupId === null) {
      delete next.groupId;
      delete next.group;
    } else if (groupId !== undefined) {
      next.groupId = groupId;
    }
    if (sections !== undefined) next.sections = sections;
    if (draftPrototypeData !== undefined) next.draftPrototypeData = draftPrototypeData;
    if (feishuDoc !== undefined) {
      if (feishuDoc) next.feishuDoc = feishuDoc; else delete next.feishuDoc;
    }
    next.updatedAt = now();
    const nextDraft = content !== undefined
      ? normalizeDraftForWrite(content)
      : sections !== undefined && sections.length > 0
        ? normalizeDraftForWrite(renderWorkbenchSectionsToMarkdown(next.title, sections))
        : undefined;
    const metaPath = requirementsMetaPath(reqId);
    await deps.writeProjectFile(projectsRoot, ctx.projectId, metaPath, encodeRequirementMeta(next), { actor: ctx.actor }, ctx.metadata);
    const paths = [metaPath];
    if (nextDraft !== undefined) {
      const draftPath = requirementsDraftPath(reqId);
      await deps.writeProjectFile(projectsRoot, ctx.projectId, draftPath, nextDraft, { actor: ctx.actor }, ctx.metadata);
      paths.push(draftPath);
    }
    const what = input.archived === true ? 'Archive' : input.archived === false ? 'Restore' : 'Update';
    await deps.recordHistory(ctx, paths, `${what} requirement ${next.title}`);
    emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, outcome: 'updated', at: Date.now() });
    return summary(ctx, reqId);
  }

  /** Saves rich draft markdown and/or structured metadata (`PUT /api/projects/:id/requirements/:reqId/draft`), enforcing optimistic SHA-256 concurrency when requested. */
  async function saveDraft(ctx: RequirementsDocContext, input: RequirementsDraftSaveRequest, access?: RequirementsAccess): Promise<RequirementsStatusResponse> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const titleI18n = cleanTitleI18n(input.titleI18n);
    const groupId = cleanGroupId(input.groupId);
    const sections = cleanSections(input.sections);
    const draftPrototypeData = cleanDraftPrototypeData(input.draftPrototypeData);
    const feishuDoc = cleanFeishuDoc(input.feishuDoc);
    const expectedSha = cleanExpectedSha(input.expectedContentSha256);
    const content = input.content === undefined
      ? undefined
      : typeof input.content === 'string'
        ? input.content
        : (() => { throw new RequirementsDocError('BAD_REQUEST', 400, 'content must be a string'); })();
    const working = await readWorking(ctx, reqId);
    const currentSha = draftShaOf(working);
    if (expectedSha !== undefined && expectedSha !== currentSha) {
      throw new RequirementsDocError('REQ_DOC_CHANGED', 409, 'the document changed since you opened it; check it again', { contentSha256: currentSha });
    }
    const existing = await readMeta(ctx, reqId, view);
    const effectiveTitle = titleI18n?.zh || titleI18n?.en || existing?.title || requirementTitleFromDraft(reqId, working);
    const nextDraft = content !== undefined
      ? normalizeDraftForWrite(content)
      : sections !== undefined
        ? normalizeDraftForWrite(renderWorkbenchSectionsToMarkdown(effectiveTitle, sections))
        : undefined;
    const hasMetaUpdates =
      titleI18n !== undefined
      || groupId !== undefined
      || sections !== undefined
      || draftPrototypeData !== undefined
      || feishuDoc !== undefined;
    const paths: string[] = [];
    if (hasMetaUpdates) {
      const base: RequirementMeta = existing ?? { schema: 1, id: reqId, title: effectiveTitle, order: 0, createdAt: now() };
      const next: RequirementMeta = { ...base };
      if (titleI18n !== undefined) {
        next.titleI18n = titleI18n;
        if (!existing?.title && (titleI18n.zh || titleI18n.en)) {
          next.title = (titleI18n.zh || titleI18n.en).slice(0, REQUIREMENTS_LIMITS.maxTitleChars);
        }
      }
      if (groupId === null) {
        delete next.groupId;
        delete next.group;
      } else if (groupId !== undefined) {
        next.groupId = groupId;
      }
      if (sections !== undefined) next.sections = sections;
      if (draftPrototypeData !== undefined) next.draftPrototypeData = draftPrototypeData;
      if (feishuDoc !== undefined) {
        if (feishuDoc) next.feishuDoc = feishuDoc; else delete next.feishuDoc;
      }
      next.updatedAt = now();
      const metaPath = requirementsMetaPath(reqId);
      await deps.writeProjectFile(projectsRoot, ctx.projectId, metaPath, encodeRequirementMeta(next), { actor: ctx.actor }, ctx.metadata);
      paths.push(metaPath);
    }
    if (nextDraft !== undefined) {
      const draftPath = requirementsDraftPath(reqId);
      await deps.writeProjectFile(projectsRoot, ctx.projectId, draftPath, nextDraft, { actor: ctx.actor }, ctx.metadata);
      paths.push(draftPath);
    }
    if (paths.length > 0) {
      await deps.recordHistory(ctx, paths, `Update ${label(reqId)} draft`);
    }
    emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, outcome: 'updated', at: Date.now() });
    return status(ctx, access);
  }

  // ---------------------------------------------------------- re-id ----

  /** Work lines with a renumbering in progress (`projectId` + requester); runs there wait. */
  const renumbering = new Set<string>();
  /** At most this many files are moved by one renumbering (a requirement directory is small). */
  const REID_MAX_FILES = 2_000;

  /** Every file below `docs/requirements/<reqId>/` on the requester's line (relative paths, any depth). */
  async function lineDirFiles(ctx: RequirementsDocContext, reqId: string): Promise<string[]> {
    const base = requirementsDirPath(reqId);
    const root = projectDir(ctx);
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
      try { entries = await fs.readdir(path.join(root, ...rel.split('/')), { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const child = `${rel}/${entry.name}`;
        if (entry.isFile()) {
          out.push(child);
          if (out.length > REID_MAX_FILES) throw new RequirementsDocError('REQ_REID_REFUSED', 413, `${reqId} holds more than ${REID_MAX_FILES} files; move the extra files out of ${base}/ first`);
        } else if (entry.isDirectory()) await walk(child);
      }
    };
    await walk(base);
    return out.sort();
  }

  async function readLineBuffer(ctx: RequirementsDocContext, rel: string): Promise<Buffer | null> {
    try { return (await deps.readProjectFile(projectsRoot, ctx.projectId, rel, ctx.metadata, { actor: ctx.actor })).buffer; } catch { return null; }
  }

  /** Every source file of an interrupted renumbering is already in the target (versions: same number and text). */
  async function sourceAlreadyCopied(ctx: RequirementsDocContext, fromId: string, toId: string, files: readonly string[]): Promise<boolean> {
    const fromDir = `${requirementsDirPath(fromId)}/`;
    const toDir = `${requirementsDirPath(toId)}/`;
    for (const rel of files) {
      const target = `${toDir}${rel.slice(fromDir.length)}`;
      const [a, b] = await Promise.all([readLineBuffer(ctx, rel), readLineBuffer(ctx, target)]);
      if (!a || !b) return false;
      const parsed = parseRequirementsPath(rel);
      if (parsed?.kind === 'version') {
        const left = decodeRequirementsVersionFile(a.toString('utf8'), parsed.version, fromId);
        const right = decodeRequirementsVersionFile(b.toString('utf8'), parsed.version, toId);
        if (!left || !right || left.record.contentSha256 !== right.record.contentSha256) return false;
      } else if (!a.equals(b)) return false;
    }
    return true;
  }

  /** Requirements on the line that a renumbering moved away from `reqId` (their metadata names it). */
  async function renumberedFrom(ctx: RequirementsDocContext, reqId: string): Promise<RequirementMeta[]> {
    const out: RequirementMeta[] = [];
    for (const id of await lineIds(ctx)) {
      if (id === reqId) continue;
      const text = await readLineText(ctx, requirementsMetaPath(id)).catch(() => null);
      const meta = text === null ? null : decodeRequirementMeta(text, id);
      if (meta?.renumberedFrom === reqId) out.push(meta);
    }
    return out;
  }

  /** When a renumbering away from `reqId` happened (ms), by the requirement it produced. */
  function renumberedAtOf(meta: RequirementMeta): number {
    const at = Date.parse(meta.renumberedAt ?? meta.updatedAt ?? '');
    return Number.isFinite(at) ? at : 0;
  }

  /**
   * The requirement a run or request names, after renumberings.
   *
   * - The id names no requirement: the one renumbered away from it on the
   *   requester's line (a retry or an old conversation), else null.
   * - The id names a requirement (e.g. the team's, taken in after a
   *   collision) and the request belongs to a conversation that started
   *   BEFORE the renumbering (`since`): that conversation meant the
   *   requester's own requirement, so it resolves to the renumbered one.
   *   A conversation started afterwards means the id as it is now.
   */
  async function resolveRequirementId(ctx: RequirementsDocContext, reqId: string, opts: { since?: number | null } = {}): Promise<string | null> {
    if (!isValidRequirementId(reqId)) return null;
    const moved = reqId === REQUIREMENTS_MAIN_ID ? [] : await renumberedFrom(ctx, reqId);
    if (!(await exists(ctx, reqId))) return moved.length === 1 ? moved[0]!.id : null;
    const since = opts.since;
    if (typeof since === 'number' && Number.isFinite(since)) {
      const later = moved.filter((m) => renumberedAtOf(m) > since);
      // Only when the requirement now under the old id already existed when the renumbering happened
      // (the one it collided with, taken in): a requirement created under that id afterwards is a new
      // one, and an old conversation naming the id does not mean it.
      const current = await readMeta(ctx, reqId, await teamView(ctx));
      const currentCreated = current ? Date.parse(current.createdAt) : NaN;
      if (later.length === 1 && Number.isFinite(currentCreated) && currentCreated <= renumberedAtOf(later[0]!)) return later[0]!.id;
    }
    return reqId;
  }

  /**
   * For a run of a conversation that started at `since`: old id → new id for
   * every renumbering on the requester's line made after it. A run whose frozen
   * prompt still names the old directory has its writes there moved to the new
   * one at run end instead of silently dropped.
   */
  async function relocations(ctx: RequirementsDocContext, since: number | null): Promise<Map<string, RequirementRelocation>> {
    const out = new Map<string, RequirementRelocation>();
    if (since === null || !Number.isFinite(since)) return out;
    for (const id of await lineIds(ctx)) {
      const text = await readLineText(ctx, requirementsMetaPath(id)).catch(() => null);
      const meta = text === null ? null : decodeRequirementMeta(text, id);
      if (!meta?.renumberedFrom || renumberedAtOf(meta) <= since) continue;
      // The old id names a real requirement again (the team's, taken in, or a new one): its writes are its own.
      if (await exists(ctx, meta.renumberedFrom)) continue;
      out.set(meta.renumberedFrom, { to: id, draftSha256: meta.renumberedDraftSha256 ?? null });
    }
    return out;
  }

  /**
   * Ids a run must not bring back on the requester's line: renumbered away
   * from, and not (again) a requirement on the line — the team's requirement
   * under the same id, once taken in, is a requirement again and may be edited.
   */
  async function retiredIds(ctx: RequirementsDocContext): Promise<Set<string>> {
    const ids = await lineIds(ctx);
    const out = new Set<string>();
    for (const id of ids) {
      const text = await readLineText(ctx, requirementsMetaPath(id)).catch(() => null);
      const from = text === null ? undefined : decodeRequirementMeta(text, id)?.renumberedFrom;
      if (from && (await readLineText(ctx, requirementsMetaPath(from))) === null) out.add(from);
    }
    return out;
  }

  /**
   * "改号": moves the requester's requirement `<reqId>` to a new id on their
   * own line — the way out of `REQ_ID_COLLISION`. Draft, metadata, every
   * other file of the directory (any depth) and the line's unpublished
   * version files move (records name the new id; text, hashes, numbers and
   * submitters are unchanged); page links designed from this requirement's
   * text are remapped; unresolved annotations on the moved files follow them.
   * The new metadata records `renumberedFrom`, so a renumbering that stopped
   * half-way resumes into the SAME new id when run again, and requests or
   * prompts that still name the old id resolve to the new one.
   *
   * A version waiting in review (an open review on the requester's line) is
   * still on the line only, so it moves too: the open review is updated by the
   * next publish of the line (GitLab may reset its approvals) and from then on
   * shows the new id.
   *
   * Refused for `main`; while a run of the requester is in progress in the
   * project (it could write the old directory back); for a requirement any of
   * whose versions is already on the team version; for one taken in from the
   * team (its record has the team's `createdAt`); and, on a project without a
   * team version, once it has versions. If writing the new files fails, the
   * ones already written are removed again.
   */
  async function reid(ctx: RequirementsDocContext, input: RequirementsReidRequest = {}): Promise<RequirementsReidResponse> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    if (reqId === REQUIREMENTS_MAIN_ID) throw new RequirementsDocError('REQ_INVALID_ID', 400, 'requirement main keeps its id');
    // Runs of this project's line wait while a renumbering moves files (`isRenumbering`), and a run already
    // in progress refuses it — checked again after the lock is taken, so a run that slipped in is seen.
    const lockKey = workLineKey(ctx);
    if (renumbering.has(lockKey)) throw new RequirementsDocError('REQ_REID_REFUSED', 409, 'another renumbering of this work is in progress', { reason: 'busy' });
    renumbering.add(lockKey);
    try {
      return await reidLocked(ctx, reqId, input);
    } finally {
      renumbering.delete(lockKey);
    }
  }

  async function reidLocked(ctx: RequirementsDocContext, reqId: string, input: RequirementsReidRequest): Promise<RequirementsReidResponse> {
    const assertNoRun = () => {
      if (deps.hasActiveRun?.(ctx.projectId, ctx.actor)) throw new RequirementsDocError('REQ_REID_REFUSED', 409, 'wait for the running task to finish before renumbering a requirement', { reason: 'run' });
    };
    assertNoRun();
    const view = await teamView(ctx);
    const onLine = await lineIds(ctx);
    const mine = await readLineVersions(ctx, reqId);
    const myMetaText = onLine.has(reqId) ? await readLineText(ctx, requirementsMetaPath(reqId)) : null;
    const myMeta = myMetaText === null ? null : decodeRequirementMeta(myMetaText, reqId);
    // A renumbering that stopped half-way continues into the id it had chosen — only when the source
    // is the requirement that was being moved (its record, if any, has the same creation time) and the
    // target is still marked in progress. A finished renumbering is never "resumed": the same id
    // later names another requirement (e.g. the team's, taken in) and is checked like any other.
    const candidates = (await renumberedFrom(ctx, reqId)).filter((m) => m.renumbering === true && onLine.has(m.id) && (myMeta === null || myMeta.createdAt === m.createdAt));
    const files = onLine.has(reqId) ? await lineDirFiles(ctx, reqId) : [];
    let resumeInto = candidates.length === 1 ? candidates[0]! : null;
    // Without a record on the source there is no creation time to compare: every file still there
    // must already be in the target, byte for byte (a version file: the same number and text).
    if (resumeInto && myMeta === null && !(await sourceAlreadyCopied(ctx, reqId, resumeInto.id, files))) resumeInto = null;
    if (!onLine.has(reqId) && !resumeInto) throw new RequirementsDocError('REQ_NOT_FOUND', 404, `requirement ${reqId} is not on your work`);
    if (view === null) {
      if (mine.size > 0) throw new RequirementsDocError('REQ_REID_REFUSED', 409, `${reqId} has confirmed versions; its id stays`, { reason: 'confirmed' });
    } else if (onLine.has(reqId) && teamIds(view).has(reqId)) {
      const project = projectOf(ctx);
      const teamText = async (rel: string): Promise<string | null> => {
        if (!view!.head || !deps.projectHistory || !view!.files.includes(rel)) return null;
        try { return (await deps.projectHistory.blob(project, view!.head, rel, { actor: ctx.actor })).buffer.toString('utf8'); } catch { return null; }
      };
      for (const [n, decoded] of mine) {
        const theirs = await teamText(requirementsVersionPath(n, reqId));
        const theirsDecoded = theirs === null ? null : decodeRequirementsVersionFile(theirs, n, reqId);
        if (theirsDecoded && theirsDecoded.record.contentSha256 === decoded.record.contentSha256) {
          throw new RequirementsDocError('REQ_REID_REFUSED', 409, `v${n} of ${reqId} is already on the team version; this requirement is the team's and keeps its id`, { reason: 'published' });
        }
      }
      const teamMetaText = await teamText(requirementsMetaPath(reqId));
      const teamMeta = teamMetaText === null ? null : decodeRequirementMeta(teamMetaText, reqId);
      // Taken in from the team: same creation record — or, with no readable record on either side, a file identical to the team's.
      let fromTeam = Boolean(myMeta && teamMeta && teamMeta.createdAt === myMeta.createdAt);
      if (!myMeta && !teamMeta) {
        for (const rel of files) {
          const theirs = await teamText(rel);
          if (theirs !== null && theirs === (await readLineText(ctx, rel))) { fromTeam = true; break; }
        }
      }
      if (fromTeam) throw new RequirementsDocError('REQ_REID_REFUSED', 409, `${reqId} came from the team version (not a separate requirement with the same id); its id stays`, { reason: 'from-team' });
    }
    const taken = new Set([...onLine, ...teamIds(view)]);
    let newId: string;
    if (resumeInto) {
      if (input.newId !== undefined && input.newId !== resumeInto.id) throw new RequirementsDocError('REQ_EXISTS', 409, `${reqId} is half-way through a renumbering to ${resumeInto.id}; finish that one first`, { resumeInto: resumeInto.id });
      newId = resumeInto.id;
    } else if (input.newId !== undefined) {
      if (!isValidRequirementId(input.newId) || input.newId === REQUIREMENTS_MAIN_ID) throw new RequirementsDocError('REQ_INVALID_ID', 400, 'newId must be a requirement id other than main');
      if (taken.has(input.newId) || (await lineDirFiles(ctx, input.newId)).length > 0) throw new RequirementsDocError('REQ_EXISTS', 409, `requirement ${input.newId} already exists`);
      newId = input.newId;
    } else {
      const readable = requirementIdFromTitle(myMeta?.title ?? '') ?? reqId.replace(/-[a-z0-9]{6}$/u, '');
      do { newId = requirementIdWithSuffix(isValidRequirementId(readable) && readable !== REQUIREMENTS_MAIN_ID ? readable : null, randomBytes(5).toString('hex').slice(0, 6)); } while (taken.has(newId) || !isValidRequirementId(newId) || (await lineDirFiles(ctx, newId)).length > 0);
    }
    const fromDir = `${requirementsDirPath(reqId)}/`;
    const toDir = `${requirementsDirPath(newId)}/`;
    const newMetaPath = requirementsMetaPath(newId);
    // The new record names where it came from (resumability, old-id resolution). A directory
    // without a readable record gets one (title from the draft).
    const draftText = await readLineText(ctx, requirementsDraftPath(reqId));
    const stamp = now();
    const newMeta: RequirementMeta = {
      ...(myMeta ?? resumeInto ?? { schema: 1 as const, title: requirementTitleFromDraft(reqId, draftText), order: 0, createdAt: stamp }),
      id: newId,
      renumberedFrom: reqId,
      renumberedAt: resumeInto?.renumberedAt ?? stamp,
      renumbering: true,
      updatedAt: stamp,
    };
    const plan: Array<{ from: string | null; to: string; body: string | Buffer }> = [];
    if (!files.includes(requirementsMetaPath(reqId))) plan.push({ from: null, to: newMetaPath, body: encodeRequirementMeta(newMeta) });
    for (const rel of files) {
      const to = `${toDir}${rel.slice(fromDir.length)}`;
      const parsed = parseRequirementsPath(rel);
      let body: string | Buffer = (await deps.readProjectFile(projectsRoot, ctx.projectId, rel, ctx.metadata, { actor: ctx.actor })).buffer;
      if (parsed?.kind === 'meta') body = encodeRequirementMeta(newMeta);
      else if (parsed?.kind === 'version') {
        const decoded = mine.get(parsed.version!);
        // Same text, same hash, same number: only the record's requirement changes.
        if (decoded) body = encodeRequirementsVersionFile({ ...decoded.record, reqId: newId }, decoded.content);
      }
      plan.push({ from: rel, to, body });
    }
    // Write every target first; a failure here removes what was written (nothing was deleted yet).
    // Only files this call created are removed again on failure (a resumed call's earlier copies stay).
    const preexisting = new Set(await lineDirFiles(ctx, newId));
    const written: string[] = [];
    const undoWrites = async () => {
      for (const rel of written) {
        if (!preexisting.has(rel)) await deps.deleteProjectFile(projectsRoot, ctx.projectId, rel, ctx.metadata, { actor: ctx.actor }).catch(() => undefined);
      }
    };
    try {
      for (const step of plan) {
        await deps.writeProjectFile(projectsRoot, ctx.projectId, step.to, step.body, { actor: ctx.actor }, ctx.metadata);
        written.push(step.to);
      }
      // A run that started meanwhile could write the old directory back: give up before deleting anything.
      assertNoRun();
    } catch (error) {
      await undoWrites();
      throw error;
    }
    // Then remove the sources, one file at a time, its annotations moving with it (idempotent). If this
    // stops part-way, running reid again resumes (the target is still marked `renumbering`).
    const moved = plan.filter((step): step is { from: string; to: string; body: string | Buffer } => step.from !== null);
    let movedAnnotations = 0;
    for (const step of moved) {
      await deps.deleteProjectFile(projectsRoot, ctx.projectId, step.from, ctx.metadata, { actor: ctx.actor });
      movedAnnotations += deps.moveAnnotations?.(ctx, step.from, step.to) ?? 0;
    }
    // Annotations of files an earlier, interrupted call already moved (idempotent: nothing left = 0).
    if (resumeInto) {
      for (const rel of await lineDirFiles(ctx, newId)) {
        const from = `${fromDir}${rel.slice(toDir.length)}`;
        if (!moved.some((m) => m.from === from)) movedAnnotations += deps.moveAnnotations?.(ctx, from, rel) ?? 0;
      }
    }
    // Done: the record keeps where it came from (old-id resolution) but is no longer "in progress".
    const { renumbering: _inProgress, ...finishedBase } = newMeta;
    const movedDraft = await readLineBuffer(ctx, requirementsDraftPath(newId));
    const finished: RequirementMeta = { ...finishedBase, ...(movedDraft ? { renumberedDraftSha256: createHash('sha256').update(movedDraft).digest('hex') } : {}) };
    await deps.writeProjectFile(projectsRoot, ctx.projectId, newMetaPath, encodeRequirementMeta(finished), { actor: ctx.actor }, ctx.metadata);
    // Pages designed from THIS requirement's text (one of its versions or its draft) follow it.
    const draft = await readLineText(ctx, requirementsDraftPath(newId));
    const mySha = new Set([...[...mine.values()].map((v) => v.record.contentSha256), ...(draft ? [requirementsContentSha(draft)] : [])]);
    const relinked: string[] = [];
    for (const page of linkedPages(await deps.listFiles(ctx))) {
      const link = page.links[reqId];
      if (!link || !mySha.has(link.contentSha256)) continue;
      const result = await deps.patchPageMetadata(ctx, page.file, (existing) => {
        const record = readPageDesignedFrom(existing.designedFrom);
        if (!record?.requirements[reqId]) return {};
        const { [reqId]: old, ...rest } = record.requirements;
        return { designedFrom: { version: 2, requirements: { ...rest, [newId]: { ...old!, reqId: newId } } } };
      });
      if (result) relinked.push(page.file);
    }
    const paths = [...new Set([...moved.map((m) => m.from), ...plan.map((m) => m.to), newMetaPath, ...relinked.map((f) => `${f}.artifact.json`)])];
    if (paths.length > 0) await deps.recordHistory(ctx, paths, `Renumber requirement ${reqId} to ${newId}`);
    const event: RequirementsChangedEvent = { type: 'requirements-changed', projectId: ctx.projectId, reqId: newId, previousReqId: reqId, outcome: 'renumbered', at: Date.now() };
    emitChange(ctx.projectId, event);
    return { from: reqId, to: newId, moved: moved.map(({ from, to }) => ({ from, to })), relinkedPages: relinked, movedAnnotations, resumed: Boolean(resumeInto), summary: await summary(ctx, newId) };
  }

  // ------------------------------------------------------ page links ----

  /** Pages linked to this requirement, current or stale. */
  async function pages(ctx: RequirementsDocContext): Promise<RequirementsPagesResponse> {
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const [infos, files] = await Promise.all([reqInfos(ctx, view, [reqId], { facts: 'none' }), deps.listFiles(ctx)]);
    const out = linkedPages(files).flatMap((p) => (p.links[reqId] ? [linkFor(p.file, p.links[reqId]!, infos)] : []));
    return { reqId, current: infos.get(reqId)?.st.current ?? null, pages: out };
  }

  /** Every linked page (or just `file`) with its links to every requirement (title and archived flag included). */
  async function projectPages(ctx: RequirementsDocContext, filter: { file?: string } = {}): Promise<RequirementsProjectPagesResponse> {
    const [view, files] = await Promise.all([teamView(ctx), deps.listFiles(ctx)]);
    const linked = linkedPages(files).filter((p) => filter.file === undefined || p.file === filter.file);
    const { ids, onLine } = await allIds(ctx, view);
    const wanted = linked.flatMap((p) => Object.keys(p.links)).filter((id) => ids.has(id));
    const infos = await reqInfos(ctx, view, wanted, { facts: 'none', onLine });
    const out = linked.map((p) => {
      const links = Object.values(p.links).map((source) => {
        const link = linkFor(p.file, source, infos);
        if (source.docVersion === null) return link;
        const applied = infos.get(source.reqId)?.loaded.versions.get(source.docVersion);
        return {
          ...link,
          appliedVersionAvailable: Boolean(applied && !applied.tampered && applied.record.contentSha256 === source.contentSha256),
        };
      }).sort((a, b) => a.reqId.localeCompare(b.reqId));
      return { file: p.file, state: pageState(links), links };
    });
    return { pages: out, stale: out.filter((p) => p.state === 'stale').length };
  }

  /**
   * The outline's facts in one pass (one team view): requirement `main`'s
   * status for the summary chip and the worst link state of each linked page.
   */
  async function outlineFacts(ctx: RequirementsDocContext, files: readonly ListedFile[]): Promise<{ main: RequirementsStatusResponse; pageLinks: Map<string, RequirementsPageLinkState> }> {
    const view = await teamView(ctx);
    const linked = linkedPages(files);
    const { ids, onLine } = await allIds(ctx, view);
    const wanted = [REQUIREMENTS_MAIN_ID, ...linked.flatMap((p) => Object.keys(p.links)).filter((id) => ids.has(id))];
    const infos = await reqInfos(ctx, view, wanted, { facts: 'none', onLine });
    const pageLinks = new Map(linked.map((p) => [p.file, pageState(Object.values(p.links).map((s) => linkFor(p.file, s, infos)))]));
    return { main: infos.get(REQUIREMENTS_MAIN_ID)!.st, pageLinks };
  }

  /** "标记为已对齐": the page was brought in line with this requirement's current version by hand. */
  async function align(ctx: RequirementsDocContext, input: RequirementsAlignRequest, gitlab: RequirementsGitLabDeps | null = null): Promise<RequirementsPageLink> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    await assertExists(ctx, reqId);
    await assertCanMutate(ctx, gitlab);
    const loaded = await loadVersions(ctx, reqId);
    const st = statusWith(ctx, reqId, loaded, null, undefined);
    if (st.current === null) throw new RequirementsDocError('REQ_VERSION_NOT_FOUND', 404, 'there is no confirmed version to align with');
    const files = await deps.listFiles(ctx);
    const page = files.find((f) => f.name === input.file && f.type !== 'dir' && /\.html?$/i.test(f.name));
    if (!page) throw new RequirementsDocError('REQ_PAGE_NOT_LINKED', 404, `${input.file} is not a page of this project`);
    const current = loaded.versions.get(st.current)!;
    const previous = readPageDesignedFrom(page.artifactManifest?.metadata?.designedFrom)?.requirements[reqId];
    // A page that recorded only the sections it used keeps that scope (the sections that still exist).
    const usedSections = previous?.scope === 'used' ? Object.keys(previous.sections) : undefined;
    const record: PageRequirementSource = {
      ...pageDesignedFromRecord({ reqId, docVersion: st.current, content: current.content, at: now(), ...(usedSections ? { sections: usedSections } : {}) }),
      alignedBy: actorRef(ctx.actor),
    };
    const written = await deps.patchPageMetadata(ctx, input.file, (existing) => ({ designedFrom: mergePageDesignedFrom(existing.designedFrom, [record]) }));
    if (!written) throw new RequirementsDocError('REQ_PAGE_NOT_LINKED', 409, `${input.file} has no page record to update`);
    await deps.recordHistory(ctx, [`${input.file}.artifact.json`], `Mark ${input.file} aligned with ${label(reqId)} v${st.current}`);
    return requirementsPageLink(input.file, record, { version: st.current, sections: current.record.sections });
  }

  // ------------------------------------------------------------ runs ----

  /**
   * What a run receives for `ChatRequest.requirementsDoc`. `sources` are the
   * exact texts a design run is given — taken when the run is created and
   * recorded as `designedFrom`; null when an asked version does not exist or a
   * draft is empty.
   */
  async function promptContext(ctx: RequirementsDocContext, ref: ChatRequirementsDocRef, opts: { draftTexts?: RequirementsDraftTexts | string | null } = {}): Promise<{ prompt: RequirementsDocPromptContext; sources: Array<{ reqId: string; docVersion: number | null; content: string; sections?: string[] }> } | null> {
    const view = await teamView(ctx);
    if (ref.mode !== 'design') {
      const reqId = requirementsRefReqId(ref);
      if (!isValidRequirementId(reqId)) return null;
      // A run never brings a requirement into being: it must have been created first (main always exists).
      if (reqId !== REQUIREMENTS_MAIN_ID && !(await exists(ctx, reqId, view))) return null;
      const working = await readWorking(ctx, reqId);
      const text = working === null ? '' : normalizeRequirementsText(working);
      const clipped = text ? clipRequirementsForPrompt(text) : { text: '', truncated: false };
      return {
        prompt: { mode: ref.mode, reqId, title: await titleOf(ctx, reqId, view, working), version: null, content: clipped.text || null, truncated: clipped.truncated, sourcePath: requirementsDraftPath(reqId) },
        sources: [],
      };
    }
    const targets = requirementsDesignTargets(ref);
    if (targets.length === 0 || targets.some((t) => !isValidRequirementId(t.reqId))) return null;
    const draftTexts = readRequirementsDraftTexts(opts.draftTexts ?? null) ?? {};
    const budget = Math.max(4 * 1024, Math.floor(REQUIREMENTS_LIMITS.promptBytes / targets.length));
    const promptSources: RequirementsDocPromptSource[] = [];
    const sources: Array<{ reqId: string; docVersion: number | null; content: string; sections?: string[] }> = [];
    for (const target of targets) {
      let content: string;
      let docVersion: number | null;
      let sourcePath: string;
      if (target.version !== 'draft') {
        const decoded = (await loadVersions(ctx, target.reqId, view)).versions.get(target.version);
        if (!decoded || decoded.tampered) return null;
        content = decoded.content;
        docVersion = target.version;
        sourcePath = requirementsVersionPath(target.version, target.reqId);
      } else {
        // A design-from-draft run is given the draft as it was when the run was CREATED (`draftTexts`),
        // the same text its `designedFrom` record hashes; only a run without that snapshot re-reads the file.
        const working = typeof draftTexts[target.reqId] === 'string' ? draftTexts[target.reqId]! : await readWorking(ctx, target.reqId);
        content = working === null ? '' : normalizeRequirementsText(working);
        if (!content) return null;
        docVersion = null;
        sourcePath = requirementsDraftPath(target.reqId);
      }
      const clipped = clipRequirementsForPrompt(content, budget);
      const title = await titleOf(ctx, target.reqId, view, content);
      promptSources.push({ reqId: target.reqId, title, version: docVersion, content: clipped.text, truncated: clipped.truncated, sourcePath, ...(target.sections ? { sections: target.sections } : {}) });
      sources.push({ reqId: target.reqId, docVersion, content, ...(target.sections ? { sections: target.sections } : {}) });
    }
    const first = promptSources[0]!;
    return {
      prompt: { mode: 'design', reqId: first.reqId, title: first.title, version: first.version, content: first.content, truncated: first.truncated, sourcePath: first.sourcePath, sources: promptSources },
      sources,
    };
  }

  /** The `designedFrom` record of a design run, fixed when the run is created (`at`/`runId` are filled at run end). */
  async function designedFromSnapshot(ctx: RequirementsDocContext, ref: ChatRequirementsDocRef): Promise<{ record: PageDesignedFrom; draftTexts: RequirementsDraftTexts | null } | null> {
    if (ref.mode !== 'design') return null;
    const resolved = await promptContext(ctx, ref);
    if (!resolved || resolved.sources.length === 0) return null;
    const requirements: Record<string, PageRequirementSource> = {};
    const draftTexts: RequirementsDraftTexts = {};
    for (const source of resolved.sources) {
      requirements[source.reqId] = pageDesignedFromRecord({ reqId: source.reqId, docVersion: source.docVersion, content: source.content, at: '', ...(source.sections ? { sections: source.sections } : {}) });
      // A confirmed version is immutable, so only a draft needs its text carried to the prompt.
      if (source.docVersion === null) draftTexts[source.reqId] = source.content;
    }
    return { record: { version: 2, requirements }, draftTexts: Object.keys(draftTexts).length > 0 ? draftTexts : null };
  }

  async function feishuContext(ctx: RequirementsDocContext): Promise<{
    reqId: string;
    meta: RequirementMeta | null;
    binding: RequirementFeishuBinding | null;
    working: string | null;
    title: string;
    loaded: LoadedVersions;
    status: RequirementsStatusResponse;
  }> {
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const [meta, working, loaded] = await Promise.all([readMeta(ctx, reqId, view), readWorking(ctx, reqId), loadVersions(ctx, reqId, view)]);
    const title = meta?.title || requirementTitleFromDraft(reqId, working);
    const st = statusWith(ctx, reqId, loaded, working, undefined, title);
    return {
      reqId,
      meta,
      binding: meta?.feishu ?? null,
      working,
      title,
      loaded,
      status: withMetaStatus(st, meta),
    };
  }

  async function saveFeishuBinding(ctx: RequirementsDocContext, binding: RequirementFeishuBinding, fallbackTitle?: string): Promise<RequirementFeishuBinding> {
    await ctx.assertAuthorized?.();
    const reqId = reqOf(ctx);
    const view = await teamView(ctx);
    await assertExists(ctx, reqId, view);
    const clean = pickRequirementFeishuBinding(binding);
    if (!clean) throw new RequirementsDocError('BAD_REQUEST', 400, 'invalid Feishu binding');
    const existing = await readMeta(ctx, reqId, view);
    const working = existing ? null : await readWorking(ctx, reqId);
    const base: RequirementMeta = existing ?? {
      schema: 1,
      id: reqId,
      title: fallbackTitle || clean.title || requirementTitleFromDraft(reqId, working),
      order: 0,
      createdAt: now(),
    };
    const next: RequirementMeta = { ...base, feishu: clean, updatedAt: now() };
    const metaPath = requirementsMetaPath(reqId);
    // Spec §4: only `requirement.json` is written; existing git draft stays untouched.
    await deps.writeProjectFile(projectsRoot, ctx.projectId, metaPath, encodeRequirementMeta(next), { actor: ctx.actor }, ctx.metadata);
    await deps.recordHistory(ctx, [metaPath], `Bind ${label(reqId)} to Feishu document`);
    emitChange(ctx.projectId, { type: 'requirements-changed', projectId: ctx.projectId, reqId, outcome: 'updated', at: Date.now() });
    return clean;
  }

  return {
    list, create, createFeishuIntakeDraft,
    update: serializeDraftWrite(update),
    saveDraft: serializeDraftWrite(saveDraft),
    restoreDraft: serializeDraftWrite(restoreDraft),
    status, version, preview, confirm, withdraw, pages, projectPages, outlineFacts,
    digest, align, promptContext, designedFromSnapshot, loadVersions, reid, resolveRequirementId,
    relocations, retiredIds, feishuContext, saveFeishuBinding,
    ...(!deps.multiUser && deps.readLocalFeishu ? { readLocalFeishu: deps.readLocalFeishu } : {}),
    isRenumbering: (ctx: RequirementsDocContext) => renumbering.has(workLineKey(ctx)),
    exists: (ctx: RequirementsDocContext, reqId: string) => (isValidRequirementId(reqId) ? exists(ctx, reqId) : Promise.resolve(false)),
    summary,
  };
}

export type RequirementsDocService = ReturnType<typeof createRequirementsDocService>;
