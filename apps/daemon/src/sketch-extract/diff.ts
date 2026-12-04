import {
  SKETCH_DIFF_SCHEMA,
  SKETCH_EXTRACT_GENERATOR,
  SKETCH_EXTRACT_SCHEMA,
  SKETCH_EXTRACT_VERSION,
  type SketchDiff,
  type SketchEntityDiff,
  type SketchEntityKind,
  type SketchExtract,
  type SketchExtractWarning,
  type SketchFieldChange,
  type SketchTokenKind,
  type SketchTokenScope,
  type SketchTokenSetDiff,
} from './types.js';
import { digestSketchExtract, isSketchDigest } from './digest.js';

/** Field changes reported per entity before the rest is counted in `truncated`. */
export const MAX_CHANGES_PER_ENTITY = 50;

export const ENTITY_KINDS: SketchEntityKind[] = [
  'pages',
  'symbols',
  'layerStyles',
  'textStyles',
  'swatches',
  'colorAssets',
  'foreignSymbols',
  'foreignLayerStyles',
  'foreignTextStyles',
  'foreignSwatches',
];

export const TOKEN_KINDS: SketchTokenKind[] = ['colors', 'fonts', 'typography', 'radii', 'spacing', 'shadows', 'images'];
export const TOKEN_SCOPES: SketchTokenScope[] = ['usedByLayers', 'defined'];

/** Fields that describe placement in the document rather than the thing itself. */
const IGNORED_ENTITY_FIELDS: Partial<Record<SketchEntityKind, string[]>> = {
  // Moving a page in the sidebar or editing artboards is not a design-system change.
  pages: ['index', 'layerCount', 'artboardCount', 'symbolMasterCount'],
};

type Entity = { id: string; name: string } & Record<string, unknown>;

function entitiesOf(extract: SketchExtract, kind: SketchEntityKind): Entity[] {
  switch (kind) {
    case 'foreignSymbols':
      return extract.foreign.symbols as unknown as Entity[];
    case 'foreignLayerStyles':
      return extract.foreign.layerStyles as unknown as Entity[];
    case 'foreignTextStyles':
      return extract.foreign.textStyles as unknown as Entity[];
    case 'foreignSwatches':
      return extract.foreign.swatches as unknown as Entity[];
    default:
      return extract[kind] as unknown as Entity[];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The field an array of records can be matched by: `id` when every record has
 * a distinct non-empty one (layer trees), else `name` (overrides, variant
 * properties), else none — positional. A repeated or missing key falls back to
 * position instead of letting one record shadow another.
 */
function matchKey(a: unknown[], b: unknown[]): 'id' | 'name' | undefined {
  for (const field of ['id', 'name'] as const) {
    const ok = (list: unknown[]): boolean => {
      if (list.length === 0) return true;
      const seen = new Set<string>();
      for (const item of list) {
        if (!isRecord(item)) return false;
        const value = item[field];
        if (typeof value !== 'string' || value === '' || seen.has(value)) return false;
        seen.add(value);
      }
      return true;
    };
    if ((a.length > 0 || b.length > 0) && ok(a) && ok(b)) return field;
  }
  return undefined;
}

/** Short stand-in for an added/removed subtree so a change list stays readable. */
function summarize(value: unknown): unknown {
  if (isRecord(value) && typeof value.id === 'string') {
    const out: Record<string, unknown> = { id: value.id };
    if (typeof value.name === 'string') out.name = value.name;
    if (typeof value.class === 'string') out.class = value.class;
    return out;
  }
  return value;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function diffValues(a: unknown, b: unknown, path: string, out: SketchFieldChange[]): void {
  if (same(a, b)) return;
  if (isRecord(a) && isRecord(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) diffValues(a[key], b[key], path ? `${path}.${key}` : key, out);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const field = matchKey(a, b);
    if (field) {
      const keyOf = (item: unknown): string => (item as Record<string, string>)[field]!;
      const left = new Map(a.map((item) => [keyOf(item), item]));
      const right = new Map(b.map((item) => [keyOf(item), item]));
      const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
      for (const key of keys) {
        const itemPath = `${path}[${key}]`;
        const from = left.get(key);
        const to = right.get(key);
        if (from === undefined) out.push({ path: itemPath, to: summarize(to) });
        else if (to === undefined) out.push({ path: itemPath, from: summarize(from) });
        else diffValues(from, to, itemPath, out);
      }
      if (field === 'id') {
        const leftOrder = a.map(keyOf).filter((key) => right.has(key));
        const rightOrder = b.map(keyOf).filter((key) => left.has(key));
        if (!same(leftOrder, rightOrder)) out.push({ path: `${path}#order`, from: leftOrder, to: rightOrder });
      }
      return;
    }
    const scalars = (list: unknown[]): boolean => list.every((item) => !isRecord(item) && !Array.isArray(item));
    if (scalars(a) && scalars(b)) {
      out.push({ path, from: a, to: b });
      return;
    }
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) diffValues(a[index], b[index], `${path}[${index}]`, out);
    return;
  }
  const change: SketchFieldChange = { path };
  if (a !== undefined) change.from = summarize(a);
  if (b !== undefined) change.to = summarize(b);
  out.push(change);
}

function contentOf(entity: Entity, kind: SketchEntityKind): Record<string, unknown> {
  const ignored = new Set(['id', 'name', ...(IGNORED_ENTITY_FIELDS[kind] ?? [])]);
  return Object.fromEntries(Object.entries(entity).filter(([key]) => !ignored.has(key)));
}

function capped(changes: SketchFieldChange[]): { changes: SketchFieldChange[]; truncated?: number } {
  if (changes.length <= MAX_CHANGES_PER_ENTITY) return { changes };
  return { changes: changes.slice(0, MAX_CHANGES_PER_ENTITY), truncated: changes.length - MAX_CHANGES_PER_ENTITY };
}

/**
 * Key entities by id. An extraction keeps ids unique, but an older or edited
 * one may not: a repeated (or empty) id is keyed `<id>#<n>` in list order and
 * reported, so no entity is silently shadowed.
 */
function keyEntities(list: Entity[], kind: SketchEntityKind, warnings: SketchExtractWarning[]): Map<string, Entity> {
  const counts = new Map<string, number>();
  for (const entity of list) counts.set(entity.id, (counts.get(entity.id) ?? 0) + 1);
  const map = new Map<string, Entity>();
  const seen = new Map<string, number>();
  const repeated = new Map<string, string[]>();
  for (const entity of list) {
    if (entity.id !== '' && counts.get(entity.id) === 1) {
      map.set(entity.id, entity);
      continue;
    }
    const n = (seen.get(entity.id) ?? 0) + 1;
    seen.set(entity.id, n);
    let key = `${entity.id}#${n}`;
    while (map.has(key)) key = `${key}'`;
    map.set(key, entity);
    repeated.set(entity.id, [...(repeated.get(entity.id) ?? []), key]);
  }
  for (const [id, keys] of repeated) warnings.push({ code: id === '' ? 'empty-id' : 'duplicate-id', kind, id, keys });
  return map;
}

function diffEntities(
  from: Entity[],
  to: Entity[],
  kind: SketchEntityKind,
  warnings: { from: SketchExtractWarning[]; to: SketchExtractWarning[] },
): SketchEntityDiff {
  const left = keyEntities(from, kind, warnings.from);
  const right = keyEntities(to, kind, warnings.to);
  const result: SketchEntityDiff = { added: [], removed: [], renamed: [], changed: [] };
  const ids = [...new Set([...left.keys(), ...right.keys()])].sort();
  for (const id of ids) {
    const a = left.get(id);
    const b = right.get(id);
    if (!a && b) {
      result.added.push({ id, name: b.name });
      continue;
    }
    if (a && !b) {
      result.removed.push({ id, name: a.name });
      continue;
    }
    if (!a || !b) continue;
    const changes: SketchFieldChange[] = [];
    diffValues(contentOf(a, kind), contentOf(b, kind), '', changes);
    if (a.name !== b.name) result.renamed.push({ id, from: a.name, to: b.name, ...capped(changes) });
    else if (changes.length > 0) result.changed.push({ id, name: a.name, ...capped(changes) });
  }
  return result;
}

function tokenKeys(extract: SketchExtract, scope: SketchTokenScope, kind: SketchTokenKind): Set<string> {
  const list = extract.tokens[scope][kind] as Array<{ value: unknown; key?: string }>;
  return new Set(list.map((token) => token.key ?? String(token.value)));
}

function diffTokens(from: SketchExtract, to: SketchExtract, scope: SketchTokenScope, kind: SketchTokenKind): SketchTokenSetDiff {
  const left = tokenKeys(from, scope, kind);
  const right = tokenKeys(to, scope, kind);
  const order = (values: string[]): string[] =>
    kind === 'radii' || kind === 'spacing' ? values.sort((a, b) => Number(a) - Number(b)) : values.sort();
  return {
    added: order([...right].filter((key) => !left.has(key))),
    removed: order([...left].filter((key) => !right.has(key))),
  };
}

/** Throws when a value is not an extraction this differ can read. */
export function assertSketchExtract(value: unknown, label: string): asserts value is SketchExtract {
  if (!isRecord(value) || value.schemaVersion !== SKETCH_EXTRACT_SCHEMA) {
    throw new Error(`${label} is not an ${SKETCH_EXTRACT_SCHEMA} extraction`);
  }
  const tokens = value.tokens;
  if (!isRecord(tokens) || !isRecord(tokens.usedByLayers) || !isRecord(tokens.defined) || !Array.isArray(value.warnings)) {
    throw new Error(`${label} was written by an older extractor; extract the Sketch file again`);
  }
}

function sortWarnings(list: SketchExtractWarning[]): SketchExtractWarning[] {
  const key = (w: SketchExtractWarning): string => `${w.kind}\u0000${w.code}\u0000${w.symbolId ?? ''}\u0000${w.id}`;
  const unique = new Map(list.map((w) => [`${key(w)}\u0000${(w.keys ?? []).join(',')}`, w]));
  return [...unique.values()].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export function diffSketchExtracts(fromInput: SketchExtract, toInput: SketchExtract): SketchDiff {
  // A digest on either side: compare symbols by content hash on both sides.
  const digest = isSketchDigest(fromInput) || isSketchDigest(toInput);
  const from = digest ? digestSketchExtract(fromInput) : fromInput;
  const to = digest ? digestSketchExtract(toInput) : toInput;
  const warnings = { from: [...from.warnings], to: [...to.warnings] };
  const entities = {} as SketchDiff['entities'];
  const entitySummary = {} as SketchDiff['summary']['entities'];
  let identical = true;
  for (const kind of ENTITY_KINDS) {
    const diff = diffEntities(entitiesOf(from, kind), entitiesOf(to, kind), kind, warnings);
    entities[kind] = diff;
    entitySummary[kind] = {
      added: diff.added.length,
      removed: diff.removed.length,
      renamed: diff.renamed.length,
      changed: diff.changed.length,
    };
    if (diff.added.length + diff.removed.length + diff.renamed.length + diff.changed.length > 0) identical = false;
  }
  const tokens = {} as SketchDiff['tokens'];
  const tokenSummary = {} as SketchDiff['summary']['tokens'];
  for (const scope of TOKEN_SCOPES) {
    tokens[scope] = {} as SketchDiff['tokens'][SketchTokenScope];
    tokenSummary[scope] = {} as SketchDiff['summary']['tokens'][SketchTokenScope];
    for (const kind of TOKEN_KINDS) {
      const diff = diffTokens(from, to, scope, kind);
      tokens[scope][kind] = diff;
      tokenSummary[scope][kind] = { added: diff.added.length, removed: diff.removed.length };
      if (diff.added.length + diff.removed.length > 0) identical = false;
    }
  }
  const fromWarnings = sortWarnings(warnings.from);
  const toWarnings = sortWarnings(warnings.to);
  return {
    schemaVersion: SKETCH_DIFF_SCHEMA,
    generator: { name: SKETCH_EXTRACT_GENERATOR, version: SKETCH_EXTRACT_VERSION },
    from: { label: from.file.label, sha256: from.file.sha256, extractVersion: from.generator.version },
    to: { label: to.file.label, sha256: to.file.sha256, extractVersion: to.generator.version },
    extractorMismatch: from.generator.version !== to.generator.version,
    ...(digest ? { symbolsByDigest: true as const } : {}),
    identical,
    summary: {
      entities: entitySummary,
      tokens: tokenSummary,
      warnings: { from: fromWarnings.length, to: toWarnings.length },
    },
    entities,
    tokens,
    warnings: { from: fromWarnings, to: toWarnings },
  };
}

const ENTITY_LABELS: Record<SketchEntityKind, string> = {
  pages: 'Pages',
  symbols: 'Symbols',
  layerStyles: 'Layer styles',
  textStyles: 'Text styles',
  swatches: 'Swatches',
  colorAssets: 'Colour assets',
  foreignSymbols: 'Library symbols',
  foreignLayerStyles: 'Library layer styles',
  foreignTextStyles: 'Library text styles',
  foreignSwatches: 'Library swatches',
};

const TOKEN_SCOPE_LABELS: Record<SketchTokenScope, string> = {
  usedByLayers: 'Values used by layers (whole document)',
  defined: 'Values defined by shared styles, swatches and colour assets',
};

function short(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** Plain-text report. `limit` caps the lines listed per section (counts stay exact). */
export function formatSketchDiffText(diff: SketchDiff, options: { limit?: number } = {}): string {
  const limit = options.limit ?? 30;
  const lines: string[] = [];
  lines.push(`Sketch diff: ${diff.from.label} (${diff.from.sha256.slice(0, 12)}) -> ${diff.to.label} (${diff.to.sha256.slice(0, 12)})`);
  if (diff.symbolsByDigest) {
    lines.push('note: compared against a digest — symbol changes are listed without field-level detail');
  }
  if (diff.extractorMismatch) {
    lines.push(`warning: extractor versions differ (${diff.from.extractVersion} vs ${diff.to.extractVersion}); some changes may be the extractor's`);
  }
  for (const side of ['from', 'to'] as const) {
    const list = diff.warnings[side];
    if (list.length === 0) continue;
    lines.push(`warning: ${list.length} id problem${list.length === 1 ? '' : 's'} in ${side === 'from' ? diff.from.label : diff.to.label} (repeated or empty ids are keyed apart, see warnings in --json)`);
  }
  if (diff.identical) {
    lines.push('No differences.');
    return `${lines.join('\n')}\n`;
  }
  const list = <T>(items: T[], render: (item: T) => string): void => {
    for (const item of items.slice(0, limit)) lines.push(`    ${render(item)}`);
    if (items.length > limit) lines.push(`    … ${items.length - limit} more`);
  };
  lines.push('');
  for (const kind of ENTITY_KINDS) {
    const entry = diff.entities[kind];
    const s = diff.summary.entities[kind];
    if (s.added + s.removed + s.renamed + s.changed === 0) continue;
    lines.push(`${ENTITY_LABELS[kind]}: +${s.added} -${s.removed} renamed ${s.renamed} changed ${s.changed}`);
    if (s.added) {
      lines.push('  added:');
      list(entry.added, (item) => `${item.name}  [${item.id}]`);
    }
    if (s.removed) {
      lines.push('  removed:');
      list(entry.removed, (item) => `${item.name}  [${item.id}]`);
    }
    if (s.renamed) {
      lines.push('  renamed:');
      list(entry.renamed, (item) => `${item.from} -> ${item.to}  [${item.id}]${item.changes.length ? ` (+${item.changes.length + (item.truncated ?? 0)} field changes)` : ''}`);
    }
    if (s.changed) {
      lines.push('  changed:');
      list(entry.changed, (item) => {
        const total = item.changes.length + (item.truncated ?? 0);
        const first = item.changes[0];
        const sample = first ? `: ${first.path || '(value)'} ${short(first.from ?? '∅')} -> ${short(first.to ?? '∅')}` : '';
        return `${item.name}  [${item.id}] ${total} field change${total === 1 ? '' : 's'}${sample}`;
      });
    }
    lines.push('');
  }
  for (const scope of TOKEN_SCOPES) {
    const tokenLines: string[] = [];
    for (const kind of TOKEN_KINDS) {
      const t = diff.tokens[scope][kind];
      if (t.added.length + t.removed.length === 0) continue;
      tokenLines.push(`  ${kind}: +${t.added.length} -${t.removed.length}`);
      for (const value of t.added.slice(0, limit)) tokenLines.push(`    + ${value}`);
      if (t.added.length > limit) tokenLines.push(`    … ${t.added.length - limit} more added`);
      for (const value of t.removed.slice(0, limit)) tokenLines.push(`    - ${value}`);
      if (t.removed.length > limit) tokenLines.push(`    … ${t.removed.length - limit} more removed`);
    }
    if (tokenLines.length > 0) {
      lines.push(`${TOKEN_SCOPE_LABELS[scope]}:`);
      lines.push(...tokenLines);
      lines.push('');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
