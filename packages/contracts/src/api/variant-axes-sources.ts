import type { StateMachineBody } from './project-spec.js';
import type { ComponentsManifest } from '../design-systems/components-manifest.js';
import type { VariantAxis, VariantAxisValue, VariantSpecCoverage } from './variant-expansion.js';

/**
 * H5 V3 — the two axis sources that are not read off the page's controls:
 *
 * - A2 `spec`: the requirement spec's state machine for the page's screen,
 *   plus how far the page covers it (`computeSpecCoverage`). A spec state is
 *   covered by an explicit `pageState` mapping (D4) first, else by a page
 *   state whose normalized name matches its id or label; the rest are
 *   missing and can only be built by the agent.
 * - A3 `component`: modifier classes a design-system fixture shows for a
 *   component the page uses. Inferred, `confidence: 'low'`, never selected by
 *   default; the source switches to `components[].variants[]` once the
 *   manifest declares them.
 */

export const SPEC_VARIANT_AXIS_ID = 'spec' as const;

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Snapshot id of a spec state's page screenshot: `state-<screen>-<state>`.
 * Spec state ids are semantic (`pending`, `approved`) and repeat across
 * screens of one entity, while the document's snapshot lock is one map by
 * id — so the screen is part of the name. Over 64 characters the tail is
 * replaced by a hash; the result satisfies `SpecSnapshotRefSchema.id`.
 */
export function specStateSnapshotId(screenId: string, stateId: string): string {
  const screen = screenId.replace(/^screen\./, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const raw = `state-${screen}-${stateId.replace(/[^A-Za-z0-9._-]+/g, '-')}`.replace(/-+/g, '-');
  if (raw.length <= 64) return raw;
  return `${raw.slice(0, 57)}-${fnv1a(`${screenId}/${stateId}`).slice(0, 6)}`;
}

function normalizeStateName(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Names a page state answers to. The whole name always; its value part only
 * for a single `axis:value` pair (`data:empty` → `empty`). A combined
 * variant name (`pick-3d814b:all.tabs-ea6d64:error`) answers to its whole
 * name only — its last segment is some other axis's value id, not a state.
 */
function pageStateNames(state: string): string[] {
  if (state.includes('.')) return [state];
  const colon = state.indexOf(':');
  if (colon <= 0 || colon === state.length - 1) return [state];
  return [state, state.slice(colon + 1)];
}

export interface SpecCoverageScreen {
  screenId: string;
  screenTitle: string;
  stateMachine: Pick<StateMachineBody, 'entity' | 'states'>;
}

/** A page state as the index knows it; a bare string is a state the page declares with nothing else known. */
export interface SpecCoveragePageState {
  state: string;
  source?: 'page' | 'promoted' | 'agent';
  axes?: Record<string, string>;
}

/** Among several page states answering to one name, a promoted or agent-built single-axis state is the deliberate one. */
function candidateRank(entry: SpecCoveragePageState): number {
  const singleAxis = !entry.axes || Object.keys(entry.axes).length <= 1;
  if ((entry.source === 'promoted' || entry.source === 'agent') && singleAxis) return 0;
  if (singleAxis) return 1;
  return 2;
}

export function computeSpecCoverage(screen: SpecCoverageScreen, pageStates: ReadonlyArray<string | SpecCoveragePageState>): VariantSpecCoverage {
  const entries = pageStates.map((entry) => (typeof entry === 'string' ? { state: entry } : entry));
  const byNormalized = new Map<string, { state: string; rank: number }>();
  for (const entry of entries) {
    const rank = candidateRank(entry);
    for (const name of pageStateNames(entry.state)) {
      const key = normalizeStateName(name);
      const current = byNormalized.get(key);
      if (!current || rank < current.rank) byNormalized.set(key, { state: entry.state, rank });
    }
  }
  const known = new Set(entries.map((entry) => entry.state));
  const covered: VariantSpecCoverage['covered'] = [];
  const missing: VariantSpecCoverage['missing'] = [];
  for (const state of screen.stateMachine.states) {
    if (state.pageState && known.has(state.pageState)) { covered.push({ id: state.id, label: state.label, pageState: state.pageState, via: 'explicit' }); continue; }
    const byName = byNormalized.get(normalizeStateName(state.id)) ?? byNormalized.get(normalizeStateName(state.label));
    if (byName) covered.push({ id: state.id, label: state.label, pageState: byName.state, via: 'name' });
    else missing.push({ id: state.id, label: state.label, meaning: state.meaning });
  }
  return { screenId: screen.screenId, screenTitle: screen.screenTitle, entity: screen.stateMachine.entity, total: screen.stateMachine.states.length, covered, missing };
}

/**
 * The `spec` axis: one value per spec state. A covered state is reached by the
 * page's own name (`apply: 'od-state'`, value id = the page state); a missing
 * one needs the agent (`apply: 'agent'`, value id = the spec state id, with the
 * spec's meaning as the brief).
 */
export function specVariantAxis(coverage: VariantSpecCoverage): VariantAxis | null {
  if (coverage.total === 0) return null;
  const values: VariantAxisValue[] = [
    ...coverage.covered.map((entry) => ({ id: entry.pageState, label: entry.label, apply: 'od-state' as const, specStateId: entry.id })),
    ...coverage.missing.map((entry) => ({ id: entry.id, label: entry.label, apply: 'agent' as const, specStateId: entry.id, ...(entry.meaning ? { hint: entry.meaning } : {}) })),
  ];
  const cap = 4;
  return {
    id: SPEC_VARIANT_AXIS_ID,
    label: coverage.entity,
    source: 'spec',
    selectedByDefault: coverage.missing.length > 0,
    values: values.slice(0, cap),
    ...(values.length > cap ? { moreValues: values.slice(cap) } : {}),
  };
}

// --------------------------------------------------------------- A3 ----

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
const STATE_CLASS = /^(?:is-|has-)/;
const MAX_COMPONENT_AXES = 6;
const MAX_MODIFIERS = 8;

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
}

function classesOf(attrs: string): string[] {
  return (attr(attrs, 'class') ?? '').split(/\s+/).filter(Boolean);
}

/** The source slice of the element whose open tag starts at `start`. */
function sectionAt(html: string, start: number, openEnd: number): string {
  const re = new RegExp(TAG_RE.source, 'g');
  re.lastIndex = openEnd;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[4] === '/') continue;
    if (m[1] === '/') { depth -= 1; if (depth === 0) return html.slice(start, m.index + m[0].length); } else depth += 1;
  }
  return html.slice(start);
}

/** One family of modifier classes (`b-*`), or the prefix-less rest (`sm`, `auto`). */
export interface FixtureModifierGroup {
  /** The shared prefix (`b`), or `''` for classes without one. */
  prefix: string;
  modifiers: string[];
}

/**
 * Modifier classes of one fixture section (`data-od-id="fx-…"`): the classes
 * that appear on SOME roots of the dominant tag but not all, excluding state
 * classes (`is-*`, `has-*`), grouped by prefix so one family (`b-primary …
 * b-ghost`) never swaps out another (`sm`). The class every root carries is
 * the base.
 */
export function fixtureModifierClasses(fixtureHtml: string, fixtureId: string): { tag: string; base: string | null; modifiers: string[]; groups: FixtureModifierGroup[] } | null {
  const re = new RegExp(TAG_RE.source, 'g');
  let m: RegExpExecArray | null;
  let section: string | null = null;
  while ((m = re.exec(fixtureHtml)) !== null) {
    if (m[1] === '/' || attr(m[3] ?? '', 'data-od-id') !== fixtureId) continue;
    section = sectionAt(fixtureHtml, m.index, m.index + m[0].length);
    break;
  }
  if (!section) return null;
  // Roots: direct children of `.row` wrappers (found by depth, so a nested
  // <div> inside a row does not end it) that are not the label span.
  const roots: Array<{ tag: string; classes: string[] }> = [];
  const rowOpen = new RegExp(TAG_RE.source, 'g');
  let row: RegExpExecArray | null;
  while ((row = rowOpen.exec(section)) !== null) {
    if (row[1] === '/' || row[2]!.toLowerCase() !== 'div' || !classesOf(row[3] ?? '').includes('row')) continue;
    const rowHtml = sectionAt(section, row.index, row.index + row[0].length);
    rowOpen.lastIndex = row.index + rowHtml.length;
    const inner = rowHtml.slice(row[0].length, rowHtml.lastIndexOf('</'));
    const tagRe = new RegExp(TAG_RE.source, 'g');
    let depth = 0;
    let t: RegExpExecArray | null;
    while ((t = tagRe.exec(inner)) !== null) {
      const name = t[2]!.toLowerCase();
      const selfClosing = t[4] === '/' || VOID_TAGS.has(name);
      if (t[1] === '/') { depth = Math.max(0, depth - 1); continue; }
      if (depth === 0) {
        const classes = classesOf(t[3] ?? '');
        if (!(name === 'span' && classes.includes('lbl'))) roots.push({ tag: name, classes });
      }
      if (!selfClosing) depth += 1;
    }
  }
  if (roots.length < 2) return null;
  const counts = new Map<string, number>();
  for (const root of roots) counts.set(root.tag, (counts.get(root.tag) ?? 0) + 1);
  const tag = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  // The base is the most common non-state class on that tag (`btn`); a fixture
  // section may also show cousins (`icon-btn`, `seg-btn`), which are not variants
  // of it and are left out.
  const tagged = roots.filter((root) => root.tag === tag);
  const allCounts = new Map<string, number>();
  for (const root of tagged) for (const cls of new Set(root.classes)) if (!STATE_CLASS.test(cls)) allCounts.set(cls, (allCounts.get(cls) ?? 0) + 1);
  const base = [...allCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const same = base ? tagged.filter((root) => root.classes.includes(base)) : tagged;
  const classCounts = new Map<string, number>();
  for (const root of same) for (const cls of new Set(root.classes)) classCounts.set(cls, (classCounts.get(cls) ?? 0) + 1);
  const modifiers = [...classCounts.entries()]
    .filter(([cls, n]) => n < same.length && !STATE_CLASS.test(cls) && cls !== base)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([cls]) => cls)
    .slice(0, MAX_MODIFIERS);
  const byPrefix = new Map<string, string[]>();
  for (const cls of modifiers) {
    const dash = cls.indexOf('-');
    const prefix = dash > 0 ? cls.slice(0, dash) : '';
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), cls]);
  }
  const groups = [...byPrefix.entries()].map(([prefix, list]) => ({ prefix, modifiers: list })).filter((group) => group.modifiers.length >= 2);
  return groups.length > 0 ? { tag, base, modifiers, groups } : null;
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

export interface ComponentVariantAxesInput {
  /** The page HTML. */
  html: string;
  /** The design system's `components.html` fixture and `components.manifest.json`. */
  fixtureHtml: string;
  manifest: Pick<ComponentsManifest, 'components'>;
}

/**
 * One low-confidence axis per component instance the page marks with
 * `data-od-component="lib/name"` whose manifest entry names a fixture: the
 * values are the fixture's modifier classes, applied by swapping classes on
 * that root. Capped; a page with many instances of one component gets the
 * first ones.
 */
export function discoverComponentVariantAxes(input: ComponentVariantAxesInput): VariantAxis[] {
  const byRef = new Map<string, { fixture: string; displayName?: string }>();
  for (const component of input.manifest.components ?? []) {
    if (!component.fixture) continue;
    byRef.set(`${component.lib ?? 'core'}/${component.name}`, { fixture: component.fixture, ...(component.displayName ? { displayName: component.displayName } : {}) });
  }
  if (byRef.size === 0) return [];
  const axes: VariantAxis[] = [];
  const perRef = new Map<string, ReturnType<typeof fixtureModifierClasses>>();
  const re = new RegExp(TAG_RE.source, 'g');
  let m: RegExpExecArray | null;
  let nth = 0;
  while ((m = re.exec(input.html)) !== null && axes.length < MAX_COMPONENT_AXES) {
    if (m[1] === '/') continue;
    const attrs = m[3] ?? '';
    const ref = attr(attrs, 'data-od-component');
    if (!ref || !byRef.has(ref)) continue;
    nth += 1;
    if (!perRef.has(ref)) perRef.set(ref, fixtureModifierClasses(input.fixtureHtml, byRef.get(ref)!.fixture));
    const shape = perRef.get(ref);
    if (!shape) continue;
    const odId = attr(attrs, 'data-od-id');
    const selector = odId ? `[data-od-id="${odId.replace(/"/g, '\\"')}"]` : `[data-od-component="${ref}"]:nth-of-type(${nth})`;
    const name = byRef.get(ref)!.displayName ?? ref.split('/').pop()!;
    // One axis per modifier family: choosing a size never strips the colour.
    for (const group of shape.groups) {
      if (axes.length >= MAX_COMPONENT_AXES) break;
      const current = classesOf(attrs).filter((cls) => group.modifiers.includes(cls));
      const values: VariantAxisValue[] = group.modifiers.map((cls) => ({
        id: cls,
        label: group.prefix ? cls.slice(group.prefix.length + 1) : cls,
        apply: 'dom' as const,
        op: { kind: 'class' as const, selector, add: [cls], remove: group.modifiers.filter((other) => other !== cls) },
      }));
      const family = shape.groups.length > 1 ? ` · ${group.prefix ? `${group.prefix}-*` : '…'}` : '';
      axes.push({
        id: `component-${ref.replace(/[^A-Za-z0-9]+/g, '-')}-${nth}${group.prefix ? `-${group.prefix}` : ''}`,
        label: `${name}${current[0] ? ` (${group.prefix ? current[0].slice(group.prefix.length + 1) : current[0]})` : ''}${family}`,
        source: 'component',
        selectedByDefault: false,
        confidence: 'low',
        componentRef: ref,
        ...(odId ? { elementId: odId } : {}),
        values: values.slice(0, 4),
        ...(values.length > 4 ? { moreValues: values.slice(4) } : {}),
      });
    }
  }
  return axes;
}
