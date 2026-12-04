// F14h §4.4 — the message-center local source for design-system updates:
// one entry per (design system, version) with a deep link into the workspace
// panel. Pure: the component feeds it `GET /api/design-systems/updates` and
// merges the result with the account messages; read state lives in the
// existing local read-ids store.

import type { DesignSystemDependentsResponse } from '@open-design/contracts';

import type { MessageCenterMessage } from '../../message-center-client';

export const DESIGN_SYSTEM_UPDATE_MESSAGE_TYPE = 'design-system-update';

export function designSystemUpdateMessageId(designSystemId: string, version: string): string {
  return `ds-update:${designSystemId}@${version}`;
}

export function designSystemUpdateDeepLink(designSystemId: string, version: string): string {
  return `#/settings/workspace/design-systems?ds=${encodeURIComponent(designSystemId)}&v=${encodeURIComponent(version)}`;
}

export interface DesignSystemUpdateCopy {
  title: (input: { title: string; version: string }) => string;
  body: (input: { title: string; version: string; count: number }) => string;
  cta: string;
}

/** One message per (dsId, version) that at least one project can move to; deduped, newest version first. */
export function designSystemUpdateMessages(systems: readonly DesignSystemDependentsResponse[], copy: DesignSystemUpdateCopy): MessageCenterMessage[] {
  const seen = new Set<string>();
  const out: MessageCenterMessage[] = [];
  for (const system of systems) {
    const latest = system.designSystem.latest;
    if (!latest) continue;
    const count = system.dependents.filter((d) => d.updateAvailable).length;
    if (count === 0) continue;
    const id = designSystemUpdateMessageId(system.designSystem.id, latest.version);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      messageKey: DESIGN_SYSTEM_UPDATE_MESSAGE_TYPE,
      audienceType: 'targeted',
      typeName: DESIGN_SYSTEM_UPDATE_MESSAGE_TYPE,
      title: copy.title({ title: system.designSystem.title, version: latest.version }),
      body: copy.body({ title: system.designSystem.title, version: latest.version, count }),
      ctaLabel: copy.cta,
      ctaUrl: designSystemUpdateDeepLink(system.designSystem.id, latest.version),
      publishedAt: new Date(latest.publishedAt).toISOString(),
      readAt: null,
    });
  }
  return out.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}
