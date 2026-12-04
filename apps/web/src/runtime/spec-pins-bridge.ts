/**
 * Requirement-spec pin bridge (H4 slice C), injected into every HTML preview
 * srcDoc next to the H2 component-marks bridge and dormant until the host
 * speaks to it.
 *
 * Three host messages:
 *
 * - `od:spec-pins { items: [{ n, elementId, label? }] }` — paint numbered pins
 *   (the document's ①② style) at the `[data-od-id]` elements of a screen's
 *   annotations on the live page. An empty list clears them. A pin click is
 *   reported as `od:spec-pin-click { n, elementId }`.
 * - `od:element-highlight { odId }` — flash one element and scroll it into
 *   view (the sidebar's "where is this on the page"); `odId: null` clears.
 *   The bridge answers `od:element-highlight-result { odId, found, rect }` so
 *   the host can say "no longer on the page" when it is not.
 * - `od:spec-locate { sectionId? | screenId? }` — inside the rendered document
 *   itself: scroll to `[data-od-spec-section=…]` / `[data-od-spec-screen=…]`
 *   and flash it; answers `od:spec-locate-result { found }`.
 *
 * The pins live in ONE host-marked container (`[data-od-spec-pins]`), the same
 * arrangement as the component badges, so the edit bridge's DOM-path ids skip
 * them and Edit mode hides them. In the document's live mode the style block
 * also lets the offline pins sit on the live frame instead of the hidden
 * picture (the picture's `.snap-frame` becomes a block the size of the frame).
 */

import { MANUAL_EDIT_HOST_NODE_SELECTOR } from '@open-design/contracts/runtime/preview-edit';

export const SPEC_PINS_MESSAGE = 'od:spec-pins' as const;
export const SPEC_PIN_CLICK_MESSAGE = 'od:spec-pin-click' as const;
export const ELEMENT_HIGHLIGHT_MESSAGE = 'od:element-highlight' as const;
export const ELEMENT_HIGHLIGHT_RESULT_MESSAGE = 'od:element-highlight-result' as const;
export const SPEC_LOCATE_MESSAGE = 'od:spec-locate' as const;
export const SPEC_LOCATE_RESULT_MESSAGE = 'od:spec-locate-result' as const;

export const SPEC_PINS_STYLE_ATTR = 'data-od-spec-pins-style';
export const SPEC_PINS_SCRIPT_ATTR = 'data-od-spec-pins-bridge';
export const SPEC_PINS_CONTAINER_ATTR = 'data-od-spec-pins';
export const ELEMENT_HIGHLIGHT_ATTR = 'data-od-element-highlight';
export const SPEC_LOCATED_ATTR = 'data-od-spec-located';

export interface SpecPinsMessage {
  type: typeof SPEC_PINS_MESSAGE;
  items: Array<{ n: number; elementId: string; label?: string }>;
}
export interface ElementHighlightMessage { type: typeof ELEMENT_HIGHLIGHT_MESSAGE; odId: string | null }
export interface ElementHighlightResultMessage {
  type: typeof ELEMENT_HIGHLIGHT_RESULT_MESSAGE;
  odId: string;
  found: boolean;
  rect?: { x: number; y: number; width: number; height: number };
}
export interface SpecLocateMessage { type: typeof SPEC_LOCATE_MESSAGE; sectionId?: string; screenId?: string }
export interface SpecPinClickMessage { type: typeof SPEC_PIN_CLICK_MESSAGE; n: number; elementId: string }

export function buildSpecPinsBridgeStyle(): string {
  return `<style ${SPEC_PINS_STYLE_ATTR}>
[${SPEC_PINS_CONTAINER_ATTR}] {
  position: absolute;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  overflow: visible;
  z-index: 2147482999;
  pointer-events: none;
}
html[data-od-edit-mode] [${SPEC_PINS_CONTAINER_ATTR}],
html[data-od-comment-mode] [${SPEC_PINS_CONTAINER_ATTR}],
html[data-od-inspect-mode] [${SPEC_PINS_CONTAINER_ATTR}] { display: none; }
[${SPEC_PINS_CONTAINER_ATTR}] button {
  position: absolute;
  pointer-events: auto;
  box-sizing: border-box;
  width: 22px;
  height: 22px;
  margin: 0;
  padding: 0;
  border: 2px solid #fff;
  border-radius: 50%;
  background: #d9480f;
  color: #fff;
  font: 700 12px/18px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif;
  text-align: center;
  cursor: pointer;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  transform: translate(-50%, -50%);
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}
[${SPEC_PINS_CONTAINER_ATTR}] button:hover,
[${SPEC_PINS_CONTAINER_ATTR}] button[data-active] {
  transform: translate(-50%, -50%) scale(1.15);
}
[${ELEMENT_HIGHLIGHT_ATTR}] {
  outline: 2px solid #d9480f !important;
  outline-offset: 2px !important;
  box-shadow: 0 0 0 6px rgba(217, 72, 15, 0.18) !important;
  animation: od-spec-element-flash 1.2s cubic-bezier(0.23, 1, 0.32, 1) 2;
}
@keyframes od-spec-element-flash {
  0%, 100% { box-shadow: 0 0 0 6px rgba(217, 72, 15, 0.18); }
  50% { box-shadow: 0 0 0 12px rgba(217, 72, 15, 0.05); }
}
[${SPEC_LOCATED_ATTR}] {
  outline: 2px solid #226bdb !important;
  outline-offset: 6px !important;
  border-radius: 6px;
  transition: outline-color 600ms cubic-bezier(0.23, 1, 0.32, 1);
}
figure.snap .snap-frame:has([data-od-snapshot-live]) { display: block; width: 100%; }
</style>`;
}

export function buildSpecPinsBridgeScript(): string {
  return `<script ${SPEC_PINS_SCRIPT_ATTR}>(function(){
  var CONTAINER_ATTR = '${SPEC_PINS_CONTAINER_ATTR}';
  // Every host-injected container (component badges, these pins, bridge
  // scripts): mutations inside any of them are never the page changing.
  var HOST_NODES = ${JSON.stringify(MANUAL_EDIT_HOST_NODE_SELECTOR)};
  var HIGHLIGHT_ATTR = '${ELEMENT_HIGHLIGHT_ATTR}';
  var LOCATED_ATTR = '${SPEC_LOCATED_ATTR}';
  var items = [];
  var activeN = null;
  var container = null;
  var frame = 0;
  var observer = null;
  var locatedTimer = 0;

  function isHostNode(node){
    return !!(node && node.nodeType === 1 && node.closest && node.closest(HOST_NODES));
  }

  // One scan of the page per use: a map from data-od-id to its first element.
  function indexById(){
    var map = new Map();
    var nodes = document.querySelectorAll('[data-od-id]');
    for (var i = 0; i < nodes.length; i += 1) {
      var id = nodes[i].getAttribute('data-od-id');
      if (id && !map.has(id) && !isHostNode(nodes[i])) map.set(id, nodes[i]);
    }
    return map;
  }

  function byId(odId){
    if (typeof odId !== 'string' || !odId) return null;
    return indexById().get(odId) || null;
  }

  // Only write what changed: the observer below sees our own writes and would
  // otherwise schedule another layout for every frame.
  function setText(el, value){ if (el.textContent !== value) el.textContent = value; }
  function setTitle(el, value){ if (el.title !== value) el.title = value; }
  function setPx(el, prop, value){ var next = value + 'px'; if (el.style[prop] !== next) el.style[prop] = next; }
  function setFlag(el, attr, on){
    if (on && !el.hasAttribute(attr)) el.setAttribute(attr, '');
    else if (!on && el.hasAttribute(attr)) el.removeAttribute(attr);
  }

  function ensureContainer(){
    if (container && container.isConnected) return container;
    container = document.createElement('div');
    container.setAttribute(CONTAINER_ATTR, '');
    container.setAttribute('aria-hidden', 'true');
    (document.body || document.documentElement).appendChild(container);
    return container;
  }

  function visible(el, rect){
    if (rect.width < 2 || rect.height < 2) return false;
    var style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }

  function layout(){
    frame = 0;
    window.__odSpecPinsLayouts = (window.__odSpecPinsLayouts || 0) + 1;
    if (!items.length) return;
    var root = ensureContainer();
    var scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    var keep = new Set();
    var index = indexById();
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      var el = index.get(item.elementId);
      if (!el) continue;
      var rect = el.getBoundingClientRect();
      if (!visible(el, rect)) continue;
      var pin = root.querySelector('button[data-od-spec-pin="' + item.n + '"]');
      if (!pin) {
        pin = document.createElement('button');
        pin.type = 'button';
        pin.setAttribute('data-od-spec-pin', String(item.n));
        pin.textContent = String(item.n);
        pin.addEventListener('click', onPinClick, true);
        pin.addEventListener('mousedown', stop, true);
        pin.addEventListener('pointerdown', stop, true);
        root.appendChild(pin);
      }
      pin.__odSpecPin = item;
      setTitle(pin, item.label ? item.n + ' · ' + item.label : String(item.n));
      setFlag(pin, 'data-active', activeN === item.n);
      keep.add(pin);
      // Top-left corner of the element, like the document's offline pins sit on the picture.
      setPx(pin, 'left', Math.round(rect.left + scrollX + Math.min(10, rect.width / 2)));
      setPx(pin, 'top', Math.round(rect.top + scrollY + Math.min(10, rect.height / 2)));
    }
    var children = Array.prototype.slice.call(root.children);
    for (var c = 0; c < children.length; c += 1) if (!keep.has(children[c])) children[c].remove();
  }

  function schedule(){
    if (!items.length || frame) return;
    frame = requestAnimationFrame(layout);
  }

  function stop(ev){ ev.stopPropagation(); }

  function onPinClick(ev){
    ev.preventDefault();
    ev.stopPropagation();
    var item = ev.currentTarget && ev.currentTarget.__odSpecPin;
    if (!item) return;
    activeN = item.n;
    highlight(item.elementId, false);
    schedule();
    try { parent.postMessage({ type: '${SPEC_PIN_CLICK_MESSAGE}', n: item.n, elementId: item.elementId }, '*'); } catch (e) {}
  }

  function teardown(){
    if (container) { container.remove(); container = null; }
    if (observer) { observer.disconnect(); observer = null; }
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
  }

  function setItems(next){
    items = next;
    if (!items.length) { teardown(); return; }
    if (!observer && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(function(records){
        for (var i = 0; i < records.length; i += 1) {
          var t = records[i].target;
          if (isHostNode(t)) continue;
          if (records[i].type === 'attributes' && (records[i].attributeName === HIGHLIGHT_ATTR || records[i].attributeName === LOCATED_ATTR)) continue;
          schedule();
          return;
        }
      });
      observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
    }
    schedule();
  }

  function clearHighlight(){
    var marked = document.querySelectorAll('[' + HIGHLIGHT_ATTR + ']');
    for (var i = 0; i < marked.length; i += 1) marked[i].removeAttribute(HIGHLIGHT_ATTR);
  }

  function highlight(odId, reply){
    clearHighlight();
    if (!odId) return;
    var el = byId(odId);
    if (!el) {
      if (reply) try { parent.postMessage({ type: '${ELEMENT_HIGHLIGHT_RESULT_MESSAGE}', odId: odId, found: false }, '*'); } catch (e) {}
      return;
    }
    el.setAttribute(HIGHLIGHT_ATTR, '');
    try { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' }); } catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
    var rect = el.getBoundingClientRect();
    if (reply) try {
      parent.postMessage({ type: '${ELEMENT_HIGHLIGHT_RESULT_MESSAGE}', odId: odId, found: true,
        rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } }, '*');
    } catch (e) {}
  }

  function locate(data){
    var target = null;
    if (typeof data.sectionId === 'string' && data.sectionId) target = document.querySelector('[data-od-spec-section="' + data.sectionId.replace(/"/g, '') + '"]');
    if (!target && typeof data.screenId === 'string' && data.screenId) target = document.querySelector('[data-od-spec-screen="' + data.screenId.replace(/"/g, '') + '"]');
    var previous = document.querySelectorAll('[' + LOCATED_ATTR + ']');
    for (var i = 0; i < previous.length; i += 1) previous[i].removeAttribute(LOCATED_ATTR);
    if (locatedTimer) { clearTimeout(locatedTimer); locatedTimer = 0; }
    if (target) {
      target.setAttribute(LOCATED_ATTR, '');
      try { target.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) { try { target.scrollIntoView(); } catch (e2) {} }
      locatedTimer = setTimeout(function(){ target.removeAttribute(LOCATED_ATTR); locatedTimer = 0; }, 2400);
    }
    try { parent.postMessage({ type: '${SPEC_LOCATE_RESULT_MESSAGE}', found: !!target, sectionId: data.sectionId || null, screenId: data.screenId || null }, '*'); } catch (e) {}
  }

  window.addEventListener('message', function(ev){
    var data = ev && ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === '${SPEC_PINS_MESSAGE}') {
      var next = [];
      var list = Array.isArray(data.items) ? data.items : [];
      for (var i = 0; i < list.length; i += 1) {
        var it = list[i];
        if (!it || typeof it.n !== 'number' || typeof it.elementId !== 'string' || !it.elementId) continue;
        next.push({ n: it.n, elementId: it.elementId, label: typeof it.label === 'string' ? it.label : '' });
      }
      if (activeN !== null && !next.some(function(x){ return x.n === activeN; })) activeN = null;
      setItems(next);
      return;
    }
    if (data.type === '${ELEMENT_HIGHLIGHT_MESSAGE}') {
      highlight(typeof data.odId === 'string' && data.odId ? data.odId : null, true);
      return;
    }
    if (data.type === '${SPEC_LOCATE_MESSAGE}') locate(data);
  });
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
})();</script>`;
}
