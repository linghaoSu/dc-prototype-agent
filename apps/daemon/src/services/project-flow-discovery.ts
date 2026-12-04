import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parse } from '@babel/parser';
import { load, type CheerioAPI } from 'cheerio';
import {
  isProjectFlowEdgeKind, normalizePrototypeStateReference, parseSpecSnapshotRefs, PROJECT_FLOW_EDGE_PROVENANCE_RANK,
  PROJECT_FLOW_NAV_ATTRIBUTE, PROJECT_FLOW_NAV_KIND_ATTRIBUTE, PROJECT_FLOW_NAV_LABEL_ATTRIBUTE, PROJECT_FLOW_TRIGGER_MAX,
  SPEC_SNAPSHOT_STATE_PARAM,
  type PrototypeStateReference, type ProjectFlowEdge, type ProjectFlowEdgeKind, type ProjectFlowEdgeProvenance,
  type ProjectFlowEdgeRequest, type ProjectFlowEntry,
} from '@open-design/contracts';
import { resolvePrototypeResource } from './prototype-dependencies.js';

export const FLOW_DEFAULT_VIEWPORT = { width: 1280, height: 960 } as const;
export const FLOW_MAX_NODES = 256;
/** Shared with the Flow loader: every HTML file it accepts must be discoverable. */
export const FLOW_MAX_HTML_FILES = 256;
const MAX_EDGES = 1024;
const MAX_OCCURRENCES = 20_000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
/** More inferred links than this between one page pair fold into one relation. */
const FAN_FOLD_THRESHOLD = 3;
type AstNode = Record<string, unknown>;
type Element = Parameters<CheerioAPI>[0];
export interface FlowSourcePage { file: string; html: string }
export interface DiscoveredFlowNode extends PrototypeStateReference { title: string; declared: boolean }
/** Manual overrides keyed by relation id, persisted beside the authored edges. */
export interface FlowEdgeOverride { hidden?: true; mergedInto?: string; kind?: ProjectFlowEdgeKind }
export interface FlowDiscoveryOptions {
  /** User-pinned entry page; ignored when it is not a discovered page. */
  entry?: string | null;
  overrides?: Readonly<Record<string, FlowEdgeOverride>>;
  /** Runtime observations whose page content still matches. */
  observed?: readonly ProjectFlowEdgeRequest[];
}
export interface FlowDiscovery { nodes: DiscoveredFlowNode[]; edges: ProjectFlowEdge[]; entry: ProjectFlowEntry | null }

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function walk(value: unknown, visit: (node: AstNode) => void): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const child of value) walk(child, visit); return; }
  const node = value as AstNode; visit(node);
  for (const [key, child] of Object.entries(node)) if (!['loc', 'comments', 'tokens', 'errors'].includes(key)) walk(child, visit);
}
const identifier = (node: unknown): string | null => node && typeof node === 'object' && (node as AstNode).type === 'Identifier' ? String((node as AstNode).name) : null;
const literal = (node: unknown): string | null => node && typeof node === 'object' && (node as AstNode).type === 'StringLiteral' ? String((node as AstNode).value) : null;
function member(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as AstNode;
  if (n.type === 'Identifier') return identifier(n);
  if (n.type !== 'MemberExpression' && n.type !== 'OptionalMemberExpression') return null;
  const base = member(n.object), property = n.computed ? literal(n.property) : identifier(n.property);
  return base && property ? base + '.' + property : null;
}
function scriptFacts(text: string): { states: string[]; navigations: string[] } {
  let tree: unknown;
  try { tree = parse(text, { sourceType: 'unambiguous', errorRecovery: true, allowReturnOutsideFunction: true }); }
  catch { return { states: [], navigations: [] }; }
  const stateVariables = new Set<string>(), states = new Set<string>(), navigations = new Set<string>();
  const isStateRead = (value: unknown) => {
    let found = false;
    walk(value, node => {
      const args = node.arguments as unknown[] | undefined;
      const callee = node.callee as AstNode | undefined;
      const property = callee?.computed ? literal(callee.property) : identifier(callee?.property);
      if (node.type === 'CallExpression' && callee?.type === 'MemberExpression' && property === 'get' && literal(args?.[0]) === SPEC_SNAPSHOT_STATE_PARAM) found = true;
    });
    return found;
  };
  walk(tree, node => { if (node.type === 'VariableDeclarator' && isStateRead(node.init)) { const name = identifier(node.id); if (name) stateVariables.add(name); } });
  walk(tree, node => {
    if (node.type === 'BinaryExpression' && ['===', '==', '!==', '!='].includes(String(node.operator))) {
      if (stateVariables.has(identifier(node.left) ?? '') || isStateRead(node.left)) { const state = literal(node.right); if (state) states.add(state); }
      if (stateVariables.has(identifier(node.right) ?? '') || isStateRead(node.right)) { const state = literal(node.left); if (state) states.add(state); }
    }
    if (node.type === 'SwitchStatement' && (stateVariables.has(identifier(node.discriminant) ?? '') || isStateRead(node.discriminant))) {
      for (const arm of node.cases as AstNode[]) { const state = literal(arm.test); if (state) states.add(state); }
    }
    if (node.type === 'AssignmentExpression' && /^(?:window\.|document\.)?location(?:\.href)?$/.test(member(node.left) ?? '')) { const url = literal(node.right); if (url) navigations.add(url); }
    if (node.type === 'CallExpression' && /^(?:(?:window\.|document\.)?location\.(?:assign|replace)|window\.open)$/.test(member(node.callee) ?? '')) { const url = literal((node.arguments as unknown[])?.[0]); if (url) navigations.add(url); }
  });
  return { states: [...states], navigations: [...navigations] };
}

/** Labels that differ only by record numbers (`vm-001`, `vm-002`) describe one relation. */
export function normalizeFlowLabel(label: string): string {
  return label.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim().replace(/\d+/gu, '#');
}
/** Stable across provenance and kind refinements so overrides keep their target. */
export function flowEdgeId(fromFile: string, to: string | null, externalUrl: string | null, label: string, global = false): string {
  return 'edge-' + sha(JSON.stringify([fromFile, to, externalUrl, global ? '\u0000global' : normalizeFlowLabel(label)])).slice(0, 24);
}
const clip = (value: string | undefined | null, max = PROJECT_FLOW_TRIGGER_MAX) => {
  const text = (value ?? '').replace(/\s+/gu, ' ').trim();
  return Array.from(text).slice(0, max).join('');
};

export function normalizeFlowEdgeRequest(input: ProjectFlowEdgeRequest): ProjectFlowEdgeRequest {
  if (!input || !['manual', 'observed'].includes(input.provenance)) throw new RangeError('Invalid navigation provenance.');
  const from = normalizePrototypeStateReference(input.from), to = input.to === null ? null : normalizePrototypeStateReference(input.to);
  let externalUrl: string | null = null;
  if (input.externalUrl != null) {
    const url = new URL(input.externalUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || input.externalUrl.length > 2048 || to) throw new RangeError('Invalid external navigation.');
    let pathname: string; try { pathname = decodeURIComponent(url.pathname); } catch { throw new RangeError('Invalid external navigation.'); }
    if (/\/api\/projects\/[^/]+\/(?:preview|raw|flow\/images)(?:\/|$)/i.test(pathname)
      || [...url.searchParams.keys()].some(key => /^(?:od[-_](?:preview[-_](?:scope|token)|tool[-_]token|session)|access_token|refresh_token|id_token|api[_-]?key|(?:runtime|control)[_-]?key|token|authorization|credential|secret)$/i.test(key))) throw new RangeError('Navigation must not persist credentials.');
    externalUrl = url.href;
  }
  if (!to && !externalUrl) throw new RangeError('Navigation needs a page or an external URL.');
  if (input.label !== undefined && (typeof input.label !== 'string' || input.label.length > 160)) throw new RangeError('Invalid navigation label.');
  if (input.kind !== undefined && !isProjectFlowEdgeKind(input.kind)) throw new RangeError('Invalid navigation kind.');
  if (input.trigger !== undefined && input.trigger !== null && (typeof input.trigger !== 'string' || input.trigger.length > PROJECT_FLOW_TRIGGER_MAX)) throw new RangeError('Invalid navigation trigger.');
  return {
    from, to, externalUrl, label: input.label?.trim() ?? '', provenance: input.provenance,
    ...(input.kind ? { kind: input.kind } : {}), ...(input.trigger ? { trigger: clip(input.trigger) } : {}),
  };
}

/**
 * The page a static link opens, or null when it does not open a page.
 * A fragment-only link (`#`, `#section`) scrolls within the current document
 * and never changes page or state; a query-only link reloads the current page;
 * a folder link (`checkout/`, `./`, `/`, `..`) opens that folder's index.html.
 */
function navigationTarget(from: string, raw: string): string | null {
  if (raw.startsWith('#')) return null;
  const path = raw.split(/[?#]/, 1)[0] ?? '';
  if (!path) return raw.startsWith('?') ? from : null;
  const folder = path.endsWith('/') || /(?:^|\/)\.{1,2}$/.test(path);
  return resolvePrototypeResource(from, folder ? `${path.replace(/\/?$/, '/')}index.html` : path);
}

/** Site chrome: a link here repeats on every page and says nothing about the flow. */
const GLOBAL_LANDMARKS = 'nav, [role="navigation"], .breadcrumb, .breadcrumbs, [aria-label*="breadcrumb" i]';
const CHROME_LANDMARKS = 'header, footer, aside, [role="banner"], [role="contentinfo"], [role="complementary"]';
const CONTENT_LANDMARKS = 'main, article, [role="main"], dialog, [role="dialog"]';
const CHROME_CLASS = /(?:^|[-_\s])(?:nav|navbar|navigation|sidebar|sidenav|side-nav|menu|menubar|topbar|top-bar|tabbar|tab-bar|bottom-nav|appbar|app-bar|header|footer|breadcrumbs?)(?:[-_\s]|$)/iu;
const BACK_TEXT = /^(?:返回|上一步|上一页|取消|关闭|退出)|^(?:back|go back|cancel|previous|prev|close)(?:\b|$)/iu;
const BACK_CLASS = /(?:^|[-_\s])(?:back|btn-back|go-back)(?:[-_\s]|$)/iu;

type RegionHint = 'global' | 'back' | null;
function regionHint($: CheerioAPI, element: Element, label: string): RegionHint {
  const node = $(element);
  if (BACK_TEXT.test(label.replace(/^[\s←‹<«⟵]+/u, '')) || BACK_CLASS.test(node.attr('class') ?? '')) return 'back';
  if (node.closest(GLOBAL_LANDMARKS).length) return 'global';
  if (node.closest(CONTENT_LANDMARKS).length) return null;
  if (node.closest(CHROME_LANDMARKS).length) return 'global';
  for (const ancestor of [element, ...node.parents().toArray()]) {
    const classes = $(ancestor).attr('class') ?? '';
    if (classes && CHROME_CLASS.test(classes)) return 'global';
  }
  return null;
}

function selectorSummary($: CheerioAPI, element: Element): string {
  const node = $(element);
  const tag = (element as { tagName?: string }).tagName?.toLowerCase() ?? 'element';
  const id = node.attr('id'), classes = (node.attr('class') ?? '').split(/\s+/u).filter(Boolean).slice(0, 2);
  return clip(`${tag}${id ? `#${id}` : ''}${classes.map(name => `.${name}`).join('')}`);
}
/** Label order: data-od-nav-label > aria-label > visible text > title > selector summary. */
function triggerFacts($: CheerioAPI, element: Element): { label: string; trigger: string } {
  const node = $(element);
  let text = node.text();
  if (!text.trim() && (element as { tagName?: string }).tagName?.toLowerCase() === 'form') {
    const submit = node.find('button[type="submit"], button:not([type]), input[type="submit"]').first();
    text = submit.text() || submit.attr('value') || '';
  }
  if (!text.trim()) text = node.find('img[alt]').first().attr('alt') ?? '';
  const selector = selectorSummary($, element);
  const visible = clip(text), aria = clip(node.attr('aria-label'));
  const label = clip(node.attr(PROJECT_FLOW_NAV_LABEL_ATTRIBUTE)) || aria || visible || clip(node.attr('title')) || selector;
  return { label, trigger: visible || aria || selector };
}

interface Occurrence {
  from: PrototypeStateReference;
  to: PrototypeStateReference | null;
  externalUrl: string | null;
  label: string;
  trigger: string | null;
  provenance: ProjectFlowEdgeProvenance;
  /** Declared or manual meaning; wins over every derived kind. */
  kind: ProjectFlowEdgeKind | null;
  hint: RegionHint | 'external';
  /** A form submission continues the flow; it is never inferred to be a return. */
  forward?: boolean;
}
interface Aggregate { id: string; occurrence: Occurrence; kind: ProjectFlowEdgeKind; explicit: boolean; count: number; trigger: string | null }

function kindOf(occurrence: Occurrence): ProjectFlowEdgeKind {
  if (occurrence.kind) return occurrence.kind;
  if (occurrence.externalUrl || occurrence.hint === 'external') return 'external';
  if (occurrence.to && occurrence.to.file === occurrence.from.file) return 'state';
  return occurrence.hint ?? 'primary';
}

/** The relation id an authored record folds into. */
export function flowEdgeIdForRequest(record: ProjectFlowEdgeRequest): string {
  const kind = kindOf({ from: record.from, to: record.to, externalUrl: record.externalUrl ?? null, label: record.label ?? '', trigger: null, provenance: record.provenance, kind: record.kind ?? null, hint: null });
  return flowEdgeId(record.from.file, record.to?.id ?? null, record.externalUrl ?? null, record.label ?? '', kind === 'global');
}

/** Read-only source discovery. The caller supplies only its authorized clone's
 * bytes. Four sources fold into one relation per (page, target, label):
 * manual > declared (`data-od-nav`) > observed (headless clicks) > inferred
 * (links, forms, inline scripts). This scanner never executes scripts or
 * fetches URLs. */
export function discoverProjectFlow(pages: readonly FlowSourcePage[], documents: readonly FlowSourcePage[] = [], authored: readonly ProjectFlowEdgeRequest[] = [], options: FlowDiscoveryOptions = {}): FlowDiscovery {
  if (pages.length + documents.length > FLOW_MAX_HTML_FILES) throw new RangeError('Flow page count exceeds the limit.');
  const nodes = new Map<string, DiscoveredFlowNode>();
  const titles = new Map<string, string>(), declared = new Set<string>();
  const defaultRefs = new Map<string, PrototypeStateReference>();
  const raw: Array<{ from: PrototypeStateReference; value: string; label: string; trigger: string | null; provenance: 'declared' | 'inferred'; kind: ProjectFlowEdgeKind | null; hint: Occurrence['hint']; forward?: boolean }> = [];
  const pushRaw = (entry: typeof raw[number]) => { if (raw.length < MAX_OCCURRENCES) raw.push(entry); };
  const addNode = (ref: PrototypeStateReference, isDeclared = false) => {
    const existing = nodes.get(ref.id);
    if (!existing && nodes.size >= FLOW_MAX_NODES) throw new RangeError('Flow state count exceeds the limit.');
    if (isDeclared) declared.add(ref.id);
    nodes.set(ref.id, { ...ref, title: titles.get(ref.file) ?? posix.basename(ref.file), declared: isDeclared || existing?.declared === true });
  };
  for (const page of [...pages].sort((a, b) => a.file.localeCompare(b.file))) {
    if (Buffer.byteLength(page.html) > MAX_HTML_BYTES) throw new RangeError('Flow HTML size exceeds the limit.');
    const ref = normalizePrototypeStateReference({ file: page.file, state: null, viewport: FLOW_DEFAULT_VIEWPORT });
    const html = load(page.html);
    titles.set(page.file, (html('title').first().text().trim() || html('h1').first().text().trim() || posix.basename(page.file)).slice(0, 160));
    defaultRefs.set(page.file, ref); addNode(ref, true);
    const states = new Set<string>();
    html('[data-od-state]').each((_index, element) => { const state = html(element).attr('data-od-state'); if (state) states.add(state); });
    html('script:not([src])').each((_index, element) => {
      const facts = scriptFacts(html(element).html() ?? '');
      for (const state of facts.states) states.add(state);
      for (const value of facts.navigations) pushRaw({ from: ref, value, label: '', trigger: null, provenance: 'inferred', kind: null, hint: null });
    });
    for (const state of states) { try { addNode(normalizePrototypeStateReference({ ...ref, state }), true); } catch (error) { if (error instanceof RangeError && error.message.includes('exceeds')) throw error; } }
    const fromFor = (element: Element): PrototypeStateReference | null => {
      const state = html(element).closest('[data-od-state]').attr('data-od-state');
      if (!state) return ref;
      try { return normalizePrototypeStateReference({ ...ref, state }); } catch { return null; }
    };
    html(`[${PROJECT_FLOW_NAV_ATTRIBUTE}]`).each((_index, element) => {
      const value = html(element).attr(PROJECT_FLOW_NAV_ATTRIBUTE)?.trim(), from = fromFor(element);
      if (!value || !from) return;
      const declaredKind = html(element).attr(PROJECT_FLOW_NAV_KIND_ATTRIBUTE)?.trim();
      const { label, trigger } = triggerFacts(html, element);
      pushRaw({ from, value, label, trigger, provenance: 'declared', kind: isProjectFlowEdgeKind(declaredKind) && declaredKind !== 'state' ? declaredKind : null,
        hint: html(element).attr('target') === '_blank' ? 'external' : null });
    });
    html(`a[href], area[href], form[action], [data-href]`).each((_index, element) => {
      if (html(element).attr(PROJECT_FLOW_NAV_ATTRIBUTE) !== undefined) return;
      const value = html(element).attr('href') ?? html(element).attr('action') ?? html(element).attr('data-href'), from = fromFor(element);
      if (!value || !from) return;
      const { label, trigger } = triggerFacts(html, element);
      pushRaw({ from, value, label, trigger, provenance: 'inferred', kind: null,
        hint: html(element).attr('target') === '_blank' ? 'external' : regionHint(html, element, label),
        ...((element as { tagName?: string }).tagName?.toLowerCase() === 'form' ? { forward: true } : {}) });
    });
    html('[onclick]').each((_index, element) => {
      if (html(element).attr(PROJECT_FLOW_NAV_ATTRIBUTE) !== undefined) return;
      const from = fromFor(element);
      if (!from) return;
      const { label, trigger } = triggerFacts(html, element);
      for (const value of scriptFacts(html(element).attr('onclick') ?? '').navigations) {
        pushRaw({ from, value, label, trigger, provenance: 'inferred', kind: null, hint: regionHint(html, element, label) });
      }
    });
  }
  for (const document of documents) {
    if (Buffer.byteLength(document.html) > MAX_HTML_BYTES) throw new RangeError('Flow document size exceeds the limit.');
    for (const ref of parseSpecSnapshotRefs(document.html, document.file)) {
      try { const tuple = normalizePrototypeStateReference({ file: ref.src, state: ref.state, viewport: ref.viewport }); addNode(tuple, defaultRefs.has(tuple.file) && (tuple.state === null || [...declared].some(id => nodes.get(id)?.file === tuple.file && nodes.get(id)?.state === tuple.state))); }
      catch (error) { if (error instanceof RangeError && error.message.includes('exceeds')) throw error; }
    }
  }

  const occurrences: Occurrence[] = [];
  for (const nav of raw) {
    const value = nav.value.trim();
    if (/^https?:\/\//iu.test(value)) {
      try {
        const request = normalizeFlowEdgeRequest({ from: nav.from, to: null, externalUrl: value, label: nav.label, provenance: 'manual' });
        occurrences.push({ ...nav, to: null, externalUrl: request.externalUrl ?? null, hint: 'external' });
      } catch { /* malformed or credential-bearing URL */ }
      continue;
    }
    // `javascript:`, `mailto:`, `tel:` and other schemes never open a page.
    if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) continue;
    const file = navigationTarget(nav.from.file, value);
    if (!file || !/\.html?$/iu.test(file)) continue;
    try {
      // Record identifiers (`detail.html?id=vm-001`) address the same page; only
      // the od-state query selects a different node.
      const query = new URL(value, 'https://flow.invalid/' + nav.from.file).searchParams;
      const to = normalizePrototypeStateReference({ file, state: query.get(SPEC_SNAPSHOT_STATE_PARAM), viewport: nav.from.viewport });
      // A link back to the exact state it sits in navigates nowhere.
      if (to.id === nav.from.id) continue;
      addNode(to, declared.has(to.id));
      occurrences.push({ from: nav.from, to, externalUrl: null, label: nav.label, trigger: nav.trigger, provenance: nav.provenance, kind: nav.kind, hint: nav.hint, ...(nav.forward ? { forward: true } : {}) });
    } catch (error) { if (error instanceof RangeError && error.message.includes('exceeds')) throw error; }
  }
  for (const [source, list] of [['observed', options.observed ?? []], ['authored', authored]] as const) {
    for (const input of list) {
      let edge: ProjectFlowEdgeRequest;
      try { edge = normalizeFlowEdgeRequest(input); } catch (error) { if (source === 'authored') throw error; continue; }
      if (source === 'observed' && edge.provenance !== 'observed') continue;
      addNode(edge.from, declared.has(edge.from.id));
      if (edge.to) addNode(edge.to, declared.has(edge.to.id));
      occurrences.push({ from: edge.from, to: edge.to, externalUrl: edge.externalUrl ?? null, label: edge.label ?? '', trigger: edge.trigger ?? null,
        provenance: edge.provenance, kind: edge.kind ?? null, hint: null });
    }
  }

  const aggregates = new Map<string, Aggregate>();
  const rank = (provenance: ProjectFlowEdgeProvenance) => PROJECT_FLOW_EDGE_PROVENANCE_RANK[provenance];
  for (const occurrence of occurrences) {
    const kind = kindOf(occurrence);
    const id = flowEdgeId(occurrence.from.file, occurrence.to?.id ?? null, occurrence.externalUrl, occurrence.label, kind === 'global');
    const existing = aggregates.get(id);
    if (!existing) {
      if (aggregates.size >= MAX_EDGES) throw new RangeError('Flow navigation count exceeds the limit.');
      aggregates.set(id, { id, occurrence, kind, explicit: occurrence.kind !== null || occurrence.forward === true, count: 1, trigger: occurrence.trigger });
      continue;
    }
    if (occurrence.provenance !== 'manual') existing.count++;
    const stronger = rank(occurrence.provenance) > rank(existing.occurrence.provenance)
      || rank(occurrence.provenance) === rank(existing.occurrence.provenance) && occurrence.from.state === null && existing.occurrence.from.state !== null;
    if (stronger) {
      existing.occurrence = occurrence; existing.kind = occurrence.kind ?? existing.kind; existing.explicit ||= occurrence.kind !== null || occurrence.forward === true;
      existing.trigger = occurrence.trigger ?? existing.trigger;
    } else existing.trigger ??= occurrence.trigger;
  }
  // A page that declares a relation owns that target: links and clicks to the
  // same target from the same page fold into the declared relation.
  const declaredTargets = new Map<string, Aggregate>();
  for (const aggregate of aggregates.values()) {
    if (aggregate.occurrence.provenance === 'declared') declaredTargets.set(JSON.stringify([aggregate.occurrence.from.file, aggregate.occurrence.to?.id ?? aggregate.occurrence.externalUrl]), aggregate);
  }
  for (const aggregate of [...aggregates.values()]) {
    const { provenance } = aggregate.occurrence;
    if (provenance !== 'inferred' && provenance !== 'observed') continue;
    const owner = declaredTargets.get(JSON.stringify([aggregate.occurrence.from.file, aggregate.occurrence.to?.id ?? aggregate.occurrence.externalUrl]));
    if (!owner || aggregate.kind === 'global' && owner.kind !== 'global') continue;
    owner.count += aggregate.count; owner.trigger ??= aggregate.trigger; aggregates.delete(aggregate.id);
  }
  // A page-level script navigation has no trigger to name it; when the page
  // has a named relation to the same target, it is that relation.
  for (const aggregate of [...aggregates.values()]) {
    if (aggregate.occurrence.provenance !== 'inferred' || aggregate.occurrence.label) continue;
    const named = [...aggregates.values()].find(other => other !== aggregate && other.occurrence.label && other.kind === aggregate.kind
      && other.occurrence.from.file === aggregate.occurrence.from.file && (other.occurrence.to?.id ?? other.occurrence.externalUrl) === (aggregate.occurrence.to?.id ?? aggregate.occurrence.externalUrl));
    if (named) { named.count += aggregate.count; aggregates.delete(aggregate.id); }
  }
  // A table of records linking to one detail page is one relation, not a fan.
  const fans = new Map<string, Aggregate[]>();
  for (const aggregate of aggregates.values()) {
    if (aggregate.occurrence.provenance !== 'inferred') continue;
    const key = JSON.stringify([aggregate.occurrence.from.file, aggregate.occurrence.to?.id ?? aggregate.occurrence.externalUrl, aggregate.kind]);
    fans.set(key, [...(fans.get(key) ?? []), aggregate]);
  }
  for (const group of fans.values()) {
    if (group.length <= FAN_FOLD_THRESHOLD) continue;
    const [keep, ...rest] = [...group].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    for (const other of rest) { keep!.count += other.count; aggregates.delete(other.id); }
  }

  const pageFiles = [...defaultRefs.keys()];
  const pageEdges = [...aggregates.values()].filter(a => a.occurrence.to && a.occurrence.to.file !== a.occurrence.from.file && a.kind !== 'global' && a.kind !== 'external'
    && !options.overrides?.[a.id]?.hidden && !options.overrides?.[a.id]?.mergedInto);
  let entry: ProjectFlowEntry | null = null;
  if (options.entry && defaultRefs.has(options.entry)) entry = { file: options.entry, source: 'manual' };
  else {
    const index = pageFiles.filter(file => posix.basename(file).toLowerCase() === 'index.html')
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0];
    if (index) entry = { file: index, source: 'index' };
    else if (pageFiles.length) {
      const incoming = new Map<string, Set<string>>(), outgoing = new Map<string, Set<string>>();
      for (const edge of pageEdges) {
        const from = edge.occurrence.from.file, to = edge.occurrence.to!.file;
        incoming.set(to, (incoming.get(to) ?? new Set()).add(from)); outgoing.set(from, (outgoing.get(from) ?? new Set()).add(to));
      }
      const [file] = [...pageFiles].sort((a, b) => (incoming.get(a)?.size ?? 0) - (incoming.get(b)?.size ?? 0)
        || (outgoing.get(b)?.size ?? 0) - (outgoing.get(a)?.size ?? 0) || a.localeCompare(b));
      entry = { file: file!, source: 'graph' };
    }
  }
  // Depth from the entry over forward relations. A derived relation that
  // returns to a shallower page which links straight back to its source is a
  // "back" relation, whatever its label says.
  if (entry) {
    const forward = new Map<string, Set<string>>();
    for (const edge of pageEdges) if (edge.kind === 'primary') {
      const from = edge.occurrence.from.file;
      forward.set(from, (forward.get(from) ?? new Set()).add(edge.occurrence.to!.file));
    }
    const depth = new Map([[entry.file, 0]]), queue = [entry.file];
    for (let index = 0; index < queue.length; index++) for (const next of forward.get(queue[index]!) ?? []) {
      if (!depth.has(next)) { depth.set(next, depth.get(queue[index]!)! + 1); queue.push(next); }
    }
    for (const edge of pageEdges) {
      if (edge.kind !== 'primary' || edge.explicit) continue;
      const from = edge.occurrence.from.file, to = edge.occurrence.to!.file;
      const fromDepth = depth.get(from), toDepth = depth.get(to);
      if (fromDepth !== undefined && toDepth !== undefined && toDepth < fromDepth && forward.get(to)?.has(from)) edge.kind = 'back';
    }
  }

  // Site chrome and outbound links repeat on every page: one relation per
  // target, drawn from the entry page when it carries the link, counting
  // every page that does.
  const repeated = new Map<string, Aggregate[]>();
  for (const aggregate of aggregates.values()) {
    if (aggregate.occurrence.provenance !== 'inferred' || aggregate.kind !== 'global' && aggregate.kind !== 'external') continue;
    const key = JSON.stringify([aggregate.kind, aggregate.occurrence.to?.id ?? aggregate.occurrence.externalUrl]);
    repeated.set(key, [...(repeated.get(key) ?? []), aggregate]);
  }
  for (const group of repeated.values()) {
    const ordered = [...group].sort((a, b) => Number(b.occurrence.from.file === entry?.file) - Number(a.occurrence.from.file === entry?.file)
      || a.occurrence.from.file.localeCompare(b.occurrence.from.file) || a.id.localeCompare(b.id));
    const keep = ordered[0]!, { occurrence } = keep;
    const id = flowEdgeId(`\u0000site:${keep.kind}`, occurrence.to?.id ?? null, occurrence.externalUrl, '', true);
    for (const item of group) aggregates.delete(item.id);
    aggregates.set(id, { ...keep, id, count: group.reduce((sum, item) => sum + item.count, 0) });
  }
  const edges = new Map<string, ProjectFlowEdge>();
  for (const aggregate of aggregates.values()) {
    const { occurrence } = aggregate, override = options.overrides?.[aggregate.id];
    edges.set(aggregate.id, {
      id: aggregate.id, from: occurrence.from.id, to: occurrence.to?.id ?? null, externalUrl: occurrence.externalUrl, label: occurrence.label,
      provenance: occurrence.provenance, kind: override?.kind ?? aggregate.kind, count: aggregate.count, trigger: aggregate.trigger,
      ...(override?.hidden ? { hidden: true as const } : {}),
    });
  }
  for (const [id, override] of Object.entries(options.overrides ?? {})) {
    const edge = edges.get(id), into = override.mergedInto ? edges.get(override.mergedInto) : undefined;
    if (!edge || !into || into.id === edge.id || options.overrides?.[into.id]?.mergedInto) continue;
    edge.mergedInto = into.id; into.count += edge.count;
  }
  return { nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)), edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)), entry };
}
