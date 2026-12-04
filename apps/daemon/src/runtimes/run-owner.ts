// F11c: `run.actor` is the sealed, key-bearing actor and lives only in the
// daemon process that started the Run — a hydrated Run (one read back from
// `runs/<id>/state.json` after a daemon restart) restores `actor: null` and
// keeps only `actorUserId`. Readers that only need to KNOW the owner — the
// per-user clone a GitLab-backed project resolves to, the owner's runtime home,
// the directory a run-input or memory check lives under — must go through
// `runOwnerIdentity`, so they answer the same after a restart as before it.
// Readers that need to ACT as the owner (lease a GitLab token, read a
// credential, push an own line) keep reading `run.actor` and fail explicitly
// when it is absent.

/** The non-secret owner shape every path-math reader accepts. */
export type RunOwnerIdentity = { hubUserId: string };

/**
 * Whose Run this is, for path resolution. The sealed actor when the Run is
 * live in this process; after hydration the persisted `actorUserId`, which is
 * the same hub user and all a clone, runtime-home or run-input path needs.
 * `null` for a Run nobody owns (single-user, background).
 */
export function runOwnerIdentity(
  run: { actor?: RunOwnerIdentity | null | undefined; actorUserId?: string | null | undefined } | null | undefined,
): RunOwnerIdentity | null {
  if (!run) return null;
  if (run.actor && typeof run.actor.hubUserId === 'string' && run.actor.hubUserId) return run.actor;
  if (typeof run.actorUserId === 'string' && run.actorUserId) return { hubUserId: run.actorUserId };
  return null;
}
