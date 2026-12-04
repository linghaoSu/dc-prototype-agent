import {
  workspaceContextHasTeamIdentity,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { createNativeHubCommandRunner, runNativeHubCommand } from '../integrations/native-hub-command.js';
import { projectResourceIdFor } from '../integrations/native-hub-team-projects.js';
import { MANAGED_IGNORED_PROJECT_DIR_NAMES } from '../project-ignored-dirs.js';
import type { ResourcePublishAdapter } from './publish-scheduler.js';
import { resourceHubSessionReader, type ResourceHubPrincipal } from './resource-principal.js';
import { workspaceContextSourceIsHub } from './workspace-context-source.js';

// Resource argv is translated into the shared native Hub client. The
// captured user authority supplies credentials; the single CAS/tree core owns
// transfer and atomic materialization.

const PUBLISHED_REF = 'published';
const PROJECT_KIND = 'project';
// A normal feature-test pull is expected to finish in roughly five seconds.
// Give the transport a generous 6x envelope for large snapshots, but never
// let a wedged transfer hold the per-project materialization lock forever.
const RESOURCE_PULL_TIMEOUT_MS = 30_000;
// One batch may carry up to 128 destinations. Blob work is still bounded
// inside the shared client, but the aggregate can legitimately outlive one small pull.
const RESOURCE_PULL_BATCH_TIMEOUT_MS = 120_000;
// A push uploads the author's full member-mirror snapshot; on a slow uplink a
// large project can legitimately take minutes, so this budget exists only to
// abort a truly wedged transfer — it must stay far above any honest upload time.
const RESOURCE_PUSH_TIMEOUT_MS = 600_000;
// head/shared/remove are metadata round-trips with no bulk transfer.
const RESOURCE_METADATA_TIMEOUT_MS = 60_000;
// Native deadlines cover fetches and the final publication/swap.
const RESOURCE_COMMAND_TIMEOUTS_MS: Readonly<Record<string, number>> = {
  pull: RESOURCE_PULL_TIMEOUT_MS,
  'pull-batch': RESOURCE_PULL_BATCH_TIMEOUT_MS,
  push: RESOURCE_PUSH_TIMEOUT_MS,
  head: RESOURCE_METADATA_TIMEOUT_MS,
  shared: RESOURCE_METADATA_TIMEOUT_MS,
  remove: RESOURCE_METADATA_TIMEOUT_MS,
};
const MEMBER_MIRROR_EXCLUDED_ENTRIES = [
  '.file-versions',
  '.live-artifacts',
  '.od-skills',
  '.od-frames',
  '.git',
  'node_modules',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.aws',
  '.ssh',
  '.azure',
  '.docker',
  '.gnupg',
  '.kube',
  '.pulumi',
  '.terraform',
  '.git-credentials',
  '.netrc',
  '.pypirc',
  'terraform.tfstate',
  'terraform.tfstate.backup',
] as const;
/**
 * Name prefixes a snapshot skips.
 *
 * `.env` is secret-bearing, so it is bare and matches any entry type — a
 * `.env.local` file and a stray `.envrc` directory are equally unwelcome in a
 * member mirror.
 *
 * `deriveddata-` mirrors the owner-side rule (`isIgnoredProjectDirName` treats
 * any `deriveddata-*` name as hidden) and is directory-scoped for the same
 * reason the generated-tree names are: a regular file starting with that
 * prefix is ordinary project content. See
 * {@link MEMBER_MIRROR_PUSH_EXCLUDED_ENTRIES} for the trailing-slash contract
 * and the directory-only matching contract.
 */
const MEMBER_MIRROR_EXCLUDED_PREFIXES = ['.env', 'deriveddata-/'] as const;

/**
 * Every entry name a Native Hub resource snapshot skips.
 *
 * Two families with DIFFERENT matching semantics, which is why they are not
 * one flat list:
 *
 * - {@link MEMBER_MIRROR_EXCLUDED_ENTRIES} — secret-bearing entries
 *   (credentials, tool state, OpenDesign private bookkeeping). These must
 *   never leave the author's machine whether they are a file, a directory, or
 *   a symlink, so they are sent bare and match any entry of that name.
 * - {@link MANAGED_IGNORED_PROJECT_DIR_NAMES} — generated/installed/cache trees
 *   the owner's own file list already hides. A published project is a managed
 *   one, so this is the managed list: `vendor/` is listed, versioned and
 *   therefore shared too (#70; the same list as project history's `.gitignore`
 *   V2 in `services/project-history/repo.ts`). The owner hides them as DIRECTORIES
 *   only (`collectFiles` consults `shouldSkipDir` inside its `isDirectory()`
 *   branch), so a bare name here would over-match: a project holding a regular
 *   file called `target` or `out` would have it silently dropped from every
 *   member mirror while the owner still sees it. These are therefore sent with
 *   a trailing slash, the directory-only form.
 *
 * The trailing slash is the native protocol's directory-only form.
 */
export const MEMBER_MIRROR_PUSH_EXCLUDED_ENTRIES: readonly string[] = (() => {
  const secretBearing = new Set<string>(MEMBER_MIRROR_EXCLUDED_ENTRIES);
  // `.git` and `node_modules` appear in both families. The bare rule already
  // covers them for every entry type, so adding the directory-only form would
  // be dead weight on the command line.
  const directoryOnly = [...MANAGED_IGNORED_PROJECT_DIR_NAMES]
    .filter((name) => !secretBearing.has(name))
    .map((name) => `${name}/`);
  return [...secretBearing, ...directoryOnly];
})();

/** Native transport using the retained resource argv grammar. */
export type RunNativeHubResource = (
  args: string[],
  workspaceId?: string,
  principal?: ResourceHubPrincipal,
) => Promise<string>;

export interface NativeHubResourcePullBatchRequest {
  key: string;
  kind: 'design_system' | 'plugin' | 'skill';
  resourceId: string;
  dir: string;
  ref: string;
}

export interface NativeHubResourceAdapterOptions {
  /** The project's source directory to publish (managed-project root). */
  resolveProjectDir: (projectId: string) => string | Promise<string>;
  /** Optional resource-index metadata for team project discovery/cards. */
  describeProject?: (projectId: string) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
  /** Where a member materializes pulled content. Defaults to the project dir. */
  resolvePullDir?: (projectId: string) => string | Promise<string>;
  /** (projectId, principal) → hub resourceId. Colon-free (routed as a path param). */
  resourceIdFor?: (projectId: string, principal?: ResourceHubPrincipal | null) => string;
  /** Hub resource kind (project / design_system / plugin / skill). */
  kind?: string;
  /**
   * Whether the caller currently has a team identity. Null/false → no-op, the
   * same single-identity gate the Hub adapter applies, so a personal / signed-out
   * session never publishes.
   */
  hasTeamIdentity: (
    principal?: ResourceHubPrincipal | null,
  ) => boolean | Promise<boolean>;
  /** Injectable transport runner; defaults to native Hub HTTP. */
  run?: RunNativeHubResource;
}

interface NativeHubVersionRecord {
  id?: string;
  version?: number;
  versionId?: string;
}

export interface NativeHubResourceSnapshotRecord {
  slug: string;
  name: string;
  kind: string;
  versionId: string;
  createdAt: string;
}

export function createNativeHubResourceAdapter(
  options: NativeHubResourceAdapterOptions,
): ResourcePublishAdapter {
  const resolvePullDir = options.resolvePullDir ?? options.resolveProjectDir;
  const resourceIdFor = options.resourceIdFor ?? projectResourceIdFor;
  const kind = options.kind ?? PROJECT_KIND;
  const runFor = (principal: ResourceHubPrincipal | null | undefined): RunNativeHubResource => {
    if (options.run) {
      const injected = options.run;
      return principal && resourceHubSessionReader(principal)
        ? (args, workspaceId) => injected(args, workspaceId, principal)
        : injected;
    }
    const reader = resourceHubSessionReader(principal);
    if (reader) {
      const native = createNativeHubCommandRunner({ readSession: reader });
      return (args, workspaceId) => native('resource', args, workspaceId);
    }
    // Persisted routing records cannot recover a user session after restart.
    // Foreground work must bind a freshly verified authority before scheduling.
    if (process.env.OD_MULTI_USER === '1') return async () => { throw new Error('captured native Hub authority is required'); };
    return defaultRunNativeHubResource;
  };

  async function gated<T>(
    principal: ResourceHubPrincipal | null | undefined,
    fn: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    return (await options.hasTeamIdentity(principal)) ? fn() : fallback;
  }

  return {
    publish({ projectId, principal }) {
      return gated(principal, async () => {
        const run = runFor(principal);
        const dir = await options.resolveProjectDir(projectId);
        const args = ['push', kind, resourceIdFor(projectId, principal), dir, '--ref', PUBLISHED_REF, '--json'];
        for (const name of MEMBER_MIRROR_PUSH_EXCLUDED_ENTRIES) {
          args.push('--exclude', name);
        }
        for (const prefix of MEMBER_MIRROR_EXCLUDED_PREFIXES) {
          args.push('--exclude-prefix', prefix);
        }
        const metadata = await options.describeProject?.(projectId);
        const resourceMetadata = kind === PROJECT_KIND
          ? { projectId, ...(metadata ?? {}) }
          : metadata;
        if (resourceMetadata && Object.keys(resourceMetadata).length > 0) {
          args.push('--metadata-json', JSON.stringify(resourceMetadata));
        }
        const out = await run(args, principal?.teamId);
        return parseVersion(out);
      }, null);
    },

    syncLatest({ projectId, principal }) {
      return gated(principal, async () => {
        const run = runFor(principal);
        // `head` reports the published version without downloading — a null
        // version means nothing is published yet.
        const out = await run(
          ['head', resourceIdFor(projectId, principal), '--ref', PUBLISHED_REF, '--json'],
          principal?.teamId,
        );
        return parseVersion(out);
      }, null);
    },

    async pull({ projectId, principal }) {
      return gated(principal, async () => {
        const run = runFor(principal);
        const dir = await resolvePullDir(projectId);
        const out = await run(
          ['pull', kind, resourceIdFor(projectId, principal), dir, '--ref', PUBLISHED_REF, '--json'],
          principal?.teamId,
        );
        const materialized = parseVersion(out);
        if (!materialized) {
          throw new Error(
            'native Hub resource pull response is missing the materialized version',
          );
        }
        return materialized;
      }, null);
    },

    async unpublish({ projectId, principal }) {
      await gated(principal, async () => {
        const run = runFor(principal);
        try {
          await run(
            ['remove', resourceIdFor(projectId, principal), '--json'],
            principal?.teamId,
          );
        } catch (error) {
          // Unpublish is a retraction toward one end state: "the hub no
          // longer serves this resource". A hub answer that the resource is
          // already absent IS that end state, so it must read as success.
          // Propagating it made retraction non-idempotent: an unshare whose
          // two hub writes (resource remove → team-projects catalog remove)
          // half-landed could then NEVER be completed — every retry died
          // re-removing the already-tombstoned resource, the catalog row
          // outlived it, and after a reinstall the retracted project revived
          // as a ghost team card (reproduced live on the feature-test hub,
          // 2026-07-27; 飞书 recvqA6qhV7St1).
          if (!isRetractedHubResourceError(error)) throw error;
        }
      }, undefined);
    },
  };
}

/**
 * True when the hub itself answered `resource_not_found` — its tombstone gate
 * refuses every resource-scoped call once `resources.deleted_at` is set.
 * `ref_not_found` can mean "live resource with nothing published yet", so it
 * must never be read as "this resource was retracted".
 */
export function isRetractedHubResourceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /resource_not_found/u.test(message);
}

/** Parse the `version` field out of a Native Hub resource response. Returns null
 *  when the field is absent or explicitly null (e.g. `head` on an unpublished
 *  resource), so callers treat "nothing published" as a clean empty result. */
function parseVersion(
  stdout: string,
): { version: number; versionId?: string } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as NativeHubVersionRecord;
  if (parsed.version == null) return null;
  if (typeof parsed.version !== 'number') {
    throw new Error('native Hub resource response has an invalid version');
  }
  const versionId = typeof parsed.versionId === 'string' && parsed.versionId.trim()
    ? parsed.versionId.trim()
    : typeof parsed.id === 'string' && parsed.id.trim()
      ? parsed.id.trim()
      : null;
  return {
    version: parsed.version,
    ...(versionId ? { versionId } : {}),
  };
}

export function parseNativeHubResourceSnapshot(stdout: string): NativeHubResourceSnapshotRecord | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<NativeHubResourceSnapshotRecord>;
    return typeof parsed.slug === 'string' && parsed.slug
      ? {
          slug: parsed.slug,
          name: typeof parsed.name === 'string' ? parsed.name : '',
          kind: typeof parsed.kind === 'string' ? parsed.kind : '',
          versionId: typeof parsed.versionId === 'string' ? parsed.versionId : '',
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
        }
      : null;
  } catch {
    return null;
  }
}

export const runNativeHubResourceCommand: RunNativeHubResource = (args, workspaceId) => {
  const timeoutMs = RESOURCE_COMMAND_TIMEOUTS_MS[args[0] ?? ''];
  return runNativeHubCommand('resource', args, workspaceId, undefined, timeoutMs !== undefined ? { timeoutMs } : {});
};

/** One native HTTP batch; explicit workspace and caller authority are retained. */
export function runNativeHubResourceBatchCommand(
  requests: readonly NativeHubResourcePullBatchRequest[],
  workspaceId: string,
): Promise<string> {
  return runNativeHubCommand('resource', ['pull-batch', '--requests-file', '-', '--json'], workspaceId, JSON.stringify({ requests }), { timeoutMs: RESOURCE_PULL_BATCH_TIMEOUT_MS });
}

const defaultRunNativeHubResource: RunNativeHubResource = runNativeHubResourceCommand;

/**
 * Whether this run should drive resource sharing through the native Hub
 * adapter instead of the in-process stub. An explicit
 * `OD_RESOURCE_TRANSPORT` wins; otherwise native Hub team/collaboration modes
 * imply the same transport for bytes and catalog rows.
 */
export function shouldUseNativeHubResourceTransport(env: NodeJS.ProcessEnv = process.env): boolean {
  if (workspaceContextSourceIsHub(env)) return true;
  const explicitTransport = env.OD_RESOURCE_TRANSPORT?.trim();
  if (explicitTransport) return explicitTransport === 'hub';
  return env.OD_TEAM_PROJECTS_TRANSPORT?.trim() === 'hub' ||
    env.OD_COLLAB_TRANSPORT?.trim() === 'hub';
}

/**
 * Derive the resource-identity gate from the one workspace context: does this
 * daemon's live Hub session currently belong to an ACTIVE member of the
 * project's team?
 *
 * `workspaceContextHasTeamIdentity` alone is not enough here. It only proves
 * the context can ADDRESS the resource hub — `workspaceType`/`workspaceId`/
 * `workspaceMemberId` all resolve — and those fields keep resolving for a
 * member B has already removed from the team; only `memberStatus` flips to
 * `'removed'`. The publish/pull/syncLatest/unpublish operations this gates all
 * use captured Hub authority. Without the explicit `memberStatus` check below, a member removed
 * from a team while their daemon keeps running would keep passing this gate
 * on every project they used to own, and an already-scheduled publish
 * would keep pushing their local edits to the
 * team's resource hub through a session that is still locally valid.
 *
 * `hasTeamIdentity` is re-evaluated fresh on every publish/pull/syncLatest/
 * unpublish attempt. The runtime supplies the immutable principal captured by
 * the request or project watch; it never re-targets through daemon-global
 * active Workspace state.
 */
export function contextHasTeamIdentity(context: WorkspaceCollabContext | null): boolean {
  return workspaceContextHasTeamIdentity(context) && context?.memberStatus === 'active';
}
