/**
 * Variant expansion (H5, `specs/current/variant-expansion.md`): render one
 * page in several initial states side by side. A variant IS a page's named
 * state — the existing `?od-state=<name>` contract — so its `state` name is
 * what Flow nodes, requirement-spec snapshots and `?od-state=` all carry.
 *
 * Pure: axis discovery over HTML text, variant naming, the Cartesian plan
 * with its pruning/grouping, and the bridge script that applies a variant
 * inside the preview frame. Daemon routes, the web grid and the CLI all
 * consume these one definitions.
 */

import type { DesignConformanceSummary } from './design-conformance.js';
import { HTML_TAG_PATTERNS, findRealTagOffset } from '../runtime/html-injection-points';

export const VARIANT_EXPANSION_LIMITS = {
  valuesPerAxis: 4,
  axes: 3,
  variants: 24,
  hardCap: 64,
  agentStatesPerRun: 8,
} as const;

export type VariantAxisSource = 'controls' | 'page-state' | 'spec' | 'component' | 'manual';
/** How a value is reached: a DOM operation, the page's own `od-state`, or an agent run (V2). */
export type VariantApply = 'dom' | 'od-state' | 'agent';

export type VariantDomOp =
  | { kind: 'select'; selector: string; value: string }
  | { kind: 'check'; selector: string; checked: boolean }
  | { kind: 'radio'; selector: string }
  | { kind: 'tab'; selector: string }
  /** Custom dropdown: click the trigger, then the option (`sel-trigger` + `[role=listbox] [role=option]`). */
  | { kind: 'pick'; trigger: string; selector: string }
  | { kind: 'attr'; selector: string; name: string; value: string | null }
  | { kind: 'class'; selector: string; add?: string[]; remove?: string[] }
  | { kind: 'text'; selector: string; text: string }
  | { kind: 'hidden'; selector: string; hidden: boolean };

export interface VariantAxisValue {
  id: string;
  label: string;
  apply: VariantApply;
  op?: VariantDomOp;
  /** `stateMachine.states[].id` when the value comes from the requirement spec (V3). */
  specStateId?: string;
  /** What the state means, for the agent brief (spec `meaning`). */
  hint?: string;
}

export interface VariantAxis {
  id: string;
  label: string;
  source: VariantAxisSource;
  /** Already pruned to `valuesPerAxis`. */
  values: VariantAxisValue[];
  /** Values beyond the cap; the picker lets the user swap them in. */
  moreValues?: VariantAxisValue[];
  /** `data-od-id` of the control this axis reads, when it has one. */
  elementId?: string;
  selectedByDefault: boolean;
  /** `component` axes (A3, V3): the component the values belong to. */
  componentRef?: string;
  /** `low`: inferred from a fixture's modifier classes (A3), not declared anywhere — never selected by default. */
  confidence?: 'high' | 'low';
}

export interface VariantRef {
  file: string;
  state: string;
  label: string;
  /** axisId → valueId */
  axes: Record<string, string>;
  apply: VariantApply;
  ops?: VariantDomOp[];
  /** Meaning of the state(s) this variant stands for, for the agent brief. */
  hint?: string;
}

/**
 * V3 §6: how far the requirement spec's state machine is covered by states
 * the page can show. A spec state is covered by an explicit `pageState`
 * mapping (D4) first, else by a page state whose normalized name matches the
 * spec state's id or label; the rest are missing.
 */
export interface VariantSpecCoverage {
  screenId: string;
  screenTitle: string;
  entity: string;
  total: number;
  covered: Array<{ id: string; label: string; pageState: string; via: 'explicit' | 'name' }>;
  missing: Array<{ id: string; label: string; meaning: string }>;
}

export interface VariantAxesResponse {
  file: string;
  axes: VariantAxis[];
  /** Named states the page declares itself (`data-od-state` / `od-state` branches). */
  pageStates: string[];
  specScreenId?: string;
  /** Present when the page is a screen of the requirement spec with a state machine. */
  specCoverage?: VariantSpecCoverage | null;
}

export interface VariantPlanRequest {
  axes: Array<{ id: string; values: string[] }>;
  /** Lower the caps; never raise them above `VARIANT_EXPANSION_LIMITS`. */
  limits?: Partial<Pick<typeof VARIANT_EXPANSION_LIMITS, 'variants'>>;
}

export interface VariantPlanGroup {
  /** axisId → valueId held fixed for this group. */
  fixed: Record<string, string>;
  label: string;
  variants: VariantRef[];
}

export interface VariantPlanResponse {
  file: string;
  axes: VariantAxis[];
  variants: VariantRef[];
  /** When `variants` would exceed the cap: the same set split by one axis. */
  groups?: VariantPlanGroup[];
  overflow?: { total: number; cap: number; suggestion: 'group' | 'sample' | 'too-many' };
  layout: { rowsAxis?: string; colsAxis?: string; tabsAxis?: string };
}

export interface VariantCheckRequest {
  state: string;
  /** The variant's DOM as the frame sees it after the state was applied. */
  html: string;
}

/** sidecar `metadata.variants` (the page); V1 writes only `manualAxes` and promoted `states`. */
export interface PageVariantsIndex {
  version: 1;
  states: Array<{
    state: string;
    label?: string;
    axes?: Record<string, string>;
    source: 'page' | 'agent' | 'promoted';
    at: string;
    runId?: string;
    /**
     * H1 summary recorded by the run-end hook (agent states only, when the
     * project has a design system). `conformanceScope: 'page'` means the
     * STATIC page was checked once — the state's branch is JavaScript, so this
     * is the default page's count, shared by every add-state state of that run,
     * not a per-state verdict; `'copy'` means the state's own copy was checked.
     * A per-state verdict from rendered DOM is what the grid's live badges give.
     */
    conformance?: DesignConformanceSummary;
    conformanceScope?: 'page' | 'copy';
    checkedAt?: string;
  }>;
  /** copy-page variants: the state's copy under `<page>.variants/`; `/raw/<page>?od-state=<state>` serves it when the page itself lacks the state. */
  copies?: Array<{ state: string; file: string }>;
  manualAxes?: VariantAxis[];
}

/** sidecar `metadata.variantOf` on a copy-page variant (`<dir>/<page>.variants/<name>.html`). */
export interface PageVariantOf {
  version: 1;
  /** The original page the copy is a state of. */
  file: string;
  state: string;
  axes: Record<string, string>;
  at: string;
  runId?: string;
}

export interface VariantsIndexResponse {
  file: string;
  index: PageVariantsIndex | null;
  discoveredStates: string[];
  axes: VariantAxis[];
  specCoverage?: VariantSpecCoverage | null;
}

/** One state an agent run is asked to add (V2). */
export interface ChatVariantExpansionState {
  state: string;
  label: string;
  axes: Record<string, string>;
  /** What the state means, in the designer's words (spec `states[].meaning` or a hint). */
  hint?: string;
}

/**
 * `ChatRequest.variantExpansion` (V2): the agent adds the listed states to a
 * page. `add-state` edits the page in place (an `od-state` branch per state,
 * default behaviour unchanged); `copy-page` writes one copy per state under
 * `<page>.variants/` and never touches the original (imported-folder projects,
 * or when the designer asks not to edit the page).
 */
export interface ChatVariantExpansionRef {
  file: string;
  mode: 'add-state' | 'copy-page';
  /** ≤ `VARIANT_EXPANSION_LIMITS.agentStatesPerRun`. */
  states: ChatVariantExpansionState[];
}

/** `POST …/files/<file>/variants/expand` body: start one agent run for the states. */
export interface VariantExpandRequest {
  states: ChatVariantExpansionState[];
  mode?: 'add-state' | 'copy-page';
  conversationId?: string | null;
  model?: string | null;
  /** Defaults to the configured agent. */
  agentId?: string | null;
}

export interface VariantExpandResponse {
  file: string;
  mode: 'add-state' | 'copy-page';
  runId: string;
  conversationId: string;
  assistantMessageId: string;
  states: string[];
}

/** Directory holding copy-page variants of `pages/list.html`: `pages/list.variants/`. */
export function variantCopiesDir(file: string): string {
  const clean = file.replace(/^\/+/, '');
  return clean.replace(/\.html?$/i, '') + '.variants';
}

/**
 * File name for a copy-page variant: od-state names may hold `:` and `.`,
 * which are not safe in every file system. Whatever the name loses is
 * replaced by a short hash of the original, so `a:b.c` and `a-b-c` never
 * share a file (the V1 state-name rule, applied to paths).
 */
export function variantCopyFile(file: string, state: string): string {
  const kept = state.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const safe = kept === state ? kept : `${kept ? `${kept}-` : ''}${fnv1a(state).slice(0, 6)}`;
  return `${variantCopiesDir(file)}/${safe || 'state'}.html`;
}

/** The marker a copy-page variant carries so the run-end hook can attribute it without guessing from paths. */
export const VARIANT_COPY_OF_ATTRIBUTE = 'data-od-variant-of' as const;

export const VARIANT_APPLY_MESSAGE = 'od:variant-apply' as const;
export const VARIANT_APPLIED_MESSAGE = 'od:variant-applied' as const;
export const VARIANT_BRIDGE_SCRIPT_ATTR = 'data-od-variant-bridge' as const;
/** The `<script>` a promoted page carries so it replays DOM ops for `?od-state=`. */
export const VARIANT_STATES_SCRIPT_ATTR = 'data-od-variant-states' as const;
export const OD_STATE_PARAM = 'od-state' as const;

export interface VariantApplyMessage { type: typeof VARIANT_APPLY_MESSAGE; state: string; ops: VariantDomOp[]; /** Include the post-apply DOM (`html`) in the reply so the host can check it. */ wantHtml?: boolean }
export interface VariantAppliedMessage {
  type: typeof VARIANT_APPLIED_MESSAGE;
  state: string;
  applied: number;
  failed: Array<{ op: VariantDomOp; reason: string }>;
  changed: boolean;
  /** `documentElement.outerHTML` after the ops ran, host-injected bridge nodes stripped; absent past `VARIANT_HTML_REPLY_MAX_BYTES`. */
  html?: string;
}
/** The applied reply carries the DOM only up to this many characters. */
export const VARIANT_HTML_REPLY_MAX_CHARS = 2 * 1024 * 1024;

// --------------------------------------------------------------- naming ----

const STATE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** `axis:value.axis:value`, od-state-legal, ≤64 chars (hash suffix when longer). */
export function variantStateName(axes: Record<string, string>, pageStateAxisId?: string): string {
  const entries = Object.entries(axes).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 1 && pageStateAxisId && entries[0]![0] === pageStateAxisId && STATE_RE.test(entries[0]![1])) {
    return entries[0]![1];
  }
  const raw = entries.map(([axis, value]) => `${asciiSlug(axis)}:${asciiSlug(value)}`).join('.');
  const legal = raw.replace(/^[^A-Za-z0-9]+/, '') || 'variant';
  if (legal.length <= 64) return legal;
  return `${legal.slice(0, 55)}-${fnv1a(entries.map(([axis, value]) => `${axis}=${value}`).join('&')).slice(0, 8)}`;
}

function slug(value: string): string {
  return value.normalize('NFKC').trim().replace(/[\s/|,=]+/g, '-').replace(/[^\p{L}\p{N}._-]/gu, '').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'x';
}

/**
 * od-state-legal form of a label or id. Characters outside `[A-Za-z0-9._-]`
 * cannot simply be dropped: two Chinese labels of equal length would then
 * collapse into the same name, and every state-keyed structure (frames,
 * replies, promoted tables, `?od-state=`, Flow nodes) would alias. Whatever
 * is lost is replaced by a short hash of the original, so distinct inputs
 * stay distinct while ASCII inputs keep reading as themselves.
 */
function asciiSlug(value: string): string {
  const base = slug(value);
  const kept = base.replace(/[^A-Za-z0-9._-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (kept === base) return kept;
  const hash = fnv1a(value.normalize('NFKC').trim()).slice(0, 6);
  return kept ? `${kept}-${hash}` : hash;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

// ------------------------------------------------------- axis discovery ----

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
const MAX_AXES_DISCOVERED = 16;

interface Tag { name: string; attrs: string; start: number; end: number; closing: boolean; selfClosing: boolean }

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  if (!m) return undefined;
  return (m[1] ?? m[2] ?? m[3] ?? '').trim();
}
function hasAttr(attrs: string, name: string): boolean {
  return new RegExp(`(?:^|\\s)${name}(?:\\s|=|$)`, 'i').test(attrs);
}
function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}
function stripNonContent(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1>/gi, '');
}
function* tags(html: string): Generator<Tag> {
  const re = new RegExp(TAG.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const name = m[2]!.toLowerCase();
    yield { name, attrs: m[3] ?? '', start: m.index, end: m.index + m[0].length, closing: m[1] === '/', selfClosing: m[4] === '/' || VOID.has(name) };
  }
}
/** Source slice of the element opened at `open` (inclusive of its close tag). */
function elementAt(html: string, open: Tag): string {
  if (open.selfClosing) return html.slice(open.start, open.end);
  const re = new RegExp(TAG.source, 'g');
  re.lastIndex = open.end;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const name = m[2]!.toLowerCase();
    const selfClosing = m[4] === '/' || VOID.has(name);
    if (selfClosing) continue;
    if (m[1] === '/') { depth -= 1; if (depth === 0) return html.slice(open.start, m.index + m[0].length); }
    else depth += 1;
  }
  return html.slice(open.start);
}

/** CSS selector that reaches a control: `[data-od-id]`, `#id`, else `[name]`/tag + nth. */
function selectorFor(tag: Tag, fallbackIndex: number, html?: string): string {
  const odId = attr(tag.attrs, 'data-od-id');
  if (odId) return `[data-od-id="${cssEscape(odId)}"]`;
  const id = attr(tag.attrs, 'id');
  if (id) return `#${cssEscape(id)}`;
  const name = attr(tag.attrs, 'name');
  if (name) return `${tag.name}[name="${cssEscape(name)}"]`;
  const ancestor = html ? nearestAncestorOdId(html, tag.start) : undefined;
  if (ancestor) return `[data-od-id="${cssEscape(ancestor)}"] ${tag.name}`;
  return `${tag.name}:nth-of-type(${fallbackIndex})`;
}
/** Start offset of the closest open ancestor element (the control's wrapper), or the tag's own start. */
function wrapperStartOf(html: string, offset: number): number {
  const stack: Tag[] = [];
  for (const t of tags(html.slice(0, offset))) {
    if (t.selfClosing) continue;
    if (t.closing) { for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]!.name === t.name) { stack.splice(i); break; } }
    else stack.push(t);
  }
  return stack.length > 0 ? stack[stack.length - 1]!.start : offset;
}

/** `data-od-id` of the closest open ancestor (unclosed start tag before `offset`), if any. */
function nearestAncestorOdId(html: string, offset: number): string | undefined {
  const stack: Tag[] = [];
  for (const t of tags(html.slice(0, offset))) {
    if (t.selfClosing) continue;
    if (t.closing) { for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]!.name === t.name) { stack.splice(i); break; } }
    else stack.push(t);
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) { const id = attr(stack[i]!.attrs, 'data-od-id'); if (id) return id; }
  return undefined;
}

function cssEscape(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

function labelFor(html: string, tag: Tag, fallback: string): string {
  const aria = attr(tag.attrs, 'aria-label');
  if (aria) return aria;
  const id = attr(tag.attrs, 'id');
  if (id) {
    const m = new RegExp(`<label\\b[^>]*\\bfor\\s*=\\s*["']${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>([\\s\\S]*?)<\\/label>`, 'i').exec(html);
    if (m) { const t = text(m[1]!); if (t) return t; }
  }
  // Enclosing <label>
  const before = html.slice(0, tag.start);
  const lastLabelOpen = before.lastIndexOf('<label');
  if (lastLabelOpen >= 0 && !before.slice(lastLabelOpen).includes('</label>')) {
    const close = html.indexOf('</label>', tag.end);
    if (close >= 0) { const t = text(html.slice(lastLabelOpen, close)); if (t) return t; }
  }
  const title = attr(tag.attrs, 'title'); if (title) return title;
  // A field label sitting right before the control (`<span class="tb-label">集群</span>`).
  const preceding = /<(span|label|div)\b[^>]*>([^<]{1,40})<\/\1>\s*$/i.exec(before.slice(-400));
  if (preceding) { const t = text(preceding[2]!); if (t) return t; }
  const name = attr(tag.attrs, 'name'); if (name) return name;
  const odId = attr(tag.attrs, 'data-od-id'); if (odId) return odId;
  return fallback;
}

function slugId(prefix: string, label: string, taken: Set<string>): string {
  const base = `${prefix}-${asciiSlug(label).toLowerCase()}`.slice(0, 48);
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/** A value id: the control's own value or label when it is already ASCII-legal, else a stable positional id (`t2`, `o3`, `r1`). */
function valueId(raw: string, positional: string): string {
  const legal = raw.normalize('NFKC').trim().replace(/\s+/g, '-');
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(legal) ? legal : positional;
}

function pruneValues(values: VariantAxisValue[]): Pick<VariantAxis, 'values' | 'moreValues'> {
  const cap = VARIANT_EXPANSION_LIMITS.valuesPerAxis;
  return values.length <= cap ? { values } : { values: values.slice(0, cap), moreValues: values.slice(cap) };
}

export interface DiscoverVariantAxesOptions {
  /** Named states the page declares (Flow discovery already computes these); they form the `page-state` axis. */
  pageStates?: string[];
  /** Designer-facing labels for declared states, from the page's sidecar index (an agent-built or promoted state keeps the label it was asked for). */
  pageStateLabels?: Record<string, string>;
  /** Saved manual axes (A4) from the sidecar. */
  manualAxes?: VariantAxis[];
  /** Component catalogue tab-like refs (`core/tabs`) that should count as tab controls. */
  tabComponentRefs?: string[];
}

/**
 * A1 — axes a page offers through its own controls: selects, tab lists,
 * checkbox/switch toggles, radio groups; plus the page's declared named
 * states and any saved manual axes. Pure text scan, no DOM.
 */
export function discoverVariantAxes(html: string, options: DiscoverVariantAxesOptions = {}): VariantAxis[] {
  const body = stripNonContent(html);
  const axes: VariantAxis[] = [];
  const taken = new Set<string>();
  const radioGroups = new Map<string, { label: string; values: VariantAxisValue[]; first: Tag }>();
  const counts = new Map<string, number>();
  const tabRefs = new Set((options.tabComponentRefs ?? []).map((ref) => ref.toLowerCase()));

  const pageStates = (options.pageStates ?? []).filter((state) => STATE_RE.test(state));
  if (pageStates.length > 0) {
    axes.push({
      id: 'page-state', label: '', source: 'page-state', selectedByDefault: true,
      ...pruneValues(pageStates.map((state) => ({ id: state, label: options.pageStateLabels?.[state] || state, apply: 'od-state' as const }))),
    });
    taken.add('page-state');
  }

  for (const tag of tags(body)) {
    if (tag.closing) continue;
    if (axes.length >= MAX_AXES_DISCOVERED) break;
    counts.set(tag.name, (counts.get(tag.name) ?? 0) + 1);
    const nth = counts.get(tag.name)!;
    const odId = attr(tag.attrs, 'data-od-id');
    const component = attr(tag.attrs, 'data-od-component')?.toLowerCase();
    const role = attr(tag.attrs, 'role')?.toLowerCase();

    if (tag.name === 'select') {
      const element = elementAt(body, tag);
      const selector = selectorFor(tag, nth);
      const options_: VariantAxisValue[] = [];
      for (const option of tags(element)) {
        if (option.closing || option.name !== 'option') continue;
        const inner = elementAt(element, option);
        const label = text(inner.replace(/^<option[^>]*>/i, '').replace(/<\/option>$/i, ''));
        const value = attr(option.attrs, 'value') ?? label;
        if (!label && !value) continue;
        options_.push({ id: valueId(value || label, `o${options_.length + 1}`), label: label || value, apply: 'dom', op: { kind: 'select', selector, value } });
      }
      if (options_.length >= 2) {
        const label = labelFor(body, tag, `选项 ${nth}`);
        axes.push({ id: slugId('select', label, taken), label, source: 'controls', selectedByDefault: true, ...pruneValues(options_), ...(odId ? { elementId: odId } : {}) });
      }
      continue;
    }

    // Custom dropdown (the dce6 `.sel` pattern): a trigger with
    // aria-haspopup="listbox"; the options are the role="option" items of the
    // nearest following role="listbox" at the same nesting level.
    if (attr(tag.attrs, 'aria-haspopup')?.toLowerCase() === 'listbox') {
      const triggerSelector = selectorFor(tag, nth, body);
      const after = body.slice(tag.end);
      const listboxOpen = [...tags(after)].find((t) => !t.closing && attr(t.attrs, 'role')?.toLowerCase() === 'listbox');
      if (listboxOpen) {
        const listElement = elementAt(after, listboxOpen);
        const listOdId = attr(listboxOpen.attrs, 'data-od-id');
        const listId = attr(listboxOpen.attrs, 'id');
        const listSelector = listOdId ? `[data-od-id="${cssEscape(listOdId)}"]` : listId ? `#${cssEscape(listId)}` : null;
        const values: VariantAxisValue[] = [];
        let optionIndex = 0;
        for (const option of tags(listElement)) {
          if (option.closing || attr(option.attrs, 'role')?.toLowerCase() !== 'option') continue;
          optionIndex += 1;
          const label = text(elementAt(listElement, option).replace(/^<[^>]+>/, ''));
          if (!label) continue;
          const value = attr(option.attrs, 'data-value') ?? label;
          // Options are reached from the trigger: the host resolves `trigger`
          // then walks to the sibling listbox, so no id is needed on the list.
          const optionSelector = listSelector
            ? `${listSelector} [role="option"]:nth-of-type(${optionIndex})`
            : `@listbox-after(${triggerSelector}) [role="option"]:nth-of-type(${optionIndex})`;
          values.push({ id: valueId(value || label, `o${optionIndex}`), label, apply: 'dom', op: { kind: 'pick', trigger: triggerSelector, selector: optionSelector } });
        }
        if (values.length >= 2) {
          // The field label sits before the dropdown's wrapper (`<span class="tb-label">集群</span><div class="sel">…`),
          // so look back from the wrapper, not from the trigger inside it.
          const wrapperStart = wrapperStartOf(body, tag.start);
          const current = text(elementAt(body, tag).replace(/^<[^>]+>/, ''));
          const label = labelFor(body, { ...tag, start: wrapperStart }, current || `选项 ${nth}`);
          const wrapperOdId = odId ?? nearestAncestorOdId(body, tag.start);
          axes.push({ id: slugId('pick', label, taken), label, source: 'controls', selectedByDefault: true, ...pruneValues(values), ...(wrapperOdId ? { elementId: wrapperOdId } : {}) });
        }
      }
      continue;
    }

    if (role === 'tablist' || (component && (tabRefs.has(component) || /\/tabs?$/.test(component)))) {
      const element = elementAt(body, tag);
      const values: VariantAxisValue[] = [];
      let tabIndex = 0;
      for (const tab of tags(element)) {
        if (tab.closing || attr(tab.attrs, 'role')?.toLowerCase() !== 'tab') continue;
        tabIndex += 1;
        const label = text(elementAt(element, tab).replace(/^<[^>]+>/, '')) || attr(tab.attrs, 'aria-label') || `标签 ${tabIndex}`;
        const tabOdId = attr(tab.attrs, 'data-od-id');
        const tabId = attr(tab.attrs, 'id');
        const selector = tabOdId ? `[data-od-id="${cssEscape(tabOdId)}"]` : tabId ? `#${cssEscape(tabId)}` : `${selectorFor(tag, nth, body)} [role="tab"]:nth-of-type(${tabIndex})`;
        values.push({ id: valueId(label, `t${tabIndex}`), label, apply: 'dom', op: { kind: 'tab', selector } });
      }
      if (values.length >= 2) {
        const label = labelFor(body, tag, '标签页');
        const wrapperOdId = odId ?? nearestAncestorOdId(body, tag.start);
        axes.push({ id: slugId('tabs', label, taken), label, source: 'controls', selectedByDefault: true, ...pruneValues(values), ...(wrapperOdId ? { elementId: wrapperOdId } : {}) });
      }
      continue;
    }

    if (tag.name === 'input') {
      const type = (attr(tag.attrs, 'type') ?? 'text').toLowerCase();
      if (type === 'checkbox' || role === 'switch') {
        const selector = selectorFor(tag, nth);
        const label = labelFor(body, tag, `开关 ${nth}`);
        axes.push({
          id: slugId('toggle', label, taken), label, source: 'controls', selectedByDefault: false,
          values: [
            { id: 'on', label: '开', apply: 'dom', op: { kind: 'check', selector, checked: true } },
            { id: 'off', label: '关', apply: 'dom', op: { kind: 'check', selector, checked: false } },
          ],
          ...(odId ? { elementId: odId } : {}),
        });
      } else if (type === 'radio') {
        const name = attr(tag.attrs, 'name') ?? `radio-${nth}`;
        const group = radioGroups.get(name) ?? { label: '', values: [], first: tag };
        const label = labelFor(body, tag, attr(tag.attrs, 'value') ?? `选项 ${group.values.length + 1}`);
        group.values.push({ id: valueId(attr(tag.attrs, 'value') ?? label, `r${group.values.length + 1}`), label, apply: 'dom', op: { kind: 'radio', selector: selectorFor(tag, nth) } });
        radioGroups.set(name, group);
      }
      continue;
    }

    if (role === 'switch' && (tag.name === 'button' || component)) {
      const selector = selectorFor(tag, nth);
      const label = labelFor(body, tag, `开关 ${nth}`);
      axes.push({
        id: slugId('toggle', label, taken), label, source: 'controls', selectedByDefault: false,
        values: [
          { id: 'on', label: '开', apply: 'dom', op: { kind: 'attr', selector, name: 'aria-checked', value: 'true' } },
          { id: 'off', label: '关', apply: 'dom', op: { kind: 'attr', selector, name: 'aria-checked', value: 'false' } },
        ],
        ...(odId ? { elementId: odId } : {}),
      });
    }
  }

  for (const [name, group] of radioGroups) {
    if (group.values.length < 2) continue;
    const fieldset = /<fieldset\b[^>]*>[\s\S]*?<legend\b[^>]*>([\s\S]*?)<\/legend>/i.exec(body.slice(Math.max(0, group.first.start - 2000), group.first.start));
    const label = fieldset ? text(fieldset[1]!) : name;
    axes.push({ id: slugId('radio', label, taken), label, source: 'controls', selectedByDefault: false, ...pruneValues(group.values) });
  }

  for (const manual of options.manualAxes ?? []) {
    if (taken.has(manual.id)) continue;
    taken.add(manual.id);
    axes.push({ ...manual, source: 'manual' });
  }

  return axes;
}

// ------------------------------------------------------------------ plan ----

const SOURCE_PRIORITY: Record<VariantAxisSource, number> = { 'page-state': 0, spec: 1, controls: 2, manual: 3, component: 4 };

/** Which axes the picker pre-checks: ≤`axes` by source priority, selects/tabs before toggles. */
export function defaultSelectedAxes(axes: VariantAxis[]): string[] {
  const ranked = [...axes]
    .filter((axis) => axis.selectedByDefault)
    .sort((a, b) => SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source] || (a.values.length > 2 ? 0 : 1) - (b.values.length > 2 ? 0 : 1));
  return ranked.slice(0, VARIANT_EXPANSION_LIMITS.axes).map((axis) => axis.id);
}

export interface BuildVariantPlanInput {
  file: string;
  axes: VariantAxis[];
  /** Chosen axes with their chosen value ids (in picker order). */
  selection: Array<{ id: string; values: string[] }>;
  cap?: number;
}

/**
 * The Cartesian product of the chosen axes' values, named and ordered; when
 * it exceeds the cap the product is split into groups on the first axis
 * (each group ≤ cap when possible) and `overflow` says so. Beyond the hard
 * cap nothing is produced.
 */
export function buildVariantPlan(input: BuildVariantPlanInput): VariantPlanResponse {
  const cap = Math.min(input.cap ?? VARIANT_EXPANSION_LIMITS.variants, VARIANT_EXPANSION_LIMITS.variants);
  const chosen = input.selection
    .map((pick) => {
      const axis = input.axes.find((candidate) => candidate.id === pick.id);
      if (!axis) return null;
      const all = [...axis.values, ...(axis.moreValues ?? [])];
      const values = pick.values.map((id) => all.find((value) => value.id === id)).filter((value): value is VariantAxisValue => Boolean(value));
      return values.length > 0 ? { axis, values } : null;
    })
    .filter((entry): entry is { axis: VariantAxis; values: VariantAxisValue[] } => entry !== null)
    .slice(0, VARIANT_EXPANSION_LIMITS.axes);
  const layout: VariantPlanResponse['layout'] = {};
  if (chosen[0]) layout.rowsAxis = chosen[0].axis.id;
  if (chosen[1]) layout.colsAxis = chosen[1].axis.id;
  if (chosen[2]) layout.tabsAxis = chosen[2].axis.id;
  const axes = chosen.map((entry) => entry.axis);
  const total = chosen.reduce((product, entry) => product * entry.values.length, chosen.length > 0 ? 1 : 0);
  if (total === 0) return { file: input.file, axes, variants: [], layout };
  if (total > VARIANT_EXPANSION_LIMITS.hardCap) {
    return { file: input.file, axes, variants: [], layout, overflow: { total, cap: VARIANT_EXPANSION_LIMITS.hardCap, suggestion: 'too-many' } };
  }
  const combos: VariantRef[] = [];
  const walk = (index: number, picked: Array<{ axis: VariantAxis; value: VariantAxisValue }>) => {
    if (index === chosen.length) {
      const axesMap: Record<string, string> = {};
      for (const { axis, value } of picked) axesMap[axis.id] = value.id;
      const ops = picked.flatMap(({ value }) => (value.op ? [value.op] : []));
      const applies = new Set(picked.map(({ value }) => value.apply));
      const apply: VariantApply = applies.has('agent') ? 'agent' : applies.has('od-state') ? 'od-state' : 'dom';
      // A lone value the page reaches by its own state name (a page-state or a
      // mapped spec state) IS that page state: the variant keeps the page's name.
      const own = picked.length === 1 && picked[0]!.value.apply === 'od-state' && STATE_RE.test(picked[0]!.value.id) ? picked[0]!.value.id : null;
      const hints = picked.flatMap(({ value }) => (value.hint ? [value.hint] : []));
      combos.push({
        file: input.file,
        state: own ?? variantStateName(axesMap),
        label: picked.map(({ value }) => value.label).join(' · '),
        axes: axesMap,
        apply,
        ...(ops.length > 0 ? { ops } : {}),
        ...(hints.length > 0 ? { hint: hints.join('；') } : {}),
      });
      return;
    }
    for (const value of chosen[index]!.values) walk(index + 1, [...picked, { axis: chosen[index]!.axis, value }]);
  };
  walk(0, []);
  if (total <= cap) return { file: input.file, axes, variants: combos, layout };
  const first = chosen[0]!;
  const groups: VariantPlanGroup[] = first.values.map((value) => ({
    fixed: { [first.axis.id]: value.id },
    label: `${first.axis.label}：${value.label}`,
    variants: combos.filter((variant) => variant.axes[first.axis.id] === value.id),
  }));
  return {
    file: input.file, axes, variants: combos, groups, layout,
    overflow: { total, cap, suggestion: groups.every((group) => group.variants.length <= cap) ? 'group' : 'sample' },
  };
}

/** First / last / middle value of every axis — the "sample" answer to overflow. */
export function sampleVariantSelection(selection: Array<{ id: string; values: string[] }>): Array<{ id: string; values: string[] }> {
  return selection.map((pick) => {
    if (pick.values.length <= 3) return pick;
    const mid = pick.values[Math.floor(pick.values.length / 2)]!;
    return { id: pick.id, values: [pick.values[0]!, mid, pick.values[pick.values.length - 1]!] };
  });
}

// ---------------------------------------------------------------- bridge ----

/**
 * Dormant preview bridge: applies a variant on `od:variant-apply`. Standard
 * events only (`input`/`change`/`click`) so the page's own listeners run.
 * With `replaceUrl`, `?od-state=` is written into the frame URL first — the
 * host injects this at document start, before any page script reads it.
 */
export function buildVariantBridgeScript(): string {
  return `<script ${VARIANT_BRIDGE_SCRIPT_ATTR}>(function(){
  var pendingState = null;
  function q(sel){
    var m = /^@listbox-after\\((.*)\\)\\s+(.*)$/.exec(sel);
    if (m) { try { var trig = document.querySelector(m[1]); var node = trig; while (node && node !== document.body) { var lb = node.querySelector ? node.querySelector('[role="listbox"]') : null; if (lb && lb !== trig) return lb.querySelector(m[2]); node = node.parentElement; } } catch (e) {} return null; }
    try { return document.querySelector(sel); } catch (e) { return null; }
  }
  function fire(el, type){ try { el.dispatchEvent(new Event(type, { bubbles: true })); } catch (e) {} }
  function apply(op){
    var el = q(op.selector);
    if (!el) return 'missing';
    switch (op.kind) {
      case 'select': el.value = op.value; if (el.value !== op.value) { var o = Array.prototype.find.call(el.options || [], function(x){ return x.textContent.trim() === op.value; }); if (o) el.value = o.value; } fire(el,'input'); fire(el,'change'); return null;
      case 'check': el.checked = !!op.checked; fire(el,'input'); fire(el,'change'); return null;
      case 'radio': el.checked = true; fire(el,'input'); fire(el,'change'); return null;
      case 'tab': el.click(); return null;
      case 'pick': { var t = q(op.trigger); if (t) t.click(); var o2 = q(op.selector); if (!o2) return 'missing'; o2.click(); return null; }
      case 'attr': if (op.value === null) el.removeAttribute(op.name); else el.setAttribute(op.name, op.value); return null;
      case 'class': (op.remove||[]).forEach(function(c){ el.classList.remove(c); }); (op.add||[]).forEach(function(c){ el.classList.add(c); }); return null;
      case 'text': el.textContent = op.text; return null;
      case 'hidden': el.hidden = !!op.hidden; return null;
      default: return 'unknown';
    }
  }
  function fingerprint(){ var b = document.body; return b ? (b.innerText || b.textContent || '').length + ':' + b.querySelectorAll('*').length : ''; }
  function run(msg){
    var before = fingerprint();
    var applied = 0, failed = [];
    (msg.ops || []).forEach(function(op){ var reason = apply(op); if (reason) failed.push({ op: op, reason: reason }); else applied += 1; });
    // A timer, not requestAnimationFrame: the frame may sit outside the host's
    // viewport, where Chromium never paints it and rAF never fires.
    setTimeout(function(){
      var reply = { type: '${VARIANT_APPLIED_MESSAGE}', state: msg.state, applied: applied, failed: failed, changed: fingerprint() !== before };
      if (msg.wantHtml) {
        try {
          var clone = document.documentElement.cloneNode(true);
          var hostNodes = clone.querySelectorAll('[data-od-component-marks-bridge],[data-od-component-marks-style],[data-od-spec-pins-bridge],[data-od-spec-pins-style],[${VARIANT_BRIDGE_SCRIPT_ATTR}],[data-od-snapshot-bridge],[data-od-tweaks-bridge-style],[data-od-tweaks-bridge],[data-od-preview-content-size-bridge],[data-od-export-capture-bridge],[data-od-srcdoc-transport],[data-od-component-badges],[data-od-selection-bridge],[data-od-palette-bridge],[data-od-manual-edit-bridge]');
          for (var i = 0; i < hostNodes.length; i++) { var n = hostNodes[i]; if (n.parentNode) n.parentNode.removeChild(n); }
          var html = '<!doctype html>' + clone.outerHTML;
          if (html.length <= ${VARIANT_HTML_REPLY_MAX_CHARS}) reply.html = html;
        } catch (e) {}
      }
      try { parent.postMessage(reply, '*'); } catch (e) {}
    }, 50);
  }
  window.addEventListener('message', function(ev){
    var d = ev && ev.data; if (!d || d.type !== '${VARIANT_APPLY_MESSAGE}') return;
    if (document.readyState === 'loading') { pendingState = d; return; }
    run(d);
  });
  document.addEventListener('DOMContentLoaded', function(){ if (pendingState) { var d = pendingState; pendingState = null; run(d); } });
})();</script>`;
}

/**
 * Document-start shim: writes `?od-state=<state>` into the frame's URL before
 * any page script runs, so a page that reads the parameter on load renders
 * that state in a srcDoc frame too.
 */
export function buildVariantUrlStateShim(state: string): string {
  const safe = JSON.stringify(state);
  return `<script ${VARIANT_BRIDGE_SCRIPT_ATTR}="url">(function(){try{var u=new URL(location.href);u.searchParams.set(${JSON.stringify(OD_STATE_PARAM)},${safe});history.replaceState(history.state,'',u.toString());}catch(e){}})();</script>`;
}

/**
 * "Promote to a page state": a deterministic script the host appends to the
 * page so `?od-state=<state>` replays the variant's DOM ops on load — no agent
 * needed. Re-running replaces the previous block.
 */
export function buildVariantStatesScript(states: Array<{ state: string; ops: VariantDomOp[] }>): string {
  const table = JSON.stringify(Object.fromEntries(states.map((entry) => [entry.state, entry.ops]))).replace(/</g, '\\u003c');
  return `<script ${VARIANT_STATES_SCRIPT_ATTR}>(function(){
  var states = ${table};
  var state = new URLSearchParams(location.search).get(${JSON.stringify(OD_STATE_PARAM)});
  // One literal case per state: this is the form the Flow discoverer and
  // other readers of hand-written pages already recognise as "a state this
  // page declares", so a promoted page needs no attribute on <body>.
  switch (state) { ${states.map((entry) => `case ${JSON.stringify(entry.state)}:`).join(' ')} break; default: return; }
  var ops = states[state]; if (!ops) return;
  function q(sel){
    var m = /^@listbox-after\\((.*)\\)\\s+(.*)$/.exec(sel);
    if (m) { try { var trig = document.querySelector(m[1]); var node = trig; while (node && node !== document.body) { var lb = node.querySelector ? node.querySelector('[role="listbox"]') : null; if (lb && lb !== trig) return lb.querySelector(m[2]); node = node.parentElement; } } catch (e) {} return null; }
    try { return document.querySelector(sel); } catch (e) { return null; }
  }
  function fire(el, t){ try { el.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {} }
  function go(){ ops.forEach(function(op){ var el = q(op.selector); if (!el) return;
    if (op.kind === 'select') { el.value = op.value; fire(el,'input'); fire(el,'change'); }
    else if (op.kind === 'check') { el.checked = !!op.checked; fire(el,'input'); fire(el,'change'); }
    else if (op.kind === 'radio') { el.checked = true; fire(el,'input'); fire(el,'change'); }
    else if (op.kind === 'tab') { el.click(); }
    else if (op.kind === 'pick') { var t = q(op.trigger); if (t) t.click(); el.click(); }
    else if (op.kind === 'attr') { if (op.value === null) el.removeAttribute(op.name); else el.setAttribute(op.name, op.value); }
    else if (op.kind === 'class') { (op.remove||[]).forEach(function(c){ el.classList.remove(c); }); (op.add||[]).forEach(function(c){ el.classList.add(c); }); }
    else if (op.kind === 'text') { el.textContent = op.text; }
    else if (op.kind === 'hidden') { el.hidden = !!op.hidden; }
  }); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();</script>`;
}

/** The `state → ops` table of a promoted-states script (the script body or the whole page), or null. */
export function readVariantStatesTable(html: string): Record<string, VariantDomOp[]> | null {
  const m = /var states\s*=\s*(\{.*\});[ \t]*\r?\n/.exec(html);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]!) as Record<string, unknown>;
    const out: Record<string, VariantDomOp[]> = {};
    for (const [key, value] of Object.entries(parsed)) if (Array.isArray(value)) out[key] = value as VariantDomOp[];
    return out;
  } catch {
    return null;
  }
}

/**
 * Insert or replace the promoted-states block right before `</body>`. The
 * block is the page's only declaration of those states (its `switch` cases
 * and its table keys); nothing is written on `<body>`, whose `data-od-state`
 * marks *which state a region belongs to* for Flow edge discovery — a
 * space-joined list there would re-home or drop every navigation edge.
 */
export function injectVariantStatesScript(html: string, states: Array<{ state: string; ops: VariantDomOp[] }>): string {
  const withoutOld = html.replace(new RegExp(`<script ${VARIANT_STATES_SCRIPT_ATTR}>[\\s\\S]*?<\\/script>\\n?`, 'g'), '');
  const script = buildVariantStatesScript(states);
  // Structural lookup: a `</body>` an author wrote into a script string is content, not the boundary.
  const close = findRealTagOffset(withoutOld, HTML_TAG_PATTERNS.bodyClose);
  return close >= 0 ? `${withoutOld.slice(0, close)}${script}\n${withoutOld.slice(close)}` : `${withoutOld}\n${script}`;
}

/** The states a page declares: `data-od-state` attributes plus `od-state` string comparisons in inline scripts. */
export function discoverPageStates(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/data-od-state\s*=\s*"([^"]*)"/g)) for (const s of m[1]!.split(/\s+/)) if (STATE_RE.test(s)) out.add(s);
  for (const m of html.matchAll(/data-od-state\s*=\s*'([^']*)'/g)) for (const s of m[1]!.split(/\s+/)) if (STATE_RE.test(s)) out.add(s);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map((m) => ({ attrs: m[1]!, body: m[2]! }));
  for (const { attrs, body: script } of scripts) {
    if (!/od-state/.test(script)) continue;
    // A promoted-states block: its table keys ARE the states; its literals are ops.
    if (new RegExp(VARIANT_STATES_SCRIPT_ATTR).test(attrs)) {
      for (const key of Object.keys(readVariantStatesTable(script) ?? {})) if (STATE_RE.test(key)) out.add(key);
      continue;
    }
    // Hand-written pages: the variable that received `.get('od-state')` compared to a literal.
    const variables = [...script.matchAll(/(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=[^;]*\.get\(\s*['"]od-state['"]\s*\)/g)].map((m) => m[1]!);
    for (const variable of variables) {
      const v = variable.replace(/\$/g, '\\$');
      for (const m of script.matchAll(new RegExp(`\\b${v}\\s*(?:===?|!==?)\\s*['"]([A-Za-z0-9][A-Za-z0-9._:-]{0,63})['"]`, 'g'))) out.add(m[1]!);
      for (const m of script.matchAll(new RegExp(`['"]([A-Za-z0-9][A-Za-z0-9._:-]{0,63})['"]\\s*(?:===?|!==?)\\s*\\b${v}\\b`, 'g'))) out.add(m[1]!);
      if (new RegExp(`switch\\s*\\(\\s*${v}\\s*\\)`).test(script)) {
        for (const m of script.matchAll(/case\s+['"]([A-Za-z0-9][A-Za-z0-9._:-]{0,63})['"]\s*:/g)) out.add(m[1]!);
      }
    }
    for (const m of script.matchAll(/\.get\(\s*['"]od-state['"]\s*\)\s*(?:===?|!==?)\s*['"]([A-Za-z0-9][A-Za-z0-9._:-]{0,63})['"]/g)) out.add(m[1]!);
  }
  return [...out];
}
