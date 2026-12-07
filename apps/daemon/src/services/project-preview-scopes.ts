import { randomUUID } from 'node:crypto';
import type { RunActor, UserPrincipal } from '../auth/principal.js';

export function isPreviewDocumentLoad(fetchDestination: string | undefined, name: string): boolean {
  const destination = fetchDestination?.toLowerCase() ?? '';
  return ['document', 'iframe', 'frame', 'embed', 'object'].includes(destination) || /\.(?:html?|xhtml)$/iu.test(name);
}

/**
 * Preview scopes (B1/B2): the path segment `/api/projects/:id/preview/<scope>/`
 * is a bearer capability — sandboxed preview frames carry no cookie, so the
 * scope id alone authorizes their asset loads. To keep a leaked id from being
 * a standing credential, every scope records WHO it was minted for and WHAT
 * it was minted to show:
 *
 * - `holder` — `user` (a signed-in multi-user principal; only that user may
 *   renew it, and its current read access is re-checked while it serves),
 *   `local` (single-user / non-user request: the legacy behaviour), or
 *   `daemon` (a daemon-internal capture job — export render, spec snapshot,
 *   flow capture — that owns the scope's whole life and revokes it; nobody can
 *   renew it over HTTP).
 * - `historyVersionIds` — the project versions whose `.od-history/<id>/` trees
 *   the scope may read. Empty for an artifact preview, which reads only the
 *   previewed project's files.
 */
export type ProjectPreviewScopeHolder =
  | { readonly kind: 'user'; readonly hubUserId: string; readonly principal: UserPrincipal }
  | { readonly kind: 'local' }
  | { readonly kind: 'daemon'; readonly job: 'export' | 'spec-snapshot' | 'test' };

export type ProjectPreviewWorkspace = { workspaceId: string; workspaceMemberId: string };

export interface ProjectPreviewScopeMintOptions {
  readonly ttlMs?: number;
  readonly actor?: RunActor | null;
  /** Required: every caller states whose capability this is. */
  readonly holder: ProjectPreviewScopeHolder;
  /** Versions whose `.od-history/<id>/` tree this scope may read. */
  readonly historyVersionIds?: readonly string[];
}

export interface ProjectPreviewScopeView {
  readonly workspace: ProjectPreviewWorkspace | null;
  readonly actor: RunActor | null;
  readonly holder: ProjectPreviewScopeHolder;
  readonly historyVersionIds: readonly string[];
  /** Epoch ms until which the holder's last positive access decision is reused. */
  readonly holderVerifiedUntil: number;
}

export const PROJECT_PREVIEW_SCOPE_TTL_MS = 60 * 60 * 1000;
/** Longest a positive holder-access decision is reused for subresource loads. */
export const PREVIEW_HOLDER_ACCESS_CACHE_MS = 60 * 1000;
/** Version ids a history scope may name: a bounded, path-safe token. */
export const PREVIEW_HISTORY_VERSION_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/u;
export const PREVIEW_HISTORY_VERSIONS_MAX = 8;

export interface ProjectPreviewScopeRegistry {
  mint: (projectId: string, workspace: ProjectPreviewWorkspace | null | undefined, options: ProjectPreviewScopeMintOptions) => string;
  /**
   * Like `mint`, but reuses the live reusable scope for this exact (project,
   * workspace, holder) when one exists — **without renewing it**. Preview
   * reads must be byte-stable across refetches, and the scope's expiry is
   * serialized into the bridged document, so touching it here would change
   * the served bytes and reload the iframe just as a fresh id would.
   * Artifact purpose only: history scopes are always minted.
   *
   * `ttlMs` therefore applies only when this call has to create a new reusable
   * scope. Keeping an in-use scope alive is `renew`'s job, driven by the
   * client's explicit renewal request, whose response is not a document.
   */
  acquire: (projectId: string, workspace: ProjectPreviewWorkspace | null | undefined, options: Omit<ProjectPreviewScopeMintOptions, 'historyVersionIds'>) => string;
  revoke: (scope: string) => void;
  expiresAt: (projectId: string, scope: string) => number | undefined;
  /**
   * The expiry to embed in a served document — frozen for the scope's whole
   * life, unlike `expiresAt`, which `renew` moves. Use this for any body whose
   * bytes must stay identical across refetches; JSON responses keep using
   * `expiresAt`.
   */
  documentExpiresAt: (projectId: string, scope: string) => number | undefined;
  renew: (projectId: string, scope: string, options?: { readonly ttlMs?: number }) => number | undefined;
  validate: (projectId: string, scope: string) => boolean;
  resolve: (projectId: string, scope: string) => ProjectPreviewWorkspace | null | undefined;
  resolveActor: (projectId: string, scope: string) => RunActor | null | undefined;
  /** Holder, purpose and access-cache state of a live scope; `undefined` when gone. */
  describe: (projectId: string, scope: string) => ProjectPreviewScopeView | undefined;
  /**
   * #71: write every later change through `persistence` and serve the scopes
   * it still holds (a daemon restart keeps open previews working). Called once,
   * after the SQLite handle opens and before any request is served; a scope
   * already in memory wins over a stored one with the same id. Returns how many
   * stored scopes were restored.
   */
  attachPersistence: (persistence: ProjectPreviewScopePersistence) => number;
  /**
   * Record a positive holder-access decision (reused for at most
   * `PREVIEW_HOLDER_ACCESS_CACHE_MS`). A renewing request may hand in its own,
   * newer principal for the same hub user so later re-checks use the key the
   * holder presents today.
   */
  noteHolderVerified: (projectId: string, scope: string, principal?: UserPrincipal) => void;
}

type Entry = {
  projectId: string;
  workspace: ProjectPreviewWorkspace | null;
  actor: RunActor | null;
  holder: ProjectPreviewScopeHolder;
  historyVersionIds: readonly string[];
  holderVerifiedUntil: number;
  reusable: boolean;
  expiresAt: number;
  documentExpiresAt: number;
};

function holderKey(holder: ProjectPreviewScopeHolder): string {
  if (holder.kind === 'user') return `user\u0000${holder.hubUserId}`;
  if (holder.kind === 'daemon') return `daemon\u0000${holder.job}`;
  return 'local';
}

function workspaceKey(workspace: ProjectPreviewWorkspace | null): string {
  return workspace ? `${workspace.workspaceId}\u0000${workspace.workspaceMemberId}` : '';
}

/**
 * A scope as the persistence layer hands it back on boot: holder and actor
 * already rebuilt, ready to serve. `holderVerifiedUntil` is not part of it — a
 * restored scope has never been re-checked by this process.
 */
export interface PersistedProjectPreviewScope {
  readonly scope: string;
  readonly projectId: string;
  readonly workspace: ProjectPreviewWorkspace | null;
  readonly actor: RunActor | null;
  readonly holder: ProjectPreviewScopeHolder;
  readonly historyVersionIds: readonly string[];
  readonly reusable: boolean;
  readonly expiresAt: number;
  readonly documentExpiresAt: number;
}

/**
 * #71 — where a registry writes its scopes so they outlive the process. The
 * registry's memory stays the first-level answer for every read; only state
 * changes reach this port. The store decides which holders it can rebuild on
 * boot (`save` is a no-op for the others) and drops what it cannot rebuild.
 */
export interface ProjectPreviewScopePersistence {
  /** Scopes still serving at `at` (inside `graceUntil`), holders rebuilt. */
  load(at: number): PersistedProjectPreviewScope[];
  save(scope: PersistedProjectPreviewScope, timing: { readonly createdAt: number; readonly graceUntil: number }): void;
  renew(scope: string, timing: { readonly expiresAt: number; readonly graceUntil: number }): void;
  rebindHolder(scope: string, holder: ProjectPreviewScopeHolder): void;
  delete(scope: string): void;
}

export interface ProjectPreviewScopeRegistryOptions {
  now?: () => number;
  /**
   * How long an expired scope keeps serving (and describing itself) after
   * `expiresAt`. Zero for project previews (the client renews the same scope
   * in time). Design-system previews use a grace so that, when a holder comes
   * back to a long-open picker after the hour, the thumbnails already on screen
   * keep loading while the client swaps to the new scope the renewal issued.
   * A graced scope is never reused by `acquire` and cannot be `renew`ed.
   */
  graceMs?: number;
}

export function createProjectPreviewScopeRegistry(options: ProjectPreviewScopeRegistryOptions = {}): ProjectPreviewScopeRegistry {
  // Read the clock through the global each time (a test may replace `Date`).
  const now = options.now ?? (() => Date.now());
  const graceMs = Math.max(0, options.graceMs ?? 0);
  const scopes = new Map<string, Entry>();
  let persistence: ProjectPreviewScopePersistence | null = null;

  /** Write-through is best-effort: a failed write costs restart survival, never the request. */
  function persist(what: string, write: (store: ProjectPreviewScopePersistence) => void): void {
    if (!persistence) return;
    try {
      write(persistence);
    } catch (error) {
      console.warn(`[preview-scopes] ${what} not persisted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function pruneExpired(at = now()) {
    for (const [scope, entry] of scopes) {
      if (entry.expiresAt + graceMs <= at) scopes.delete(scope);
    }
  }

  /** The entry while it may still serve: unexpired, or expired within the grace. */
  function live(projectId: string, scope: string): Entry | undefined {
    const key = String(scope || '');
    const entry = scopes.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt + graceMs <= now()) {
      scopes.delete(key);
      return undefined;
    }
    if (entry.projectId !== String(projectId)) return undefined;
    return entry;
  }

  /** The entry only while unexpired: what may be reused or renewed. */
  function current(projectId: string, scope: string): Entry | undefined {
    const entry = live(projectId, scope);
    return entry && entry.expiresAt > now() ? entry : undefined;
  }

  // A scope is either one-shot or reusable, and the two must never be
  // confused. One-shot scopes belong to a single job that owns their whole
  // lifetime -- a screenshot/PDF export mints one for the render and `revoke`s
  // it in its `finally`. Reusable scopes belong to whatever live preview is
  // currently showing an artifact and are released only by expiry.
  //
  // The distinction has to live on the ENTRY, not on the call site: `acquire`
  // searches by (project, workspace, holder), and an export shares the first
  // two with the preview it runs alongside. Without a marker, a preview could
  // adopt an export's scope and lose it the moment that export finished.
  function create(
    projectId: string,
    workspace: ProjectPreviewWorkspace | null,
    opts: ProjectPreviewScopeMintOptions,
    reusable: boolean,
  ): string {
    if (!opts?.holder) throw new Error('preview scope holder is required');
    pruneExpired();
    const scope = randomUUID();
    const createdAt = now();
    const expiresAt = createdAt + (opts.ttlMs ?? PROJECT_PREVIEW_SCOPE_TTL_MS);
    const entry: Entry = {
      projectId: String(projectId),
      workspace,
      actor: opts.actor ?? null,
      holder: opts.holder,
      historyVersionIds: Object.freeze([...new Set(opts.historyVersionIds ?? [])]),
      // A freshly minted scope was authorized by the minting request itself.
      holderVerifiedUntil: createdAt + PREVIEW_HOLDER_ACCESS_CACHE_MS,
      reusable,
      expiresAt,
      // The expiry this scope's DOCUMENTS report, frozen at creation.
      // `expiresAt` floats as the client renews; anything embedded in a served
      // body must not, or the same artifact comes back with different bytes and
      // the iframe reloads. The host only needs this as the seed for its first
      // renewal — every renewal after that is driven by the renew response.
      documentExpiresAt: expiresAt,
    };
    scopes.set(scope, entry);
    persist('mint', (store) => store.save(persistedView(scope, entry), { createdAt, graceUntil: expiresAt + graceMs }));
    return scope;
  }

  function persistedView(scope: string, entry: Entry): PersistedProjectPreviewScope {
    return {
      scope,
      projectId: entry.projectId,
      workspace: entry.workspace,
      actor: entry.actor,
      holder: entry.holder,
      historyVersionIds: entry.historyVersionIds,
      reusable: entry.reusable,
      expiresAt: entry.expiresAt,
      documentExpiresAt: entry.documentExpiresAt,
    };
  }

  return {
    mint(projectId, workspace, opts) {
      return create(projectId, workspace ?? null, opts, false);
    },
    // Reuse the live scope for this exact (project, workspace, holder) instead
    // of minting a new one, and do NOT renew it while doing so. The preview
    // transport injects the scope into a `<base href>` AND serializes its
    // expiry into the bridge script, so anything that moves per request --
    // a fresh id or a bumped expiry -- makes the SAME artifact serve different
    // bytes every read: the web client rebuilds its srcDoc, React assigns a
    // new string, and the iframe reloads; the artifact visibly disappears and
    // comes back (OPEND-2283).
    acquire(projectId, workspace, opts) {
      pruneExpired();
      const wantedProject = String(projectId);
      const wantedWorkspace = workspaceKey(workspace ?? null);
      const wantedHolder = holderKey(opts.holder);
      const wantedActor = opts.actor?.hubUserId ?? '';
      for (const [scope, entry] of scopes) {
        // A one-shot scope's owner will revoke it; adopting it here would let
        // that teardown blank a preview that is still using it.
        if (!entry.reusable) continue;
        // An expired scope in its grace still serves but is not handed out again.
        if (entry.expiresAt <= now()) continue;
        if (entry.projectId !== wantedProject) continue;
        if (workspaceKey(entry.workspace) !== wantedWorkspace) continue;
        if (holderKey(entry.holder) !== wantedHolder) continue;
        if ((entry.actor?.hubUserId ?? '') !== wantedActor) continue;
        if (entry.historyVersionIds.length > 0) continue;
        return scope;
      }
      return create(projectId, workspace ?? null, opts, true);
    },
    revoke(scope) {
      const key = String(scope || '');
      if (scopes.delete(key)) persist('revoke', (store) => store.delete(key));
    },
    documentExpiresAt(projectId, scope) {
      const entry = live(projectId, scope);
      return entry ? entry.documentExpiresAt : undefined;
    },
    expiresAt(projectId, scope) {
      return live(projectId, scope)?.expiresAt;
    },
    renew(projectId, scope, opts = {}) {
      const entry = current(projectId, scope);
      if (!entry) return undefined;
      entry.expiresAt = now() + (opts.ttlMs ?? PROJECT_PREVIEW_SCOPE_TTL_MS);
      const expiresAt = entry.expiresAt;
      persist('renew', (store) => store.renew(String(scope), { expiresAt, graceUntil: expiresAt + graceMs }));
      return entry.expiresAt;
    },
    validate(projectId, scope) {
      return live(projectId, scope) !== undefined;
    },
    resolve(projectId, scope) {
      const entry = live(projectId, scope);
      return entry ? entry.workspace : undefined;
    },
    resolveActor(projectId, scope) {
      const entry = live(projectId, scope);
      return entry ? entry.actor : undefined;
    },
    describe(projectId, scope) {
      const entry = live(projectId, scope);
      if (!entry) return undefined;
      return {
        workspace: entry.workspace,
        actor: entry.actor,
        holder: entry.holder,
        historyVersionIds: entry.historyVersionIds,
        holderVerifiedUntil: entry.holderVerifiedUntil,
      };
    },
    noteHolderVerified(projectId, scope, principal) {
      const entry = live(projectId, scope);
      if (!entry) return;
      entry.holderVerifiedUntil = now() + PREVIEW_HOLDER_ACCESS_CACHE_MS;
      if (
        principal
        && entry.holder.kind === 'user'
        && principal.kind === 'user'
        && principal.hubUserId === entry.holder.hubUserId
      ) {
        entry.holder = { kind: 'user', hubUserId: principal.hubUserId, principal };
        const holder = entry.holder;
        persist('holder', (store) => store.rebindHolder(String(scope), holder));
      }
    },
    attachPersistence(store) {
      if (persistence) throw new Error('preview scope persistence is already attached');
      persistence = store;
      let restored = 0;
      const at = now();
      for (const row of store.load(at)) {
        if (scopes.has(row.scope)) continue;
        scopes.set(row.scope, {
          projectId: row.projectId,
          workspace: row.workspace,
          actor: row.actor,
          holder: row.holder,
          historyVersionIds: Object.freeze([...row.historyVersionIds]),
          // Never re-checked by this process: the next load re-asks the hub.
          holderVerifiedUntil: 0,
          reusable: row.reusable,
          expiresAt: row.expiresAt,
          documentExpiresAt: row.documentExpiresAt,
        });
        restored += 1;
      }
      return restored;
    },
  };
}

/** Outcome of re-checking a holder's current read access to the scope's project. */
export type PreviewHolderAccessDecision = 'allowed' | 'denied' | 'unavailable';

export type PreviewHolderAccessCheck = (input: {
  readonly holder: Extract<ProjectPreviewScopeHolder, { kind: 'user' }>;
  readonly projectId: string;
  readonly workspace: ProjectPreviewWorkspace | null;
}) => Promise<PreviewHolderAccessDecision>;
