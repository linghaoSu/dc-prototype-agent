import { useSyncExternalStore } from 'react';
import type { ChatRequirementsDocRef } from '@open-design/contracts';

/**
 * Document-first — "先写需求文档" on the home page's new-project composer.
 * The toggle sits beside the composer; when a project is created from home
 * with it on, the Home → ProjectView first-message hand-off carries
 * `requirementsDoc: { mode: 'author' }`, so the very first run writes the
 * requirements document instead of designing pages.
 */

let requirementsFirst = false;
const listeners = new Set<() => void>();

export function setHomeRequirementsFirst(value: boolean): void {
  if (requirementsFirst === value) return;
  requirementsFirst = value;
  for (const listener of listeners) listener();
}

export function useHomeRequirementsFirst(): boolean {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => requirementsFirst,
    () => false,
  );
}

const key = (projectId: string) => `od:auto-send-requirements:${projectId}`;

/** Called by the home hand-off when it creates the project: records (and resets) the toggle for that project. */
export function stampAutoSendRequirements(projectId: string): void {
  try {
    if (requirementsFirst) window.sessionStorage.setItem(key(projectId), 'author');
    else window.sessionStorage.removeItem(key(projectId));
  } catch { /* sessionStorage unavailable: the run is an ordinary one */ }
  setHomeRequirementsFirst(false);
}

/** What the first auto-sent message of `projectId` does with the requirements document, if anything. */
export function readAutoSendRequirements(projectId: string): ChatRequirementsDocRef | null {
  try {
    return window.sessionStorage.getItem(key(projectId)) === 'author' ? { mode: 'author' } : null;
  } catch {
    return null;
  }
}

export function clearAutoSendRequirements(projectId: string): void {
  try { window.sessionStorage.removeItem(key(projectId)); } catch { /* ignore */ }
}
