// H4 — page facts the requirement spec reads: `data-od-id` sets and the H2
// component mark on (or above) an element. cheerio, like
// `design-components/recognize.ts`, so both read the same DOM.

import { load } from 'cheerio';
import {
  designComponentLibDisplayName,
  parseDesignComponentRef,
  type ComponentRef,
  type DesignComponentCatalog,
} from '@open-design/contracts';

export interface PageFacts {
  elementIds: Set<string>;
  /** Component the element itself or its nearest ancestor is marked with. */
  componentFor: (elementId: string) => ComponentRef | null;
}

export function readPageFacts(html: string, catalog: DesignComponentCatalog | null): PageFacts {
  const $ = load(html);
  const elementIds = new Set<string>();
  $('[data-od-id]').each((_, element) => {
    const id = $(element).attr('data-od-id');
    if (typeof id === 'string' && id.length > 0) elementIds.add(id);
  });
  const entries = new Map((catalog?.entries ?? []).map((entry) => [entry.ref, entry] as const));
  const componentFor = (elementId: string): ComponentRef | null => {
    let found: ComponentRef | null = null;
    $('[data-od-id]').each((_, element) => {
      if (found || $(element).attr('data-od-id') !== elementId) return;
      const marked = $(element).closest('[data-od-component]');
      const ref = parseDesignComponentRef(marked.attr('data-od-component'));
      if (!ref) return;
      const entry = entries.get(`${ref.lib}/${ref.name}`);
      found = {
        lib: ref.lib,
        name: ref.name,
        ...(entry?.displayName ? { displayName: entry.displayName } : {}),
        ...(catalog ? { libDisplayName: designComponentLibDisplayName(catalog, ref.lib) } : {}),
      };
    });
    return found;
  };
  return { elementIds, componentFor };
}

export function collectElementIds(html: string): Set<string> {
  return readPageFacts(html, null).elementIds;
}
