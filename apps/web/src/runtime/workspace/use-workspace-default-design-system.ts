/**
 * One shared store for each workspace's default design system, so the home
 * composer, the home banner, Settings → Workspace and the design-system list
 * agree the moment one of them changes it. One read per workspace per 30 s at
 * most; nothing is read without a workspace (single-user daemons keep the
 * per-user default in app-config and answer 404 here, which reads as "none").
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { WorkspaceDesignSystemDefaultResponse } from '@open-design/contracts';
import {
  fetchWorkspaceDesignSystemDefault,
  putWorkspaceDesignSystemDefault,
} from '../../providers/workspace-design-system-default';

const STALE_MS = 30_000;

export interface WorkspaceDefaultDesignSystemState {
  /** `null` until the first answer, and when none is set. */
  designSystemId: string | null;
  canEdit: boolean;
  /** An answer (or a definite "not available") has arrived. */
  loaded: boolean;
}

const EMPTY: WorkspaceDefaultDesignSystemState = { designSystemId: null, canEdit: false, loaded: false };
const states = new Map<string, WorkspaceDefaultDesignSystemState>();
const fetchedAt = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function set(workspaceId: string, next: WorkspaceDefaultDesignSystemState): void {
  states.set(workspaceId, next);
  emit();
}

function fromResponse(body: WorkspaceDesignSystemDefaultResponse): WorkspaceDefaultDesignSystemState {
  return { designSystemId: body.designSystemId, canEdit: body.canEdit, loaded: true };
}

function load(workspaceId: string, force = false): Promise<void> {
  const last = fetchedAt.get(workspaceId) ?? 0;
  if (!force && Date.now() - last < STALE_MS && states.get(workspaceId)?.loaded) return Promise.resolve();
  const pending = inflight.get(workspaceId);
  if (pending) return pending;
  const promise = fetchWorkspaceDesignSystemDefault(workspaceId)
    .then((body) => set(workspaceId, fromResponse(body)))
    .catch(() => {
      // Not available here (single-user, not a member, hub down): no default.
      // Keep a known answer if there was one.
      const current = states.get(workspaceId);
      set(workspaceId, current?.loaded ? current : { ...EMPTY, loaded: true });
    })
    .finally(() => {
      fetchedAt.set(workspaceId, Date.now());
      inflight.delete(workspaceId);
    });
  inflight.set(workspaceId, promise);
  return promise;
}

export function useWorkspaceDefaultDesignSystem(workspaceId: string | null): WorkspaceDefaultDesignSystemState {
  const state = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (workspaceId ? states.get(workspaceId) ?? EMPTY : EMPTY),
    () => EMPTY,
  );
  useEffect(() => {
    if (workspaceId) void load(workspaceId);
  }, [workspaceId]);
  return state;
}

/** Set (or with `null`, clear) the default; resolves to the server's answer. */
export async function setWorkspaceDefaultDesignSystem(
  workspaceId: string,
  designSystemId: string | null,
): Promise<WorkspaceDefaultDesignSystemState> {
  const body = await putWorkspaceDesignSystemDefault(workspaceId, designSystemId);
  const next = fromResponse(body);
  fetchedAt.set(workspaceId, Date.now());
  set(workspaceId, next);
  return next;
}

/** Test seam. */
export function resetWorkspaceDefaultDesignSystemStore(): void {
  states.clear();
  fetchedAt.clear();
  inflight.clear();
  emit();
}
