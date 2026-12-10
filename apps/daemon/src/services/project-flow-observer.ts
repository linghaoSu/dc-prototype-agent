import {
  normalizePrototypeStateReference,
  type ProjectFlowEdgeKind, type ProjectFlowEdgeRequest, type ProjectFlowObserveRequest, type PrototypeStateReference,
} from '@open-design/contracts';

/** One loaded prototype page in a headless browser. Document navigations the
 * page attempts after it loaded are intercepted and cancelled, so a probe
 * never leaves the page it is observing. */
export interface FlowProbePage {
  /** Evaluate in the page; promises are awaited and the value returned by JSON. */
  evaluate(expression: string): Promise<unknown>;
  /** Absolute URLs of document navigations attempted (and cancelled) since the last call. */
  takeNavigations(): string[];
  /** Load the page again from its URL, discarding whatever a click changed. */
  reload(): Promise<void>;
  close(): Promise<void>;
}
export interface FlowProbeSession {
  open(target: Pick<PrototypeStateReference, 'file' | 'state' | 'viewport'>): Promise<FlowProbePage>;
  /** A URL the page tried to open, as a project page, an external URL, or null when it is neither. */
  locate(url: string): { file: string; state: string | null } | { externalUrl: string } | null;
}
export interface FlowObserveBudget {
  maxElementsPerPage: number;
  timeBudgetMs: number;
  /** Wait after each click before reading what changed. */
  settleMs: number;
}
export const FLOW_OBSERVE_DEFAULTS: FlowObserveBudget = { maxElementsPerPage: 12, timeBudgetMs: 20_000, settleMs: 250 };
const LIMITS = { maxElementsPerPage: 40, timeBudgetMs: 120_000 };
export function clampFlowObserveBudget(input: Pick<ProjectFlowObserveRequest, 'maxElementsPerPage' | 'timeBudgetMs'> = {}): FlowObserveBudget {
  const clamp = (value: number | undefined, fallback: number, min: number, max: number) =>
    value === undefined || !Number.isFinite(value) ? fallback : Math.max(min, Math.min(max, Math.floor(value)));
  return {
    maxElementsPerPage: clamp(input.maxElementsPerPage, FLOW_OBSERVE_DEFAULTS.maxElementsPerPage, 1, LIMITS.maxElementsPerPage),
    timeBudgetMs: clamp(input.timeBudgetMs, FLOW_OBSERVE_DEFAULTS.timeBudgetMs, 1_000, LIMITS.timeBudgetMs),
    settleMs: FLOW_OBSERVE_DEFAULTS.settleMs,
  };
}
export interface FlowPageObservation {
  file: string;
  /** `partial`: the budget ran out; `failed`: the page could not be loaded. */
  status: 'observed' | 'partial' | 'failed' | 'skipped';
  edges: ProjectFlowEdgeRequest[];
  probed: number;
  error?: string;
}

interface ProbeSnapshot { href: string; states: string[]; dialogs: string[]; size: number }
interface ProbeOutcome { before: ProbeSnapshot; after: ProbeSnapshot; navigations: string[] }
interface ProbeCandidate { index: number; label: string; selector: string }
interface ProbeDomLink { url: string; label: string; selector: string; inChrome: boolean }

/** Collects rendered `<a href>` and `[data-od-nav]` links from the live DOM.
 * Prototypes rendered by client-side scripts (e.g. shared `app.js` bundles)
 * have empty static HTML shells, so static discovery finds 0 links while the
 * live DOM contains all actual navigation anchors. */
export const FLOW_DOM_LINKS_SCRIPT = String.raw`(() => {
  const chrome = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
  const text = el => (el.getAttribute('data-od-nav-label') || el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const selector = el => (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + Array.from(el.classList).slice(0, 2).map(name => '.' + name).join('')).slice(0, 160);
  const seen = new Set();
  const out = [];
  for (const el of document.querySelectorAll('a[href], [data-od-nav]')) {
    const raw = (el.getAttribute('data-od-nav') || el.getAttribute('href') || '').trim();
    if (!raw || raw.startsWith('#') || /^(?:javascript|mailto|tel|data):/i.test(raw)) continue;
    let url = '';
    try { url = String(new URL(raw, location.href)); } catch (_) { continue; }
    const label = text(el);
    const key = url + '\u0000' + label;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url, label, selector: selector(el), inChrome: Boolean(el.closest(chrome)) });
    if (out.length >= 120) break;
  }
  return out;
})()`;

/** Installed once per load. It records history and window.open targets,
 * silences blocking dialogs, and lists body controls that have no href:
 * links are already static facts, declared triggers already declared, and
 * controls in site chrome say nothing about the flow. */
export const FLOW_PROBE_SCRIPT = String.raw`(() => {
  if (window.__odFlowProbe) return window.__odFlowProbe.list();
  const navigations = [];
  const record = url => { try { navigations.push(String(new URL(String(url), location.href))); } catch (_) {} };
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name].bind(history);
    history[name] = function (state, title, url) { if (url != null) record(url); return original(state, title, url); };
  }
  window.open = function (url) { if (url != null) record(url); return null; };
  window.alert = function () {}; window.confirm = function () { return true; }; window.prompt = function () { return null; };
  const visible = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const chrome = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
  const root = document.querySelector('main, [role="main"]') || document.body;
  const candidates = root ? Array.from(root.querySelectorAll('button, [role="button"], [onclick]')).filter(el =>
    !el.closest('a[href], [data-od-nav]') && !el.closest(chrome) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && visible(el)
    && !Array.from(el.querySelectorAll('button, [role="button"], [onclick]')).some(inner => inner !== el)) : [];
  const text = el => (el.getAttribute('data-od-nav-label') || el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const selector = el => (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + Array.from(el.classList).slice(0, 2).map(name => '.' + name).join('')).slice(0, 160);
  const snapshot = () => ({
    href: location.href,
    states: Array.from(document.querySelectorAll('[data-od-state]')).filter(visible).map(el => el.getAttribute('data-od-state')).filter(Boolean).sort(),
    dialogs: Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')).filter(visible)
      .map(el => el.getAttribute('data-od-state') || (el.closest('[data-od-state]') && el.closest('[data-od-state]').getAttribute('data-od-state')) || '').sort(),
    size: document.body ? document.body.innerHTML.length : 0,
  });
  window.__odFlowProbe = {
    list: () => candidates.map((el, index) => ({ index, label: text(el), selector: selector(el) })),
    click: async (index, settle) => {
      const el = candidates[index];
      if (!el || !el.isConnected) return null;
      navigations.length = 0;
      const before = snapshot();
      el.click();
      await new Promise(resolve => setTimeout(resolve, settle));
      return { before, after: snapshot(), navigations: navigations.splice(0) };
    },
  };
  return window.__odFlowProbe.list();
})()`;

const BACK_TEXT = /^(?:返回|上一步|上一页|取消|关闭|退出)|^(?:back|go back|cancel|previous|prev|close)(?:\b|$)/iu;
const STATE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

function candidates(value: unknown): ProbeCandidate[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is ProbeCandidate => !!item && typeof item === 'object' && Number.isSafeInteger((item as ProbeCandidate).index)
    && typeof (item as ProbeCandidate).label === 'string' && typeof (item as ProbeCandidate).selector === 'string');
}
function domLinks(value: unknown): ProbeDomLink[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is ProbeDomLink => !!item && typeof item === 'object'
    && typeof (item as ProbeDomLink).url === 'string'
    && typeof (item as ProbeDomLink).label === 'string'
    && typeof (item as ProbeDomLink).selector === 'string'
    && typeof (item as ProbeDomLink).inChrome === 'boolean');
}
function outcome(value: unknown): ProbeOutcome | null {
  const snapshot = (item: unknown): item is ProbeSnapshot => !!item && typeof item === 'object' && typeof (item as ProbeSnapshot).href === 'string'
    && Array.isArray((item as ProbeSnapshot).states) && Array.isArray((item as ProbeSnapshot).dialogs) && typeof (item as ProbeSnapshot).size === 'number';
  if (!value || typeof value !== 'object') return null;
  const result = value as ProbeOutcome;
  return snapshot(result.before) && snapshot(result.after) && Array.isArray(result.navigations) ? result : null;
}

/** Click each body control without an href once, within the budget, and keep
 * the JS-driven page changes and state switches it caused. A page that fails
 * to load is reported and skipped; a control that throws is skipped. */
export async function observeProjectFlow(session: FlowProbeSession, pages: readonly PrototypeStateReference[], budget: FlowObserveBudget = FLOW_OBSERVE_DEFAULTS,
  clock: () => number = Date.now): Promise<FlowPageObservation[]> {
  const deadline = clock() + budget.timeBudgetMs, results: FlowPageObservation[] = [];
  for (const node of pages) {
    const page = normalizePrototypeStateReference(node);
    if (clock() >= deadline) { results.push({ file: page.file, status: 'skipped', edges: [], probed: 0, error: 'The observation time budget ran out.' }); continue; }
    let probe: FlowProbePage | null = null;
    const edges = new Map<string, ProjectFlowEdgeRequest>();
    let probed = 0, status: FlowPageObservation['status'] = 'observed';
    try {
      probe = await session.open(page);
      const list = candidates(await probe.evaluate(FLOW_PROBE_SCRIPT)).slice(0, budget.maxElementsPerPage);
      probe.takeNavigations();
      // Harvest JS-rendered `<a href>` and `[data-od-nav]` links immediately (zero clicking needed).
      const renderedLinks = domLinks(await probe.evaluate(FLOW_DOM_LINKS_SCRIPT).catch(() => []));
      for (const link of renderedLinks) {
        const target = session.locate(link.url);
        if (!target || 'externalUrl' in target) continue;
        let to: PrototypeStateReference;
        try { to = normalizePrototypeStateReference({ file: target.file, state: target.state, viewport: page.viewport }); } catch { continue; }
        if (to.id === page.id) continue;
        const kind: ProjectFlowEdgeKind = to.file === page.file
          ? 'state'
          : BACK_TEXT.test(link.label)
            ? 'back'
            : link.inChrome
              ? 'global'
              : 'primary';
        const edge: ProjectFlowEdgeRequest = {
          from: page, to, externalUrl: null, label: link.label, provenance: 'observed', kind, trigger: link.selector,
        };
        edges.set(JSON.stringify([to.id, null, link.label]), edge);
      }
      for (const candidate of list) {
        if (clock() >= deadline) { status = 'partial'; break; }
        let result: ProbeOutcome | null;
        try { result = outcome(await probe.evaluate(`window.__odFlowProbe && window.__odFlowProbe.click(${candidate.index}, ${budget.settleMs})`)); }
        catch { result = null; }
        probed++;
        const attempted = [...(result?.navigations ?? []), ...probe.takeNavigations()];
        const add = (to: PrototypeStateReference | null, externalUrl: string | null, kind: ProjectFlowEdgeKind) => {
          const edge: ProjectFlowEdgeRequest = { from: page, to, externalUrl, label: candidate.label, provenance: 'observed', kind, trigger: candidate.selector };
          edges.set(JSON.stringify([to?.id ?? null, externalUrl, candidate.label]), edge);
        };
        for (const url of attempted) {
          const target = session.locate(url);
          if (!target) continue;
          if ('externalUrl' in target) { add(null, target.externalUrl, 'external'); continue; }
          let to: PrototypeStateReference;
          try { to = normalizePrototypeStateReference({ file: target.file, state: target.state, viewport: page.viewport }); } catch { continue; }
          if (to.id === page.id) continue;
          add(to, null, to.file === page.file ? 'state' : BACK_TEXT.test(candidate.label) ? 'back' : 'primary');
        }
        if (result) {
          const appeared = [...result.after.states, ...result.after.dialogs].filter(state => state && STATE.test(state)
            && !result!.before.states.includes(state) && !result!.before.dialogs.includes(state));
          for (const state of new Set(appeared)) add(normalizePrototypeStateReference({ file: page.file, state, viewport: page.viewport }), null, 'state');
        }
        const changed = !result || attempted.length > 0 || result.after.href !== result.before.href || result.after.size !== result.before.size
          || result.after.states.join('\n') !== result.before.states.join('\n') || result.after.dialogs.join('\n') !== result.before.dialogs.join('\n');
        if (changed) {
          // Restore the page before the next control: a click may have opened
          // a dialog, switched a state or rewritten the DOM it lists from.
          await probe.reload();
          await probe.evaluate(FLOW_PROBE_SCRIPT);
          probe.takeNavigations();
        }
      }
    } catch (error) {
      if (!probed) { results.push({ file: page.file, status: 'failed', edges: [], probed, error: error instanceof Error ? error.message.slice(0, 200) : 'The page could not be observed.' }); continue; }
      status = 'partial';
    } finally { await probe?.close().catch(() => undefined); }
    results.push({ file: page.file, status, edges: [...edges.values()], probed });
  }
  return results;
}
