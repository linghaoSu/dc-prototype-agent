/**
 * `od tools design-systems link-sketch`: propose which Sketch symbols each
 * `components.manifest.json` component was drawn from, and (on request) record
 * them as `components[].sketch.{families,symbolIds}` plus `source.sketch`.
 *
 * Deterministic and conservative:
 * - A Sketch *family* is a name prefix: the first segment of a symbol's name
 *   (`Button / 01_Big / 01_Primary@1_normal` → `Button`), or the first two
 *   (`Form Elements / Radio`). A family is the unit that links to one component.
 * - `components[].sketch.families` is authoritative (`declared`, confidence 1):
 *   every symbol under a declared prefix belongs to that component; the longest
 *   declared prefix wins. The owner may write families by hand to map what no
 *   name rule finds (`Dropdown List` → select), and a rerun picks up new
 *   symbols of a family by itself.
 * - Remaining symbols: the first-segment family's normalised name is compared
 *   with each component's `name`, `tag` (without `dao-`) and `displayName` —
 *   exact (0.9), tag / display name (0.85), singular/plural folded (0.8).
 *   Nothing fuzzier. When no component matches the first segment, second
 *   segments are matched the same way (0.1 lower) and reported as
 *   suggestions only — they are often composites (`License / Button`).
 * - A family that matches more than one component at its best confidence is
 *   ambiguous: reported with its candidates, never linked.
 * - Never adds or removes a component; never removes a recorded id or family;
 *   a symbol already recorded on one component is never added to another.
 *
 * Every output list is sorted, so the same inputs give the same bytes.
 */

import {
  isUnderSketchFamily,
  normalizeSketchFamilyPrefix,
  sketchIgnoredFamilyPrefixes,
  type ComponentsManifestSketchSource,
} from '@open-design/contracts';

export const LINK_SKETCH_SCHEMA = 'od-ds-link-sketch/v1';

/** The parts of an `od-sketch-extract/v1` extraction the linker reads. */
export interface LinkSketchExtract {
  generator: { version: string };
  /** `label` since extractor 1.1.0; `name` (file name) before. */
  file: { label?: string; name?: string; sha256: string; sizeBytes: number };
  symbols: Array<{ id: string; name: string }>;
}

export type LinkSketchMethod = 'declared' | 'name' | 'tag' | 'display-name' | 'plural';

const CONFIDENCE: Record<LinkSketchMethod, number> = {
  declared: 1,
  name: 0.9,
  tag: 0.85,
  'display-name': 0.85,
  plural: 0.8,
};
/** Matching on the second name segment is one step less certain. */
const SUB_FAMILY_PENALTY = 0.1;

export interface LinkSketchFamilyMatch {
  /** Name prefix, segments joined by ` / `. */
  family: string;
  method: LinkSketchMethod;
  confidence: number;
  /** Symbols of the family this component gets (excludes ids recorded on another component), sorted. */
  symbolIds: string[];
  /** Ids in `symbolIds` not yet recorded on the component. */
  newSymbolIds: string[];
}

export interface LinkSketchComponentResult {
  index: number;
  name: string;
  lib: string | null;
  recordedSymbolIds: string[];
  recordedFamilies: string[];
  /** Recorded ids the extraction does not contain (kept; lint reports them). */
  missingSymbolIds: string[];
  /** Declared families with no symbol in the extraction (kept; lint reports them). */
  missingFamilies: string[];
  matches: LinkSketchFamilyMatch[];
  /** What the component holds after `--write`: recorded ∪ matched, sorted. */
  proposedSymbolIds: string[];
  proposedFamilies: string[];
}

export interface LinkSketchAmbiguousFamily {
  family: string;
  symbolCount: number;
  confidence: number;
  method: LinkSketchMethod;
  candidates: Array<{ index: number; name: string; method: LinkSketchMethod }>;
}

export interface LinkSketchUnmatchedFamily {
  family: string;
  symbolCount: number;
  symbolIds: string[];
  /** Up to five symbol names, sorted, to show what the family is. */
  sampleNames: string[];
}

export interface LinkSketchSuggestion {
  index: number;
  name: string;
  family: string;
  method: LinkSketchMethod;
  confidence: number;
  symbolCount: number;
}

export interface LinkSketchReport {
  schemaVersion: typeof LINK_SKETCH_SCHEMA;
  source: ComponentsManifestSketchSource;
  /** `source.sketch` the manifest records today, if any. */
  previousSource: ComponentsManifestSketchSource | null;
  summary: {
    components: number;
    componentsMatched: number;
    componentsUnmatched: number;
    symbols: number;
    familiesMatched: number;
    familiesAmbiguous: number;
    familiesUnmatched: number;
    symbolsMatched: number;
    symbolsAmbiguous: number;
    symbolsUnmatched: number;
    /** Symbols under a `sketchIgnoredFamilies` prefix (and no declared family): deliberately not components. */
    symbolsIgnored: number;
    /** Ids `--write` would add across all components. */
    symbolIdsToAdd: number;
    missingRecordedSymbolIds: number;
    missingDeclaredFamilies: number;
  };
  /** Components with at least one matched family, by manifest index. */
  matched: LinkSketchComponentResult[];
  /** Manifest components no family matched. */
  unmatchedComponents: Array<{ index: number; name: string; lib: string | null; missingSymbolIds: string[]; missingFamilies: string[] }>;
  ambiguous: LinkSketchAmbiguousFamily[];
  /** Families no component matched — candidates for new components (or design-only ones). */
  unmatchedFamilies: LinkSketchUnmatchedFamily[];
  /** `sketchIgnoredFamilies` prefixes that hold symbols in this extraction, with their counts. */
  ignoredFamilies: Array<{ family: string; symbolCount: number }>;
  /**
   * Second-segment name matches inside unmatched families (`Form Elements /
   * Radio` → radio). Never written: add the family to the component's
   * `sketch.families` to accept one.
   */
  suggestions: LinkSketchSuggestion[];
  /**
   * False when the manifest has no `source` object: `--write` then records the
   * component links but not `source.sketch` (it never invents `source`'s
   * required `componentsHtml`).
   */
  sourceRecordable: boolean;
  /** Whether `--write` would change the manifest. */
  changes: boolean;
}

type ManifestComponentLike = {
  name?: unknown;
  tag?: unknown;
  lib?: unknown;
  displayName?: unknown;
  sketch?: { symbolIds?: unknown; families?: unknown } | null;
};

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort(compare);

/** Trimmed name segments: `Button / 01_Big / x` → `['Button', '01_Big', 'x']`. */
export function sketchNameSegments(name: string): string[] {
  return name.split('/').map((segment) => segment.trim());
}

/** First segment of a Sketch symbol name: `Button / 01_Big / x` → `Button`. */
export function sketchSymbolFamily(name: string): string {
  return sketchNameSegments(name)[0] ?? '';
}


/**
 * `01_Primary @hover` → `primary`; `Key-Value-Editor` → `key-value-editor`;
 * `Action Icon` → `action-icon`; `dao-button` → `dao-button`; `01_按钮 @hover`
 * → `按钮`. NFKC first, so full-width forms match their ASCII spelling. A
 * name with no letter or digit normalises to `''`, which matches nothing.
 */
export function normalizeSketchName(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/@.*$/u, '')
    .replace(/^[\s\p{N}._-]+(?=\p{L})/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

/**
 * Folds the last word to its singular: `tabs` → `tab`, `entries` → `entry`,
 * `boxes` → `box`. Words ending in `ss`, `us`, `is` or `ws` (`class`,
 * `status`, `analysis`, `news`) and words with no Latin `s` ending stay.
 */
export function foldPlural(normalized: string): string {
  const words = normalized.split('-');
  const last = words.pop() ?? '';
  let folded = last;
  if (last.length > 4 && last.endsWith('ies')) folded = `${last.slice(0, -3)}y`;
  else if (last.length > 4 && /(?:x|ch|sh|ss|us|z)es$/u.test(last)) folded = last.slice(0, -2);
  else if (last.length > 3 && last.endsWith('s') && !/(?:ss|us|is|ws)$/u.test(last)) folded = last.slice(0, -1);
  return [...words, folded].join('-');
}

function componentKeys(component: ManifestComponentLike): Array<{ key: string; method: LinkSketchMethod }> {
  const keys: Array<{ key: string; method: LinkSketchMethod }> = [];
  if (typeof component.name === 'string') keys.push({ key: normalizeSketchName(component.name), method: 'name' });
  if (typeof component.tag === 'string') keys.push({ key: normalizeSketchName(component.tag.replace(/^dao-/u, '')), method: 'tag' });
  if (typeof component.displayName === 'string') keys.push({ key: normalizeSketchName(component.displayName), method: 'display-name' });
  return keys.filter((entry) => entry.key.length > 0);
}

/** The best (highest-confidence) way a name segment matches a component, or null. */
function matchSegment(segmentKey: string, component: ManifestComponentLike): LinkSketchMethod | null {
  if (!segmentKey) return null;
  let best: LinkSketchMethod | null = null;
  const consider = (method: LinkSketchMethod) => {
    if (best === null || CONFIDENCE[method] > CONFIDENCE[best]) best = method;
  };
  for (const { key, method } of componentKeys(component)) {
    if (key === segmentKey) consider(method);
    else if (foldPlural(key) === foldPlural(segmentKey)) consider('plural');
  }
  return best;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0) : [];
}

const recordedIds = (component: ManifestComponentLike): string[] => stringList(component.sketch?.symbolIds);
const recordedFamilies = (component: ManifestComponentLike): string[] => stringList(component.sketch?.families).map(normalizeSketchFamilyPrefix);

export function sketchSourceFromExtract(extract: LinkSketchExtract, extractedAt?: string): ComponentsManifestSketchSource {
  return {
    kind: 'sketch',
    label: (extract.file.label ?? extract.file.name ?? '').replace(/\.sketch$/iu, ''),
    sha256: extract.file.sha256,
    bytes: extract.file.sizeBytes,
    extractorVersion: extract.generator.version,
    ...(extractedAt ? { extractedAt } : {}),
  };
}

interface Candidate {
  index: number;
  method: LinkSketchMethod;
}

export function linkSketchToManifest(
  manifest: { components?: unknown; source?: unknown },
  extract: LinkSketchExtract,
  options: { extractedAt?: string } = {},
): LinkSketchReport {
  const components: ManifestComponentLike[] = Array.isArray(manifest.components)
    ? manifest.components.map((raw) => (raw && typeof raw === 'object' ? raw as ManifestComponentLike : {}))
    : [];
  const nameOf = (index: number) => {
    const name = components[index]?.name;
    return typeof name === 'string' && name ? name : `#${index}`;
  };
  const libOf = (index: number) => {
    const lib = components[index]?.lib;
    return typeof lib === 'string' && lib ? lib : null;
  };

  const symbols = [...extract.symbols].sort((a, b) => compare(a.id, b.id));
  const symbolIdSet = new Set(symbols.map((symbol) => symbol.id));
  /** id → component index that records it (first one wins; lint reports duplicates). */
  const recordedOwner = new Map<string, number>();
  components.forEach((component, index) => {
    for (const id of recordedIds(component)) if (!recordedOwner.has(id)) recordedOwner.set(id, index);
  });

  const matches = new Map<number, Map<string, LinkSketchFamilyMatch>>();
  const link = (index: number, family: string, method: LinkSketchMethod, confidence: number, ids: string[]) => {
    const own = new Set(recordedIds(components[index]!));
    // A symbol another component records stays with that component.
    const mine = ids.filter((id) => (recordedOwner.get(id) ?? index) === index);
    if (mine.length === 0) return;
    const byFamily = matches.get(index) ?? new Map<string, LinkSketchFamilyMatch>();
    const existing = byFamily.get(family);
    const all = sorted([...(existing?.symbolIds ?? []), ...mine]);
    byFamily.set(family, { family, method, confidence, symbolIds: all, newSymbolIds: all.filter((id) => !own.has(id)) });
    matches.set(index, byFamily);
  };
  const ambiguous: LinkSketchAmbiguousFamily[] = [];
  const reportAmbiguous = (family: string, ids: string[], candidates: Candidate[], confidence: number) => {
    ambiguous.push({
      family,
      symbolCount: ids.length,
      confidence,
      method: candidates[0]!.method,
      candidates: candidates.map(({ index, method }) => ({ index, name: nameOf(index), method })).sort((a, b) => a.index - b.index),
    });
  };

  // 1. Declared families: the longest declared prefix of a symbol's name wins.
  const declared = new Map<string, number[]>();
  components.forEach((component, index) => {
    for (const family of recordedFamilies(component)) {
      const owners = declared.get(family) ?? [];
      if (!owners.includes(index)) owners.push(index);
      declared.set(family, owners);
    }
  });
  const declaredHits = new Map<string, string[]>();
  const rest: Array<{ id: string; name: string; segments: string[] }> = [];
  // Families the owner marked as not components: kept out of name matching and of
  // the unmatched list (a declared family above still wins; lint warns on the clash).
  const ignoredPrefixes = sketchIgnoredFamilyPrefixes(manifest);
  const ignoredCounts = new Map<string, number>();
  for (const symbol of symbols) {
    const segments = sketchNameSegments(symbol.name);
    let hit: string | null = null;
    for (let length = segments.length; length >= 1 && hit === null; length -= 1) {
      const prefix = segments.slice(0, length).join(' / ');
      if (declared.has(prefix)) hit = prefix;
    }
    if (hit === null) {
      const ignored = ignoredPrefixes.filter((prefix) => isUnderSketchFamily(symbol.name, prefix)).sort((a, b) => b.length - a.length)[0];
      if (ignored !== undefined) ignoredCounts.set(ignored, (ignoredCounts.get(ignored) ?? 0) + 1);
      else rest.push({ ...symbol, segments });
      continue;
    }
    const list = declaredHits.get(hit) ?? [];
    list.push(symbol.id);
    declaredHits.set(hit, list);
  }
  for (const family of sorted(declaredHits.keys())) {
    const ids = sorted(declaredHits.get(family)!);
    const owners = declared.get(family)!;
    if (owners.length > 1) {
      reportAmbiguous(family, ids, owners.map((index) => ({ index, method: 'declared' as const })), 1);
      continue;
    }
    link(owners[0]!, family, 'declared', 1, ids);
  }

  // 2. Name matching on the first segment, then on the second.
  const unmatchedFamilies: LinkSketchUnmatchedFamily[] = [];
  const suggestions: LinkSketchSuggestion[] = [];
  const unmatched = (family: string, group: Array<{ id: string; name: string }>) => unmatchedFamilies.push({
    family,
    symbolCount: group.length,
    symbolIds: sorted(group.map((symbol) => symbol.id)),
    sampleNames: sorted(group.map((symbol) => symbol.name)).slice(0, 5),
  });
  const candidatesFor = (segment: string): Candidate[] => {
    const key = normalizeSketchName(segment);
    const all = components
      .map((component, index) => ({ index, method: matchSegment(key, component) }))
      .filter((entry): entry is Candidate => entry.method !== null);
    const top = Math.max(-1, ...all.map((entry) => CONFIDENCE[entry.method]));
    return all.filter((entry) => CONFIDENCE[entry.method] === top);
  };
  const byTop = groupBy(rest, (symbol) => symbol.segments[0] ?? '');
  for (const top of sorted(byTop.keys())) {
    const group = byTop.get(top)!;
    const ids = sorted(group.map((symbol) => symbol.id));
    const candidates = candidatesFor(top);
    if (candidates.length === 1) {
      link(candidates[0]!.index, top, candidates[0]!.method, CONFIDENCE[candidates[0]!.method], ids);
      continue;
    }
    if (candidates.length > 1) {
      reportAmbiguous(top, ids, candidates, CONFIDENCE[candidates[0]!.method]);
      continue;
    }
    // Second segment: suggestions only (composites like `License / Button`
    // would otherwise be linked); the family stays unmatched until the owner
    // declares it in sketch.families.
    unmatched(top, group);
    const bySub = groupBy(group, (symbol) => (symbol.segments.length > 1 ? symbol.segments[1]! : ''));
    for (const sub of sorted(bySub.keys())) {
      if (!sub) continue;
      for (const candidate of candidatesFor(sub)) {
        suggestions.push({
          index: candidate.index,
          name: nameOf(candidate.index),
          family: `${top} / ${sub}`,
          method: candidate.method,
          confidence: round(CONFIDENCE[candidate.method] - SUB_FAMILY_PENALTY),
          symbolCount: bySub.get(sub)!.length,
        });
      }
    }
  }

  // 3. Per component.
  const declaredFamiliesWithSymbols = new Set(declaredHits.keys());
  const matched: LinkSketchComponentResult[] = [];
  const unmatchedComponents: LinkSketchReport['unmatchedComponents'] = [];
  let missingRecordedSymbolIds = 0;
  let missingDeclaredFamilies = 0;
  let symbolIdsToAdd = 0;
  let familiesToAdd = 0;
  components.forEach((component, index) => {
    const ids = sorted(recordedIds(component));
    const families = sorted(recordedFamilies(component));
    const missingSymbolIds = ids.filter((id) => !symbolIdSet.has(id));
    const missingFamilies = families.filter((family) => !declaredFamiliesWithSymbols.has(family));
    missingRecordedSymbolIds += missingSymbolIds.length;
    missingDeclaredFamilies += missingFamilies.length;
    const list = [...(matches.get(index)?.values() ?? [])].sort((a, b) => compare(a.family, b.family));
    if (list.length === 0) {
      unmatchedComponents.push({ index, name: nameOf(index), lib: libOf(index), missingSymbolIds, missingFamilies });
      return;
    }
    const proposedSymbolIds = sorted([...ids, ...list.flatMap((match) => match.symbolIds)]);
    const proposedFamilies = sorted([...families, ...list.map((match) => match.family)]);
    symbolIdsToAdd += proposedSymbolIds.length - ids.length;
    familiesToAdd += proposedFamilies.length - families.length;
    matched.push({
      index,
      name: nameOf(index),
      lib: libOf(index),
      recordedSymbolIds: ids,
      recordedFamilies: families,
      missingSymbolIds,
      missingFamilies,
      matches: list,
      proposedSymbolIds,
      proposedFamilies,
    });
  });

  ambiguous.sort((a, b) => compare(a.family, b.family));
  suggestions.sort((a, b) => a.index - b.index || compare(a.family, b.family));
  unmatchedFamilies.sort((a, b) => compare(a.family, b.family));
  const source = sketchSourceFromExtract(extract, options.extractedAt);
  const previousSource = readPreviousSource(manifest.source);
  const sourceRecordable = isRecord(manifest.source);
  const sumSymbols = (list: Array<{ symbolCount: number }>) => list.reduce((total, entry) => total + entry.symbolCount, 0);

  return {
    schemaVersion: LINK_SKETCH_SCHEMA,
    source,
    previousSource,
    summary: {
      components: components.length,
      componentsMatched: matched.length,
      componentsUnmatched: unmatchedComponents.length,
      symbols: symbols.length,
      familiesMatched: matched.reduce((total, entry) => total + entry.matches.length, 0),
      familiesAmbiguous: ambiguous.length,
      familiesUnmatched: unmatchedFamilies.length,
      symbolsMatched: matched.reduce((total, entry) => total + entry.matches.reduce((sum, match) => sum + match.symbolIds.length, 0), 0),
      symbolsAmbiguous: sumSymbols(ambiguous),
      symbolsUnmatched: sumSymbols(unmatchedFamilies),
      symbolsIgnored: [...ignoredCounts.values()].reduce((total, count) => total + count, 0),
      symbolIdsToAdd,
      missingRecordedSymbolIds,
      missingDeclaredFamilies,
    },
    matched,
    unmatchedComponents,
    ambiguous,
    unmatchedFamilies,
    ignoredFamilies: [...ignoredCounts.entries()].map(([family, symbolCount]) => ({ family, symbolCount })).sort((a, b) => compare(a.family, b.family)),
    suggestions,
    sourceRecordable,
    changes: symbolIdsToAdd > 0 || familiesToAdd > 0 || (sourceRecordable && !sameSource(previousSource, mergedSource(previousSource, source))),
  };
}

function groupBy<T>(list: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of list) {
    const key = keyOf(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readPreviousSource(source: unknown): ComponentsManifestSketchSource | null {
  if (!source || typeof source !== 'object') return null;
  const sketch = (source as { sketch?: unknown }).sketch;
  return sketch && typeof sketch === 'object' && !Array.isArray(sketch) ? sketch as ComponentsManifestSketchSource : null;
}

const SOURCE_KEYS = ['kind', 'label', 'sha256', 'bytes', 'extractorVersion', 'extractedAt'] as const;

function sameSource(previous: ComponentsManifestSketchSource | null, next: ComponentsManifestSketchSource): boolean {
  if (!previous) return false;
  if (Object.keys(previous).some((key) => !(SOURCE_KEYS as readonly string[]).includes(key))) return false;
  return SOURCE_KEYS.every((key) => previous[key] === next[key]);
}

/** Keeps a previously recorded `extractedAt` when the caller supplies none and the file is the same. */
function mergedSource(previous: ComponentsManifestSketchSource | null, next: ComponentsManifestSketchSource): ComponentsManifestSketchSource {
  if (next.extractedAt || !previous?.extractedAt || previous.sha256 !== next.sha256) return next;
  return { ...next, extractedAt: previous.extractedAt };
}

/**
 * Applies a report to the manifest object: sets `source.sketch` and writes
 * each matched component's `sketch.families` and `sketch.symbolIds` (recorded
 * ∪ matched). Returns a new object; existing keys keep their order, and hand-written
 * `families` values keep their spelling. Without a `source` object nothing is
 * recorded there. Components,
 * other fields and recorded ids or families are never removed.
 */
export function applyLinkSketchReport<T extends { components?: unknown; source?: unknown }>(manifest: T, report: LinkSketchReport): T {
  const next = structuredClone(manifest) as T & { source?: Record<string, unknown>; components?: unknown[] };
  if (isRecord(next.source)) next.source.sketch = mergedSource(report.previousSource, report.source);
  if (Array.isArray(next.components)) {
    for (const entry of report.matched) {
      if (entry.proposedSymbolIds.length === entry.recordedSymbolIds.length && entry.proposedFamilies.length === entry.recordedFamilies.length) continue;
      const component = next.components[entry.index];
      if (!component || typeof component !== 'object') continue;
      const target = component as Record<string, unknown>;
      const sketch = target.sketch && typeof target.sketch === 'object' && !Array.isArray(target.sketch)
        ? target.sketch as Record<string, unknown>
        : {};
      // Keep the owner's hand-written families as written; append new ones.
      const written = stringList(sketch.families);
      const known = new Set(written.map(normalizeSketchFamilyPrefix));
      sketch.families = [...written, ...entry.proposedFamilies.filter((family) => !known.has(family))];
      sketch.symbolIds = entry.proposedSymbolIds;
      target.sketch = sketch;
    }
  }
  return next;
}
