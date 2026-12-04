// F14d §8.2 (G6/J2) — pure state of the "Saved to team space" chip beside an
// assistant message's version chip. Driven by `GET /gitlab/status` after a
// `gitlab-sync-changed` event, never by parsing run diagnostics.
//
// `lastPushVersionId` is the LINE HEAD at push time (a later run, publish's
// combine commit, or a branch create moves it), so id-equality alone would
// leave every earlier message "saving…" forever. `ownHead` (the local head of
// the current line) tells whether everything on the line is saved.

export interface RunSyncChipSync {
  state: 'pushed' | 'pending' | 'failed';
  lastPushVersionId: string | null;
  /** Local head of the requester's current line (absent on an older daemon). */
  ownHead?: string | null;
  pushFailures: number;
  lastErrorCode: string | null;
}

export interface RunSyncChipInput {
  historyVersionId?: string | null;
  isGitLab: boolean;
  /** This message is the newest assistant message: the one whose version the push is about. */
  isLatest?: boolean;
  sync?: RunSyncChipSync | null;
}

export type RunSyncChipState = 'pushed' | 'pending' | 'failed' | null;

const SHA_RE = /^[0-9a-f]{40}$/u;

export function runSyncChipState(input: RunSyncChipInput): RunSyncChipState {
  if (!input.isGitLab) return null;
  const id = input.historyVersionId;
  if (typeof id !== 'string' || !SHA_RE.test(id)) return null;
  const latest = input.isLatest !== false;
  const sync = input.sync;
  if (!sync) return latest ? 'pending' : null;
  if (sync.lastPushVersionId === id) return 'pushed';
  const ownHead = typeof sync.ownHead === 'string' && SHA_RE.test(sync.ownHead) ? sync.ownHead : null;
  // Everything on the line is on GitLab: this version is an ancestor of the saved head.
  if (ownHead && sync.lastPushVersionId === ownHead) return 'pushed';
  if (!latest) return null;
  if (sync.state === 'failed' || sync.pushFailures > 0) return 'failed';
  return 'pending';
}
