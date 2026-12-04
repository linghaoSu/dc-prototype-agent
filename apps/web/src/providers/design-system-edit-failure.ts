// F14h §3.2 — surfacing a refused or unrecorded GitLab design-system edit.

/**
 * A GitLab-backed design-system edit was refused (`DS_CATALOGUE_STALE`) or not
 * recorded (`DS_GITLAB_SYNC_FAILED`). The catalogue mutation helpers keep
 * their `null`-on-failure contract and announce the reason here so the Team
 * version card can explain it and offer "Refresh from team".
 */
export const DESIGN_SYSTEM_EDIT_FAILED_EVENT = 'od:design-system-edit-failed';
export interface DesignSystemEditFailure {
  designSystemId: string;
  code: 'DS_CATALOGUE_STALE' | 'DS_GITLAB_SYNC_FAILED';
  message: string;
}

export async function announceDesignSystemEditFailure(designSystemId: string, resp: Response): Promise<void> {
  let code: unknown;
  let message: unknown;
  try {
    const body = await resp.clone().json();
    code = body?.error?.code;
    message = body?.error?.message;
  } catch {
    return;
  }
  if (code !== 'DS_CATALOGUE_STALE' && code !== 'DS_GITLAB_SYNC_FAILED') return;
  if (typeof window === 'undefined') return;
  const detail: DesignSystemEditFailure = { designSystemId, code, message: typeof message === 'string' ? message : code };
  window.dispatchEvent(new CustomEvent<DesignSystemEditFailure>(DESIGN_SYSTEM_EDIT_FAILED_EVENT, { detail }));
}
