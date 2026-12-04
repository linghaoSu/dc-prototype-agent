import type {
  CommentComponentRef,
  PageComponentInstance,
  PageComponentLib,
  PageComponentsResponse,
} from '@open-design/contracts';
import { parseDesignComponentRef } from '@open-design/contracts';

/**
 * Pure helpers for the viewer's component-annotation layer (H2): badge
 * labels, lib grouping, the comment component ref, and the per-project
 * layer preference. No DOM, no fetch — the bridge and the components consume
 * these.
 */

export type { PageComponentInstance, PageComponentLib, PageComponentsResponse };

/** `dao-style · 按钮` — what a badge and a chip show. */
export function componentBadgeLabel(component: Pick<PageComponentInstance, 'displayName' | 'libDisplayName'>): string {
  const lib = component.libDisplayName.trim();
  const name = component.displayName.trim();
  if (!lib || lib === name) return name;
  return `${lib} · ${name}`;
}

/** Labels the bridge paints, keyed by the attribute value. */
export function componentBadgeLabels(components: readonly PageComponentInstance[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const component of components) labels[component.ref] = componentBadgeLabel(component);
  return labels;
}

export type PageComponentsByLib = {
  lib: PageComponentLib;
  components: PageComponentInstance[];
  total: number;
};

export function groupPageComponentsByLib(page: Pick<PageComponentsResponse, 'libs' | 'components'>): PageComponentsByLib[] {
  const order = new Map(page.libs.map((lib, index) => [lib.id, index] as const));
  const groups = new Map<string, PageComponentsByLib>();
  for (const component of page.components) {
    let group = groups.get(component.lib);
    if (!group) {
      const lib = page.libs.find((entry) => entry.id === component.lib) ?? { id: component.lib, displayName: component.libDisplayName };
      group = { lib, components: [], total: 0 };
      groups.set(component.lib, group);
    }
    group.components.push(component);
    group.total += component.count;
  }
  return [...groups.values()].sort(
    (left, right) => (order.get(left.lib.id) ?? order.size) - (order.get(right.lib.id) ?? order.size),
  );
}

export function findPageComponent(
  page: Pick<PageComponentsResponse, 'components'> | null | undefined,
  ref: string | null | undefined,
): PageComponentInstance | null {
  if (!page || !ref) return null;
  return page.components.find((component) => component.ref === ref) ?? null;
}

/**
 * The ref a comment records when its anchor sits inside a component. Falls
 * back to the raw lib/name when the page catalogue is not loaded, so the
 * chip still renders something truthful.
 */
export function commentComponentRefFor(
  rawRef: string | null | undefined,
  page: Pick<PageComponentsResponse, 'components'> | null | undefined,
): CommentComponentRef | undefined {
  const parsed = parseDesignComponentRef(rawRef);
  if (!parsed) return undefined;
  const component = findPageComponent(page, `${parsed.lib}/${parsed.name}`);
  return {
    lib: parsed.lib,
    name: parsed.name,
    ...(component ? { displayName: component.displayName, libDisplayName: component.libDisplayName } : {}),
  };
}

export function commentComponentLabel(component: CommentComponentRef): string {
  return componentBadgeLabel({
    displayName: component.displayName ?? component.name,
    libDisplayName: component.libDisplayName ?? component.lib,
  });
}

/** The ref of a component instance the user pointed at, or null. */
export function componentRefFromAttribute(value: string | null | undefined): string | null {
  const parsed = parseDesignComponentRef(value);
  return parsed ? `${parsed.lib}/${parsed.name}` : null;
}

// ── Layer preference (per project, survives reloads) ───────────────────────

export const COMPONENT_MARKS_STORAGE_PREFIX = 'od:viewer:component-marks:';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function componentMarksStorageKey(projectId: string): string {
  return `${COMPONENT_MARKS_STORAGE_PREFIX}${projectId}`;
}

export function readComponentMarksPreference(projectId: string, store: StorageLike | null = storage()): boolean {
  if (!store) return false;
  try {
    return store.getItem(componentMarksStorageKey(projectId)) === '1';
  } catch {
    return false;
  }
}

export function writeComponentMarksPreference(projectId: string, enabled: boolean, store: StorageLike | null = storage()): void {
  if (!store) return;
  try {
    if (enabled) store.setItem(componentMarksStorageKey(projectId), '1');
    else store.removeItem(componentMarksStorageKey(projectId));
  } catch {
    // Preference only; a full or disabled storage must not break the viewer.
  }
}

// ── Badge placement in the host (card anchoring) ───────────────────────────

export type BadgeClickMessage = {
  type: 'od:component-badge-click';
  ref: string;
  odId?: string;
  selector?: string;
  /** Instance rect in the iframe's viewport coordinates. */
  rect: { x: number; y: number; width: number; height: number };
};

export function isBadgeClickMessage(data: unknown): data is BadgeClickMessage {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  if (record.type !== 'od:component-badge-click') return false;
  if (typeof record.ref !== 'string' || !parseDesignComponentRef(record.ref)) return false;
  const rect = record.rect as Record<string, unknown> | undefined;
  return !!rect && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key]));
}

/**
 * Where to put the card in host coordinates: below the instance when there
 * is room, else above; clamped to the host box.
 */
export function placeComponentCard(input: {
  iframeBox: { left: number; top: number; width: number; height: number };
  rect: { x: number; y: number; width: number; height: number };
  card: { width: number; height: number };
  gap?: number;
}): { left: number; top: number } {
  const gap = input.gap ?? 8;
  const anchorLeft = input.iframeBox.left + input.rect.x;
  const anchorTop = input.iframeBox.top + input.rect.y;
  const spaceBelow = input.iframeBox.top + input.iframeBox.height - (anchorTop + input.rect.height);
  const top = spaceBelow >= input.card.height + gap
    ? anchorTop + input.rect.height + gap
    : Math.max(input.iframeBox.top + gap, anchorTop - input.card.height - gap);
  const maxLeft = input.iframeBox.left + input.iframeBox.width - input.card.width - gap;
  const left = Math.max(input.iframeBox.left + gap, Math.min(anchorLeft, maxLeft));
  return { left: Math.round(left), top: Math.round(top) };
}
