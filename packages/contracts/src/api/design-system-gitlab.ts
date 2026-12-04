/**
 * F14h — design systems in GitLab: the privileged `metadata.gitlab` record on a
 * design system, version proposals, dependents, the bulk-upgrade job read
 * model, request bodies and SSE payloads. Shared by the daemon's
 * `routes/design-systems.ts`, the web bulk-upgrade panel and `od ds …`.
 *
 * A version is a `v<semver>` or `v<n>` tag (§2.2, F16 version contract). The
 * in-product flow creates it only after the proposal merge request merged (H1);
 * tags created directly in GitLab are discovered and validated the same way. Nothing here ever carries a token or a
 * host filesystem path.
 */

import { z } from 'zod';

import type { GitLabScaffoldStatus, GitLabVisibility } from './project-gitlab.js';
import type { PublishResult } from './project-publish.js';

/**
 * F16 version contract: a version tag is `v<major>.<minor>.<patch>` or `v<n>`
 * (a positive integer, no leading zero). Both forms share ONE total order: `v<n>`
 * ranks as `<n>.0.0`. The canonical version identity is always the semver
 * string; the tag name is how the repository spells it.
 */
export const DESIGN_SYSTEM_VERSION_TAG_RE = /^v(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)|([1-9]\d*))$/u;
/** Bare semver as typed by the user (`1.5.0`); the canonical version identity. */
export const DESIGN_SYSTEM_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
/** What a user may type when proposing a version: semver, or `<n>` for a `v<n>` design system. */
export const DESIGN_SYSTEM_VERSION_INPUT_RE = /^(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)|[1-9]\d*)$/u;

/** How a design system spells its version tags: `v1.2.0` (semver) or `v3` (integer). */
export type DesignSystemVersionScheme = 'semver' | 'integer';

/** `v2` → `{ version: '2.0.0', scheme: 'integer' }`; `v1.4.0` → semver; anything else → null. */
export function parseDesignSystemVersionTag(tag: string): { version: string; scheme: DesignSystemVersionScheme } | null {
  if (typeof tag !== 'string') return null;
  const m = DESIGN_SYSTEM_VERSION_TAG_RE.exec(tag);
  if (!m) return null;
  if (m[4] !== undefined) return { version: `${m[4]}.0.0`, scheme: 'integer' };
  return { version: `${m[1]}.${m[2]}.${m[3]}`, scheme: 'semver' };
}

/** `3` → `3.0.0`; a semver is returned as is; anything else → null. */
export function canonicalDesignSystemVersion(input: string): string | null {
  if (typeof input !== 'string' || !DESIGN_SYSTEM_VERSION_INPUT_RE.test(input)) return null;
  return DESIGN_SYSTEM_VERSION_RE.test(input) ? input : `${input}.0.0`;
}

/** The tag for a canonical version under `scheme`; `integer` needs `<n>.0.0` with n ≥ 1. */
export function designSystemVersionTag(version: string, scheme: DesignSystemVersionScheme = 'semver'): string {
  if (!DESIGN_SYSTEM_VERSION_RE.test(version)) throw new Error('invalid design-system version');
  if (scheme === 'integer') {
    const m = /^([1-9]\d*)\.0\.0$/u.exec(version);
    if (!m) throw new Error('this design system numbers its versions v1, v2, …');
    return `v${m[1]}`;
  }
  return `v${version}`;
}

/** What people read: the tag without its `v` (`3`, `1.2.0`). */
export function designSystemVersionLabel(tag: string): string {
  return parseDesignSystemVersionTag(tag) ? tag.slice(1) : tag;
}

/** Numeric compare under the one total order (`3` ≡ `3.0.0`; no prerelease). */
export function compareDesignSystemVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * F16 — the state of one version tag the daemon has seen. `current`: the tag
 * still points at the commit recorded when it was first seen. `retracted`: it
 * was removed or moved in GitLab afterwards (the row is kept; the identity is
 * never reused). `invalid`: it was never a usable version (`reason`).
 */
export type DesignSystemVersionState = 'current' | 'retracted' | 'invalid';
export type DesignSystemVersionStateReason =
  | 'moved'
  | 'deleted'
  | 'duplicate'
  | 'not-on-team-version'
  | 'package-invalid'
  | 'not-a-commit';

export interface DesignSystemVersionEntry {
  /** Canonical semver identity (`v3` → `3.0.0`). */
  version: string;
  /** What people read (`3`, `1.2.0`). */
  label: string;
  tag: string;
  /** The commit recorded when the tag was first seen (never the moved target). */
  commit: string;
  digest: string | null;
  state: DesignSystemVersionState;
  reason: DesignSystemVersionStateReason | null;
  discoveredAt: number;
  updatedAt: number;
}

export interface DesignSystemVersionsResponse {
  designSystemId: string;
  latest: DesignSystemGitLabLatest | null;
  /** Newest first under the one total order. */
  versions: DesignSystemVersionEntry[];
}

/**
 * A dependent pinned to a version that was retracted in GitLab. `version-retracted`:
 * the pinned digest still resolves from the daemon's copy; `version-unavailable`:
 * it no longer can (the project keeps its lock and must move to another version).
 */
export interface DesignSystemVersionWarning {
  code: 'version-retracted' | 'version-unavailable';
  version: string;
}

export interface DesignSystemGitLabLatest {
  version: string;
  tag: string;
  commit: string;
  digest: string;
  publishedAt: number;
  publishedBy: { gitlabId: number; username: string };
}

/**
 * Privileged key on a design system (daemon-written only, refused on any
 * client body): the GitLab repository that owns this design system.
 */
export interface DesignSystemGitLabMetadata {
  provider: 'gitlab';
  kind: 'design-system';
  /** Canonical `ds-<id>` project id used by editing, cloning and the anonymous read-only route. */
  backingProjectId: string;
  projectId: number;
  pathWithNamespace: string;
  webUrl: string;
  defaultBranch: string;
  /** Exact repository visibility; null only before `create_repo` completes. */
  visibility: GitLabVisibility | null;
  groupId: number | null;
  workspaceId: string;
  scaffold: GitLabScaffoldStatus;
  latest: DesignSystemGitLabLatest | null;
}

export type DesignSystemVersionProposalState = 'open' | 'merged' | 'tagged' | 'closed' | 'failed';

export interface DesignSystemVersionProposal {
  designSystemId: string;
  version: string;
  iid: number;
  proposerHubUserId: string;
  state: DesignSystemVersionProposalState;
  tagCommit: string | null;
  errorCode: string | null;
  updatedAt: number;
}

export type DesignSystemUpgradePhase = 'review' | 'apply' | 'published' | 'needs-regeneration' | 'failed';
export type DesignSystemUpgradeImpact = 'none' | 'recipes' | 'needs-regeneration';

export interface DesignSystemUpgradeJobReview {
  impact: DesignSystemUpgradeImpact;
  affectedScreens: string[];
  /** Screens no recipe covers (`needs-regeneration` only). */
  uncovered: string[];
}

export interface DesignSystemUpgradeJob {
  id: string;
  designSystemId: string;
  version: string;
  projectId: string;
  requesterHubUserId: string;
  phase: DesignSystemUpgradePhase;
  impact: DesignSystemUpgradeImpact | null;
  review: DesignSystemUpgradeJobReview | null;
  /** Review number of the apply merge request; null before publish. */
  iid: number | null;
  ownHead: string | null;
  errorCode: string | null;
  updatedAt: number;
}

/**
 * How a project depends on a GitLab design system. `follow`: the lock keeps
 * moving to the team's latest version (automatically when the upgrade review
 * finds no impact); `pinned`: the lock stays until someone upgrades it. Both
 * are the same design-runtime lock — the mode is the declared range
 * (`^<version>` follows, an exact `<version>` pins).
 */
export type DesignSystemDependencyMode = 'follow' | 'pinned';

/** A project's design-system dependency as the project read and the project chrome show it. */
export interface ProjectDesignSystemDependency {
  designSystemId: string;
  mode: DesignSystemDependencyMode;
  /** Locked version; null while the design system has no version yet (the selection is recorded, the lock follows). */
  version: string | null;
  /** What people read for `version` (`1.0.0`, `3`). */
  label: string | null;
  latest: { version: string; label: string } | null;
  /** H6: derived from the lock vs the latest version, never stored. */
  updateAvailable: boolean;
}

export interface DesignSystemDependentRow {
  projectId: string;
  title: string;
  current: { version: string };
  /** Declared dependency mode; null for a legacy local copy. */
  mode?: DesignSystemDependencyMode | null;
  /** H6: derived from the lock vs the latest tag, never stored. */
  updateAvailable: boolean;
  /** F16: the pinned version was retracted in GitLab; null otherwise. */
  warning: DesignSystemVersionWarning | null;
  /** Legacy `bundle` lock naming this design system: listed, not upgradable (F14i). */
  localCopy: boolean;
  job: DesignSystemUpgradeJob | null;
  review: DesignSystemUpgradeJobReview | null;
  publish: { iid: number; state: 'opened' | 'merged' | 'closed'; approvals: { required: number; current: number } } | null;
}

export type DesignSystemFinishPublishing = 'none' | 'available' | 'maintainer-required';

export interface DesignSystemDependentsResponse {
  designSystem: { id: string; title: string; latest: DesignSystemGitLabLatest | null };
  /** A merged proposal the daemon has not turned into a version yet (§3.4). */
  pendingVersion: { version: string; iid: number; finishPublishing: DesignSystemFinishPublishing } | null;
  dependents: DesignSystemDependentRow[];
}

export interface DesignSystemUpdatesResponse {
  designSystems: DesignSystemDependentsResponse[];
}

export const DesignSystemPublishRequestSchema = z.object({
  version: z.string().regex(DESIGN_SYSTEM_VERSION_INPUT_RE, 'version must be <major>.<minor>.<patch> or <n>'),
  notes: z.string().max(16_000).optional(),
}).strict();
export type DesignSystemPublishRequest = z.infer<typeof DesignSystemPublishRequestSchema>;

export const DesignSystemPublishFinishRequestSchema = z.object({
  version: z.string().regex(DESIGN_SYSTEM_VERSION_INPUT_RE),
}).strict();
export type DesignSystemPublishFinishRequest = z.infer<typeof DesignSystemPublishFinishRequestSchema>;

export type DesignSystemPublishResult =
  | { kind: 'published'; version: string; iid: number; commit: string; digest: string; dependents: number }
  | { kind: 'in_review' | 'review_updated'; version: string; iid: number; webUrl: string; approvals: { required: number; current: number } }
  | { kind: 'nothing_to_publish'; version: string };

export const DesignSystemUpgradesRequestSchema = z.object({
  targets: z.union([z.literal('all'), z.array(z.string().min(1)).min(1).max(200)]),
  mode: z.enum(['review', 'apply']),
  /** Defaults to the design system's latest version. */
  version: z.string().regex(DESIGN_SYSTEM_VERSION_INPUT_RE).optional(),
}).strict();
export type DesignSystemUpgradesRequest = z.infer<typeof DesignSystemUpgradesRequestSchema>;

/** F14h — pin a project to the team version (`gitlab` tag lock); the seam F14i's "Connect to team version" extends. */
export const DesignSystemConnectRequestSchema = z.object({
  projectId: z.string().min(1),
  version: z.string().regex(DESIGN_SYSTEM_VERSION_INPUT_RE).optional(),
  /** `follow` (default) keeps moving to the team's latest version; `pinned` stays on `version`. */
  mode: z.enum(['follow', 'pinned']).optional(),
}).strict();
export type DesignSystemConnectRequest = z.infer<typeof DesignSystemConnectRequestSchema>;

export interface DesignSystemUpgradesResponse {
  version: string;
  jobs: DesignSystemUpgradeJob[];
  /** F16: target projects pinned to a retracted version. */
  warnings: Array<{ projectId: string } & DesignSystemVersionWarning>;
}

/** F14h §3.1 — the create body member for `POST /api/design-systems`. */
export interface CreateDesignSystemGitLabInput {
  namespace: { groupId: number };
  slug?: string;
}

export const DesignSystemGitLabConnectRequestSchema = z.object({
  groupId: z.number().int().positive(),
  slug: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u).optional(),
}).strict();
export type DesignSystemGitLabConnectRequest = z.infer<typeof DesignSystemGitLabConnectRequestSchema>;

export const DesignSystemGitLabTransferRequestSchema = z.object({
  groupId: z.number().int().positive(),
}).strict();
export type DesignSystemGitLabTransferRequest = z.infer<typeof DesignSystemGitLabTransferRequestSchema>;

export const DesignSystemGitLabCopyRequestSchema = z.object({
  groupId: z.number().int().positive(),
  title: z.string().trim().min(1).max(160).optional(),
  slug: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u).optional(),
}).strict();
export type DesignSystemGitLabCopyRequest = z.infer<typeof DesignSystemGitLabCopyRequestSchema>;

/**
 * `POST /api/design-systems/:id/gitlab/catalogue/refresh` ("Refresh from team",
 * `od ds refresh`): fetches the requester's copy of the design system and
 * realigns the daemon's catalogue to the team version. `refreshed` — the
 * catalogue now shows `base`; `unchanged` — it already did; `skipped` — never
 * returned by this explicit action; `no-team-version` — the repository has no
 * team version yet.
 */
export interface DesignSystemCatalogueRefreshResponse {
  designSystemId: string;
  outcome: 'refreshed' | 'unchanged' | 'skipped' | 'no-team-version';
  /** The team-version commit the catalogue was refreshed from; null when there is none. */
  base: string | null;
}

/**
 * #65 — binary package files damaged by the first bootstrap commit (which
 * wrote them through a UTF-8 string, so every byte outside UTF-8 became
 * U+FFFD). `GET /api/design-systems/:id/repair` (`od ds repair <id> --check`)
 * lists them; `POST` (`--yes`) writes the original bytes back on the
 * requester's own line and publishes that line to the team version through
 * the usual merge path — never a direct push to the default branch.
 */
export type DesignSystemDamagedFileReason =
  /** The blob decodes as UTF-8 without a single error, which a real font or image never does. */
  'decodes-as-utf8';

export type DesignSystemRepairSourceKind =
  /** The daemon's own catalogue copy still holds the original bytes (it was never refreshed from the damaged tree). */
  | 'catalogue'
  /** Another design system the requester may read holds them (the design system this one was copied from). */
  | 'design-system';
// Either source is taken only when its UTF-8 round trip is exactly the damaged blob.

export interface DesignSystemDamagedFile {
  path: string;
  /** Size of the damaged blob in the team version. */
  size: number;
  reason: DesignSystemDamagedFileReason;
  /** Where the original bytes were found; null when nowhere, so this file needs a manual upload. */
  source: { kind: DesignSystemRepairSourceKind; designSystemId: string; size: number } | null;
}

export interface DesignSystemRepairCheckResponse {
  designSystemId: string;
  /** The team-version commit that was scanned. */
  base: string;
  damaged: DesignSystemDamagedFile[];
  /** Files that can be written back from a known source. */
  repairable: string[];
  /** Files with no known source: they have to be uploaded by hand. */
  manual: string[];
  /** Whether the requester may run the repair (Maintainer or above on the repository, and may change the design system). */
  canRepair: boolean;
}

export const DesignSystemRepairRequestSchema = z.object({
  /** A design system to take the original bytes from, when the automatic match does not find it. */
  sourceDesignSystemId: z.string().trim().min(1).max(200).optional(),
}).strict();
export type DesignSystemRepairRequest = z.infer<typeof DesignSystemRepairRequestSchema>;

export interface DesignSystemRepairResponse extends DesignSystemRepairCheckResponse {
  /** Files written back and published. */
  repaired: string[];
  /** The publish of the repair line: published at once, sent for review, or nothing to publish (already repaired). */
  publish: PublishResult;
  /** True when the catalogue copy was realigned to the repaired team version. */
  catalogueRefreshed: boolean;
}

export interface DesignSystemGitLabMutationResponse {
  designSystemId: string;
  backingProjectId: string;
  gitlab: DesignSystemGitLabMetadata;
}

/** The daemon turned a merged proposal into a version (or `latest` refreshed). */
export interface DesignSystemChangedSsePayload {
  type: 'design-system-changed';
  designSystemId: string;
  latest: DesignSystemGitLabLatest | null;
  at: number;
}

export interface DesignSystemScaffoldChangedSsePayload {
  type: 'design-system-scaffold-changed';
  designSystemId: string;
  state: GitLabScaffoldStatus['state'];
  step: GitLabScaffoldStatus['step'];
  code: string | null;
  at: number;
}

/** Project-scoped (§4.2): a design system this project depends on published a newer version. */
export interface ProjectDesignSystemUpdateAvailableSsePayload {
  type: 'design-system-update-available';
  projectId: string;
  designSystemId: string;
  from: string;
  to: string;
  at: number;
}

/** F14h H6: newer published version available for a project dependency. */
export interface DesignSystemUpdateAvailable {
  designSystemId: string;
  version: string;
  publishedAt: number;
}

export const DESIGN_SYSTEM_PUBLISH_PATH = (id: string): string => `/api/design-systems/${id}/publish`;
export const DESIGN_SYSTEM_PUBLISH_FINISH_PATH = (id: string): string => `/api/design-systems/${id}/publish/finish`;
export const DESIGN_SYSTEM_VERSIONS_PATH = (id: string): string => `/api/design-systems/${id}/versions`;
export const DESIGN_SYSTEM_DEPENDENTS_PATH = (id: string): string => `/api/design-systems/${id}/dependents`;
export const DESIGN_SYSTEM_UPGRADES_PATH = (id: string): string => `/api/design-systems/${id}/upgrades`;
export const DESIGN_SYSTEM_UPDATES_PATH = '/api/design-systems/updates';
export const DESIGN_SYSTEM_CONNECT_PATH = (id: string): string => `/api/design-systems/${id}/connect`;
export const DESIGN_SYSTEM_REPAIR_PATH = (id: string): string => `/api/design-systems/${id}/repair`;
export const DESIGN_SYSTEM_GITLAB_CONNECT_PATH = (id: string): string => `/api/design-systems/${id}/gitlab`;
/** Authenticated, fresh GitLab provider read for the canonical backing repository. */
export const DESIGN_SYSTEM_GITLAB_STATUS_PATH = DESIGN_SYSTEM_GITLAB_CONNECT_PATH;
export const DESIGN_SYSTEM_GITLAB_RETRY_PATH = (id: string): string => `/api/design-systems/${id}/gitlab/scaffold/retry`;
export const DESIGN_SYSTEM_GITLAB_TRANSFER_PATH = (id: string): string => `/api/design-systems/${id}/gitlab/transfer`;
/** F16b — `PUT { visibility }`; answers `DesignSystemGitLabMutationResponse`. */
export const DESIGN_SYSTEM_GITLAB_VISIBILITY_PATH = (id: string): string => `/api/design-systems/${id}/gitlab/visibility`;
export const DESIGN_SYSTEM_GITLAB_CATALOGUE_REFRESH_PATH = (id: string): string => `/api/design-systems/${id}/gitlab/catalogue/refresh`;
export const DESIGN_SYSTEM_GITLAB_COPY_PATH = (id: string): string => `/api/design-systems/${id}/gitlab/copy`;
