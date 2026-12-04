// F14i: connect creates a new repository from the existing project's history.

export type ConnectSheetPhase =
  | { kind: 'picking' }
  | { kind: 'connecting' }
  | { kind: 'error'; code: string; message: string };

export type ConnectSheetMode =
  | 'picker'     // A
  | 'need-scope' // B (428)
  | 'teams-unavailable' // C (hub 503 — surfaced by the picker itself, this sheet only disables the CTA)
  | 'failed'     // E
  | 'error';     // any other refusal

export interface ConnectSheetView {
  mode: ConnectSheetMode;
  /** The CTA ("Move") is disabled: no namespace chosen yet, or a request is in flight. */
  ctaDisabled: boolean;
  ctaBusy: boolean;
  /** i18n key for the failed-state title sentence; null outside `failed`/`error`. */
  reasonKey:
    | 'gitlabRepository.forbidden'
    | 'gitlabRepository.nameTaken'
    | 'gitlabRepository.historyMoved'
    | 'gitlabRepository.failed'
    | null;
}

/**
 * `namespace` is the current `GitLabNamespacePicker` value; `kind: 'managed'`
 * (no usable GitLab identity) and `kind: 'personal'` both count as "nothing
 * chosen yet" only when the picker has not resolved — the sheet's CTA needs an
 * actual `personal` or `group` choice, which `connectRequestBody` also enforces.
 */
export function connectSheetView(phase: ConnectSheetPhase, namespace: { kind: 'personal' | 'group' | 'managed' } | null): ConnectSheetView {
  const hasNamespace = namespace?.kind === 'personal' || namespace?.kind === 'group';
  if (phase.kind === 'error') {
    return {
      mode: phase.code === 'GITLAB_SCOPE_UPGRADE_REQUIRED' ? 'need-scope' : failedOrError(phase.code),
      ctaDisabled: !hasNamespace || phase.code === 'GITLAB_SCOPE_UPGRADE_REQUIRED',
      ctaBusy: false,
      reasonKey: reasonKeyForCode(phase.code),
    };
  }
  return {
    mode: 'picker',
    ctaDisabled: !hasNamespace || phase.kind === 'connecting',
    ctaBusy: phase.kind === 'connecting',
    reasonKey: null,
  };
}

function failedOrError(code: string): ConnectSheetMode {
  return code === 'GITLAB_CONNECT_ALREADY_GITLAB' || code === 'GITLAB_CONNECT_IMPORTED_FOLDER'
    || code === 'GITLAB_CONNECT_FORBIDDEN' || code === 'GITLAB_CONNECT_NOT_OWNER_COPY'
    || code === 'GITLAB_CONNECT_HISTORY_INVALID' || code === 'SCAFFOLD_IN_PROGRESS'
    ? 'error'
    : 'failed';
}

function reasonKeyForCode(code: string): ConnectSheetView['reasonKey'] {
  if (code === 'GITLAB_MAINTAINER_REQUIRED' || code === 'GITLAB_FORBIDDEN' || code === 'GITLAB_CONNECT_FORBIDDEN') return 'gitlabRepository.forbidden';
  if (code === 'GITLAB_PROJECT_EXISTS') return 'gitlabRepository.nameTaken';
  if (code === 'HISTORY_REF_MOVED') return 'gitlabRepository.historyMoved';
  return 'gitlabRepository.failed';
}

/**
 * The item at `DesignFilesPanel`'s project menu / `RecentProjectsStrip`'s card
 * menu is eligible for the lifecycle sheet when Native Hub/GitLab is the
 * configured authority and the project can be connected. Login and GitLab
 * scope are sheet states; they never enable a direct resource mutation.
 */
export function connectMenuVisible(input: {
  multiUser: boolean;
  isGitLabBacked: boolean;
  isImportedFolder: boolean;
  ownedByViewer: boolean;
}): boolean {
  return input.multiUser && !input.isGitLabBacked && !input.isImportedFolder && input.ownedByViewer;
}

/**
 * Whether Native Hub/GitLab owns project lifecycle for this surface. Access
 * readiness is deliberately absent: pending, signed-out and insufficient-
 * scope states still route to the sheet, which renders the explicit remedy.
 */
export function connectMenuRoutesToSheet(lifecycleAuthorityAvailable: boolean): boolean {
  return lifecycleAuthorityAvailable;
}
