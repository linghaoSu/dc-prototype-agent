import { normalizePrototypeStateReference, type PrototypeStateReference } from '../api/project-flow.js';
/**
 * Spec-document snapshots: a requirements document (the "document-style
 * prototype") never embeds a screenshot as a static file it owns. Every
 * picture of the prototype is a *reference*:
 *
 *   <figure data-od-snapshot="approve-drawer"
 *           data-src="pages/order-list.html"
 *           data-state="drawer-open"
 *           data-selector="#detail-drawer"
 *           data-viewport="1440x900">
 *     <img src="od-snapshots/<doc>/approve-drawer.png" alt="">
 *     <figcaption>…</figcaption>
 *   </figure>
 *
 * Two render modes read that one reference:
 *
 *   - Live: the preview bridge (`buildSpecSnapshotLiveBridge`) replaces the
 *     figure's image with a scaled iframe of `data-src?od-state=<state>`, so
 *     the document follows the prototype as it changes.
 *   - Frozen: the daemon renders each reference to a PNG under
 *     `od-snapshots/<doc>/` and records the prototype's content hash in the
 *     document's lock file. A reference whose prototype hash moved is
 *     reported stale; only the rows the user picks are re-rendered.
 *
 * State addressing is the prototype's own contract: a page that has named
 * states reads `?od-state=<name>` on load and renders that state. The
 * reference never carries click scripts.
 *
 * Keep this module pure: string in, data out. Both the daemon (sync) and the
 * web (live bridge, stale badges) consume it.
 */

export const SPEC_SNAPSHOT_ATTR = 'data-od-snapshot';
/** Space-separated `data-od-id`s the capture measures (H4 offline pins). */
export const SPEC_SNAPSHOT_ANCHORS_ATTR = 'data-od-anchors';
export const SPEC_SNAPSHOT_STATE_PARAM = 'od-state';
/** Project-relative directory holding frozen snapshot PNGs, one folder per doc.
 * Deliberately not a dot-directory: imported-folder projects refuse hidden
 * segments on every read, so a hidden folder would never render there. */
export const SPEC_SNAPSHOT_DIR = 'od-snapshots';
export const SPEC_SNAPSHOT_DEFAULT_VIEWPORT = { width: 1440, height: 900 } as const;
export const SPEC_SNAPSHOT_MAX_REFS = 80;
export const SPEC_SNAPSHOT_LOCK_VERSION = 1;

export interface SpecSnapshotViewport {
  width: number;
  height: number;
}

export interface SpecSnapshotRef {
  /** Stable id, unique within the document. */
  id: string;
  /** Prototype page, project-relative (already resolved against the doc's dir). */
  src: string;
  /** Named prototype state, sent as `?od-state=`; null = the page's default. */
  state: string | null;
  /** Element to crop to; null = the viewport. */
  selector: string | null;
  viewport: SpecSnapshotViewport;
  /** `data-od-id`s whose position the capture records, so the document can pin them offline. */
  anchorIds?: string[];
}

/** Element box as fractions (0–1) of the captured picture's width and height. */
export interface SpecSnapshotAnchor {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SpecSnapshotLockEntry {
  id: string;
  src: string;
  state: string | null;
  selector: string | null;
  viewport: SpecSnapshotViewport;
  /** Project-relative PNG path. */
  image: string;
  /** Display width in CSS px (the PNG is captured at 2x). Absent in older locks. */
  width?: number;
  /** sha256 of the page's local HTML/CSS/JS/image dependency fingerprint.
   * Legacy HTML-only locks safely become stale on their next status read. */
  sourceHash: string;
  /** Opaque project/actor/workspace binding; never a credential or preview token. */
  actorHash?: string;
  capturedAt: number;
  /** H4: measured in the same page load as the picture. `null` = asked for but not visible in the frame. */
  anchors?: Record<string, SpecSnapshotAnchor | null>;
}

export interface SpecSnapshotLock {
  version: typeof SPEC_SNAPSHOT_LOCK_VERSION;
  doc: string;
  entries: SpecSnapshotLockEntry[];
}

export type SpecSnapshotStatus =
  /** Image exists and was rendered from the page's current bytes. */
  | 'fresh'
  /** The prototype page changed since the image was rendered. */
  | 'stale'
  /** The reference changed (state / selector / viewport / src) or has no image yet. */
  | 'missing'
  /** The referenced prototype page does not exist. */
  | 'broken';

export interface SpecSnapshotStatusRow {
  ref: SpecSnapshotRef;
  status: SpecSnapshotStatus;
  image: string | null;
  capturedAt: number | null;
}

/** GET /api/projects/:id/spec-snapshots?doc=<path> */
export interface SpecSnapshotStatusResponse {
  doc: string;
  rows: SpecSnapshotStatusRow[];
  /** False when the daemon has no system browser to freeze snapshots with. */
  captureAvailable: boolean;
}

/** POST /api/projects/:id/spec-snapshots/sync */
export interface SpecSnapshotSyncRequest {
  doc: string;
  /** Ref ids to render. Omit for every non-fresh row. */
  ids?: string[];
  /** Re-render even rows that are already fresh. */
  force?: boolean;
}

export interface SpecSnapshotSyncFailure {
  id: string;
  message: string;
}

export interface SpecSnapshotSyncResponse extends SpecSnapshotStatusResponse {
  captured: string[];
  failed: SpecSnapshotSyncFailure[];
  /** True when the document's <img> sources were rewritten on disk. */
  docUpdated: boolean;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STATE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function readAttrs(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([^\s=<>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip the tag name.
  const body = tag.replace(/^<\s*[A-Za-z][\w-]*/, '').replace(/\/?>$/, '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const name = m[1]!.toLowerCase();
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    if (!attrs.has(name)) attrs.set(name, decodeAttr(value));
  }
  return attrs;
}

/** Resolve `rel` against the directory of `docPath`; null when it escapes the project. */
export function resolveSpecSnapshotSrc(docPath: string, rel: string): string | null {
  const raw = rel.trim().replace(/\\/g, '/').split(/[?#]/)[0] ?? '';
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null;
  const baseParts = raw.startsWith('/')
    ? []
    : docPath.replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1);
  const out = [...baseParts];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  if (out.length === 0) return null;
  if (out.some((p) => p.startsWith('.'))) return null;
  return out.join('/');
}

export function parseSpecSnapshotViewport(value: string | undefined | null): SpecSnapshotViewport {
  const m = /^\s*(\d{2,4})\s*[x×]\s*(\d{2,4})\s*$/i.exec(value ?? '');
  if (!m) return { ...SPEC_SNAPSHOT_DEFAULT_VIEWPORT };
  const clamp = (n: number) => Math.min(3840, Math.max(240, n));
  return { width: clamp(Number(m[1])), height: clamp(Number(m[2])) };
}

/**
 * Every well-formed snapshot reference in document order. Malformed ones
 * (bad id, missing / escaping src, duplicate id) are skipped: a reference
 * that cannot be rendered deterministically must not be rendered at all.
 */
export function parseSpecSnapshotRefs(html: string, docPath: string): SpecSnapshotRef[] {
  const refs: SpecSnapshotRef[] = [];
  const seen = new Set<string>();
  const tagRe = /<[A-Za-z][\w-]*\b[^>]*\bdata-od-snapshot\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) && refs.length < SPEC_SNAPSHOT_MAX_REFS) {
    const attrs = readAttrs(m[0]);
    const id = (attrs.get(SPEC_SNAPSHOT_ATTR) ?? '').trim();
    if (!ID_RE.test(id) || seen.has(id)) continue;
    const src = resolveSpecSnapshotSrc(docPath, attrs.get('data-src') ?? '');
    if (!src || !/\.html?$/i.test(src)) continue;
    const stateRaw = (attrs.get('data-state') ?? '').trim();
    const state = stateRaw && STATE_RE.test(stateRaw) ? stateRaw : null;
    const selectorRaw = (attrs.get('data-selector') ?? '').trim();
    const selector = selectorRaw && selectorRaw.length <= 200 ? selectorRaw : null;
    seen.add(id);
    const anchors = parseSpecSnapshotAnchorIds(attrs.get(SPEC_SNAPSHOT_ANCHORS_ATTR));
    refs.push({ id, src, state, selector, viewport: parseSpecSnapshotViewport(attrs.get('data-viewport')), ...(anchors.length > 0 ? { anchorIds: anchors } : {}) });
  }
  return refs;
}

const ANCHOR_ID_RE = /^[^\s"'<>&]{1,128}$/;
export function parseSpecSnapshotAnchorIds(value: string | undefined | null): string[] {
  const out: string[] = [];
  for (const id of (value ?? '').split(/\s+/)) {
    if (ANCHOR_ID_RE.test(id) && !out.includes(id)) out.push(id);
    if (out.length >= 200) break;
  }
  return out;
}

/** Every anchor the reference asks for has been measured (present or confirmed invisible). */
export function specSnapshotAnchorsSatisfied(ref: Pick<SpecSnapshotRef, 'anchorIds'>, entry: Pick<SpecSnapshotLockEntry, 'anchors'>): boolean {
  const wanted = ref.anchorIds ?? [];
  if (wanted.length === 0) return true;
  const have = entry.anchors ?? {};
  return wanted.every((id) => Object.prototype.hasOwnProperty.call(have, id));
}

/**
 * The expression the capturer evaluates in the page right after the picture:
 * each `data-od-id` in `ids`, as a box relative to `frame` (the crop rectangle
 * in document coordinates, or the viewport when there is no crop). Elements
 * that are not rendered or lie entirely outside the frame map to `null`.
 * Pure string so a test can run the very same code under a DOM shim.
 */
export function specSnapshotAnchorScript(ids: readonly string[], frame: { x: number; y: number; width: number; height: number } | null): string {
  const list = JSON.stringify(ids);
  const frameJson = frame ? JSON.stringify(frame) : 'null';
  return `(() => {
    const ids = ${list};
    const frame = ${frameJson} || { x: window.scrollX || 0, y: window.scrollY || 0, width: window.innerWidth, height: window.innerHeight };
    const out = {};
    const round = (v) => Math.round(v * 10000) / 10000;
    for (const id of ids) {
      let el = null;
      const all = document.querySelectorAll('[data-od-id]');
      for (let i = 0; i < all.length; i++) { if (all[i].getAttribute('data-od-id') === id) { el = all[i]; break; } }
      if (!el) { out[id] = null; continue; }
      const r = el.getBoundingClientRect();
      if (!(r.width > 0) || !(r.height > 0)) { out[id] = null; continue; }
      const left = r.left + (window.scrollX || 0) - frame.x, top = r.top + (window.scrollY || 0) - frame.y;
      const right = left + r.width, bottom = top + r.height;
      if (right <= 0 || bottom <= 0 || left >= frame.width || top >= frame.height) { out[id] = null; continue; }
      const cl = Math.max(0, left), ct = Math.max(0, top), cr = Math.min(frame.width, right), cb = Math.min(frame.height, bottom);
      out[id] = { x: round(cl / frame.width), y: round(ct / frame.height), w: round((cr - cl) / frame.width), h: round((cb - ct) / frame.height) };
    }
    return out;
  })()`;
}

/** Resolve a navigation gesture from the host's current document, not a URL
 * or tuple supplied by the sandbox. Invalid explicit attributes never select
 * another state or viewport; the legacy snapshot parser remains unchanged. */
export function resolveSpecSnapshotNavigation(html: string, doc: string, id: string): PrototypeStateReference | null {
  if (!ID_RE.test(id)) return null;
  const tags = /<[A-Za-z][\w-]*\b[^>]*\bdata-od-snapshot\s*=[^>]*>/g;
  let match: RegExpExecArray | null = null, attrs: Map<string, string> | null = null, matches = 0, count = 0;
  while ((match = tags.exec(html)) && count++ < SPEC_SNAPSHOT_MAX_REFS) {
    const current = readAttrs(match[0]);
    if (current.get(SPEC_SNAPSHOT_ATTR)?.trim() === id) { attrs = current; matches++; }
  }
  if (match || matches !== 1 || !attrs) return null;
  if (['data-state', 'data-viewport'].some(key => attrs!.has(key) && !attrs!.get(key)?.trim())) return null;
  const raw = attrs.get('data-src')?.trim() ?? '';
  if (/[\\%?#\x00-\x1f]/.test(raw)) return null;
  const file = resolveSpecSnapshotSrc(doc, raw), state = attrs.get('data-state')?.trim() || null;
  if (!file || state !== null && !STATE_RE.test(state)) return null;
  const rawViewport = attrs.get('data-viewport')?.trim();
  if (rawViewport && !/^\d{2,4}\s*[x×]\s*\d{2,4}$/i.test(rawViewport)) return null;
  const dimensions = rawViewport?.split(/\s*[x×]\s*/i).map(Number);
  if (dimensions?.some(n => n < 240 || n > 3840)) return null;
  const viewport = parseSpecSnapshotViewport(rawViewport);
  try { return normalizePrototypeStateReference({ file, state, viewport }); } catch { return null; }
}

export interface SpecSnapshotNavigationBridge {
  /** Correlates one author srcDoc transport; never grants project permission. */
  nonce: string;
  parentOrigin: string;
  label: string;
}

export function hasSpecSnapshotRefs(html: string | null | undefined): boolean {
  return !!html && /\bdata-od-snapshot\s*=/.test(html);
}

/** `pages/a.spec.html` → `od-snapshots/pages__a.spec` */
export function specSnapshotDocDir(docPath: string): string {
  const slug = docPath
    .replace(/\\/g, '/')
    .replace(/\.html?$/i, '')
    .split('/')
    .filter(Boolean)
    .join('__')
    .replace(/[^\p{L}\p{N}._-]/gu, '_');
  return `${SPEC_SNAPSHOT_DIR}/${slug || 'doc'}`;
}

export function specSnapshotLockPath(docPath: string): string {
  return `${specSnapshotDocDir(docPath)}/snapshots.lock.json`;
}

export function specSnapshotImagePath(docPath: string, id: string): string {
  return `${specSnapshotDocDir(docPath)}/${id}.png`;
}

/** Path of `target` relative to the directory of `fromDoc` (both project-relative). */
export function relativeProjectPath(fromDoc: string, target: string): string {
  const from = fromDoc.split('/').filter(Boolean).slice(0, -1);
  const to = target.split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i += 1;
  return [...from.slice(i).map(() => '..'), ...to.slice(i)].join('/');
}

function refKey(ref: Pick<SpecSnapshotRef, 'src' | 'state' | 'selector' | 'viewport'>): string {
  return [ref.src, ref.state ?? '', ref.selector ?? '', `${ref.viewport.width}x${ref.viewport.height}`].join('\u0000');
}

/**
 * Classify each reference against the lock and the current page hashes.
 * `pageHashes` maps project-relative page path → sha256; a missing key means
 * the page does not exist.
 */
export function classifySpecSnapshots(
  refs: readonly SpecSnapshotRef[],
  lock: SpecSnapshotLock | null,
  pageHashes: ReadonlyMap<string, string>,
  imageExists: (image: string) => boolean,
): SpecSnapshotStatusRow[] {
  const byId = new Map((lock?.entries ?? []).map((e) => [e.id, e]));
  return refs.map((ref) => {
    const entry = byId.get(ref.id) ?? null;
    const hash = pageHashes.get(ref.src);
    const base = { ref, image: entry?.image ?? null, capturedAt: entry?.capturedAt ?? null };
    if (hash === undefined) return { ...base, status: 'broken' };
    if (!entry || refKey(entry) !== refKey(ref) || !imageExists(entry.image)) {
      return { ...base, status: 'missing' };
    }
    // A selector crop frozen before crops were padded to a readable size has
    // no recorded width; it is a few pixels that the document blows up into a
    // blur, so it is stale until re-rendered.
    const legacyCrop = ref.selector !== null && !entry.width;
    // A document that started pinning elements after the picture was taken
    // needs the picture again: the anchors are measured in the same load.
    const unmeasured = !specSnapshotAnchorsSatisfied(ref, entry);
    return { ...base, status: entry.sourceHash === hash && !legacyCrop && !unmeasured ? 'fresh' : 'stale' };
  });
}

function sanitizeAnchors(value: unknown): Record<string, SpecSnapshotAnchor | null> {
  const out: Record<string, SpecSnapshotAnchor | null> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, box] of Object.entries(value as Record<string, unknown>)) {
    if (!ANCHOR_ID_RE.test(id)) continue;
    if (box === null) { out[id] = null; continue; }
    if (!box || typeof box !== 'object') continue;
    const b = box as Record<string, unknown>;
    const nums = [b.x, b.y, b.w, b.h];
    if (nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) {
      out[id] = { x: b.x as number, y: b.y as number, w: b.w as number, h: b.h as number };
    }
  }
  return out;
}

export function parseSpecSnapshotLock(raw: string | null | undefined, doc: string): SpecSnapshotLock | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<SpecSnapshotLock>;
    if (value?.version !== SPEC_SNAPSHOT_LOCK_VERSION || !Array.isArray(value.entries)) return null;
    const entries = value.entries.filter((e): e is SpecSnapshotLockEntry =>
      !!e && typeof e.id === 'string' && typeof e.src === 'string'
      && typeof e.image === 'string' && typeof e.sourceHash === 'string'
      && typeof e.capturedAt === 'number' && !!e.viewport
      && typeof e.viewport.width === 'number' && typeof e.viewport.height === 'number')
      .map((e) => (e.anchors === undefined ? e : { ...e, anchors: sanitizeAnchors(e.anchors) }));
    return { version: SPEC_SNAPSHOT_LOCK_VERSION, doc, entries };
  } catch {
    return null;
  }
}

/**
 * Point each reference's first `<img>` at its frozen PNG. Only the `src` of
 * an `<img data-od-snapshot-img>` inside the figure is touched (inserted when
 * the figure has none), so the author's captions and layout are untouched.
 */
export function applySpecSnapshotImages(
  html: string,
  docPath: string,
  images: ReadonlyMap<string, string | { image: string; width?: number }>,
): string {
  const figureRe = /(<([A-Za-z][\w-]*)\b[^>]*\bdata-od-snapshot\s*=\s*["']?([A-Za-z0-9._-]+)["']?[^>]*>)([\s\S]*?)(<\/\2\s*>)/g;
  return html.replace(figureRe, (whole, open: string, _tag: string, id: string, inner: string, close: string) => {
    const entry = images.get(id);
    if (!entry) return whole;
    const { image, width } = typeof entry === 'string' ? { image: entry, width: undefined } : entry;
    const rel = relativeProjectPath(docPath, image);
    const imgRe = /<img\b[^>]*\bdata-od-snapshot-img\b[^>]*>/i;
    // Shown at its captured CSS size and never upscaled: a narrow crop must
    // not be stretched to the column width (the PNG is captured at 2x).
    // The width goes in the inline style too: a document stylesheet such as
    // `figure img { width: 100% }` outranks the attribute, not the style.
    const px = width && width > 0 ? Math.round(width) : 0;
    const size = px ? ` width="${px}"` : '';
    const style = px ? `width:${px}px;max-width:100%;height:auto` : 'max-width:100%;height:auto';
    const nextImg = `<img data-od-snapshot-img src="${rel}"${size} alt="" loading="lazy" style="${style}">`;
    const nextInner = imgRe.test(inner) ? inner.replace(imgRe, nextImg) : `${nextImg}${inner}`;
    return `${open}${nextInner}${close}`;
  });
}

/**
 * The live preview bridge, injected into srcDoc previews of a spec document.
 * It swaps each reference's frozen image for a scaled live iframe of the
 * prototype. The host must post `{ type: 'od:spec-snapshot-mode', mode,
 * root, doc }` where `root` is an absolute scoped preview root ending in `/`
 * and `doc` the document's project path — in answer to the bridge's
 * `od:spec-snapshot-ready` ping and on every mode change. Until then the
 * frozen images show.
 */
export function buildSpecSnapshotLiveBridge(navigation?: SpecSnapshotNavigationBridge): string {
  const config = navigation && /^[a-f0-9-]{32,64}$/.test(navigation.nonce)
    && /^https?:\/\/[^/]+$/.test(navigation.parentOrigin) ? navigation : null;
  const serialized = JSON.stringify(config).replace(/</g, '\\u003c');
  return `<script data-od-spec-snapshot-bridge>(function(){
  if (window.__odSpecSnapshotBridge) return;
  window.__odSpecSnapshotBridge = true;
  var mode = 'live', navigation = ${serialized}, navigationEnabled = false;
  // The host posts a scoped preview root (…/preview/<scope>/). Sandboxed
  // iframes carry no session, so the document's own base (the raw route)
  // would be refused; nothing mounts until the root arrives.
  var root = null;
  function viewport(v){
    var m = /^(\\d{2,4})\\s*[x\\u00d7]\\s*(\\d{2,4})$/i.exec((v || '').trim());
    return m ? { w: +m[1], h: +m[2] } : { w: 1440, h: 900 };
  }
  function mount(fig){
    if (fig.__odLive) return;
    var src = fig.getAttribute('data-src');
    if (!src || !root) return;
    var docDir = (window.__odSpecDocPath || '').split('/').slice(0, -1);
    var parts = src.charAt(0) === '/' ? [] : docDir.slice();
    src.split(/[?#]/)[0].split('/').forEach(function(p){
      if (!p || p === '.') return;
      if (p === '..') parts.pop(); else parts.push(encodeURIComponent(decodeURIComponent(p)));
    });
    src = root + parts.join('/');
    var vp = viewport(fig.getAttribute('data-viewport'));
    var state = fig.getAttribute('data-state');
    var url = src + (state ? (src.indexOf('?') >= 0 ? '&' : '?') + '${SPEC_SNAPSHOT_STATE_PARAM}=' + encodeURIComponent(state) : '');
    var box = document.createElement('div');
    box.setAttribute('data-od-snapshot-live', '');
    box.style.cssText = 'position:relative;width:100%;overflow:hidden;border-radius:6px;background:#fff;';
    var frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('loading', 'lazy');
    frame.setAttribute('tabindex', '-1');
    frame.src = url;
    frame.style.cssText = 'position:absolute;left:0;top:0;border:0;pointer-events:none;transform-origin:0 0;width:' + vp.w + 'px;height:' + vp.h + 'px;';
    box.appendChild(frame);
    function fit(){
      var s = box.clientWidth / vp.w || 1;
      frame.style.transform = 'scale(' + s + ')';
      box.style.height = Math.round(vp.h * s) + 'px';
    }
    var img = fig.querySelector('img[data-od-snapshot-img]');
    if (img) { img.style.display = 'none'; img.parentNode.insertBefore(box, img); }
    else fig.insertBefore(box, fig.firstChild);
    fig.__odLive = { box: box, img: img };
    fit();
    if (window.ResizeObserver) new ResizeObserver(fit).observe(box);
  }
  function unmount(fig){
    var live = fig.__odLive;
    if (!live) return;
    live.box.remove();
    if (live.img) live.img.style.display = '';
    fig.__odLive = null;
  }
  function apply(){
    var figs = document.querySelectorAll('[${SPEC_SNAPSHOT_ATTR}]');
    for (var i = 0; i < figs.length; i++) mode === 'live' ? mount(figs[i]) : unmount(figs[i]);
  }
  window.addEventListener('message', function(ev){
    if (ev.source !== window.parent || navigation && ev.origin !== navigation.parentOrigin) return;
    var d = ev.data;
    if (!d || d.type !== 'od:spec-snapshot-mode') return;
    navigationEnabled = !!navigation;
    mode = d.mode === 'frozen' ? 'frozen' : 'live';
    if (typeof d.root === 'string' && d.root !== root) {
      var figs = document.querySelectorAll('[${SPEC_SNAPSHOT_ATTR}]');
      for (var i = 0; i < figs.length; i++) unmount(figs[i]);
      root = d.root;
      window.__odSpecDocPath = typeof d.doc === 'string' ? d.doc : '';
    }
    apply();
  });
  function openFigure(fig){
    if (!navigationEnabled || !fig) return;
    var id = fig.getAttribute('${SPEC_SNAPSHOT_ATTR}');
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return;
    window.parent.postMessage({type:'od:spec-snapshot-open',id:id,nonce:navigation.nonce}, navigation.parentOrigin);
  }
  document.addEventListener('click', function(ev){
    var target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    var fig = target.closest('[${SPEC_SNAPSHOT_ATTR}]');
    if (!fig) return;
    var interactive = target.closest('a,button,input,select,textarea');
    if (interactive && !interactive.hasAttribute('data-od-spec-open')) return;
    openFigure(fig);
  });
  function addNavigation(){
    if (!navigation) return;
    var figs = document.querySelectorAll('[${SPEC_SNAPSHOT_ATTR}]');
    for (var i=0;i<figs.length;i++) {
      if (figs[i].querySelector('[data-od-spec-open]')) continue;
      var button = document.createElement('button');
      button.type='button'; button.setAttribute('data-od-spec-open',''); button.textContent=navigation.label;
      button.style.cssText='margin-top:8px;cursor:pointer;font:inherit;';
      figs[i].appendChild(button);
    }
  }
  function ready(){
    addNavigation();
    try { window.parent.postMessage({ type: 'od:spec-snapshot-ready' }, '*'); } catch (_) {}
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
})();</script>`;
}

/** Skill that writes spec documents; web and CLI both start runs with it. */
export const SPEC_DOC_SKILL_ID = 'prototype-spec-doc';

/** Where a spec document for `pages` lands by default: `docs/<first-page>.spec.html`. */
export function defaultSpecDocPath(pages: readonly string[]): string {
  const first = pages[0]?.split('/').pop()?.replace(/\.html?$/i, '') || 'prototype';
  return `docs/${first}.spec.html`;
}

/**
 * The one user message both surfaces send to generate (or regenerate) a
 * spec document. The skill carries the format; this names the inputs.
 */
export function buildSpecDocGenerationPrompt(input: {
  /** Prototype pages to document. Empty = refresh: re-read the pages the document already references. */
  pages: readonly string[];
  doc: string;
  notes?: string | null;
}): string {
  const lines = input.pages.length > 0
    ? [
        `Write the document-style prototype for these pages with the ${SPEC_DOC_SKILL_ID} skill:`,
        ...input.pages.map((p) => `- ${p}`),
      ]
    : [
        `Refresh the document-style prototype \`${input.doc}\` with the ${SPEC_DOC_SKILL_ID} skill.`,
        'Re-read every prototype page its snapshot references point at and bring the flow, states and notes up to date with them.',
      ];
  lines.push(
    '',
    `Save it as \`${input.doc}\`. If that file exists, update it in place and keep every snapshot id that still applies.`,
    `Every picture must be a \`data-od-snapshot\` reference to a real page, state and selector — never a pasted or generated image.`,
    `Where a screen needs a state the page cannot yet show, add that state to the page behind \`?${SPEC_SNAPSHOT_STATE_PARAM}=<name>\` first.`,
    `When you are done, run \`od doc snapshots sync --doc ${input.doc}\` so the frozen pictures match the prototype.`,
  );
  const notes = input.notes?.trim();
  if (notes) lines.push('', 'Extra notes from the user:', notes);
  return lines.join('\n');
}
