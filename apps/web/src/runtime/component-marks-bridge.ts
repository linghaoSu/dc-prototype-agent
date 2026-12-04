/**
 * Component-annotation bridge (H2), injected into every HTML preview srcDoc.
 *
 * Dormant until the host posts `od:component-marks { enabled, labels }`. When
 * on, it paints a small badge ("dao-style · 按钮") at the corner of every
 * element that carries `data-od-component`, outlines the instances, and
 * reports badge clicks back as `od:component-badge-click` so the host can
 * open the component card. `od:component-highlight { ref }` emphasizes every
 * instance of one component (the sidebar list's "highlight all").
 *
 * The badges live in ONE host-marked container (`[data-od-component-badges]`)
 * so the edit bridge's DOM-path ids skip them, and they switch to
 * `pointer-events: none` while Edit mode is on so they never intercept an
 * edit selection.
 */

import { MANUAL_EDIT_HOST_NODE_SELECTOR } from '@open-design/contracts/runtime/preview-edit';

export const COMPONENT_MARKS_MESSAGE = 'od:component-marks' as const;
export const COMPONENT_HIGHLIGHT_MESSAGE = 'od:component-highlight' as const;
export const COMPONENT_BADGE_CLICK_MESSAGE = 'od:component-badge-click' as const;

export const COMPONENT_MARKS_STYLE_ATTR = 'data-od-component-marks-style';
export const COMPONENT_MARKS_SCRIPT_ATTR = 'data-od-component-marks-bridge';
export const COMPONENT_BADGES_CONTAINER_ATTR = 'data-od-component-badges';

export function buildComponentMarksBridgeStyle(): string {
  return `<style ${COMPONENT_MARKS_STYLE_ATTR}>
html[data-od-component-marks] [data-od-component] {
  outline: 1px dashed rgba(34, 107, 219, 0.45) !important;
  outline-offset: 2px !important;
}
[data-od-component][data-od-component-highlight] {
  outline: 2px solid rgba(34, 107, 219, 0.95) !important;
  box-shadow: 0 0 0 4px rgba(34, 107, 219, 0.16) !important;
}
[${COMPONENT_BADGES_CONTAINER_ATTR}] {
  position: absolute;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  overflow: visible;
  z-index: 2147483000;
  pointer-events: none;
}
html[data-od-edit-mode] [${COMPONENT_BADGES_CONTAINER_ATTR}] { display: none; }
[${COMPONENT_BADGES_CONTAINER_ATTR}] button {
  position: absolute;
  pointer-events: auto;
  box-sizing: border-box;
  margin: 0;
  padding: 1px 7px;
  border: 1px solid rgba(34, 107, 219, 0.55);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.96);
  color: #1b56b1;
  font: 500 11px/16px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif;
  letter-spacing: 0;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  transform-origin: left bottom;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1), background-color 140ms cubic-bezier(0.23, 1, 0.32, 1);
}
[${COMPONENT_BADGES_CONTAINER_ATTR}] button:hover,
[${COMPONENT_BADGES_CONTAINER_ATTR}] button[data-active] {
  background: #226bdb;
  color: #fff;
  transform: scale(1.04);
}
</style>`;
}

export function buildComponentMarksBridgeScript(): string {
  return `<script ${COMPONENT_MARKS_SCRIPT_ATTR}>(function(){
  var ATTR = 'data-od-component';
  var CONTAINER_ATTR = '${COMPONENT_BADGES_CONTAINER_ATTR}';
  // Every host-injected container (badges, spec pins, bridge scripts): their
  // mutations are never the page changing. Shared with the spec pin bridge so
  // the two layers cannot re-trigger each other frame after frame.
  var HOST_NODES = ${JSON.stringify(MANUAL_EDIT_HOST_NODE_SELECTOR)};
  function isHostNode(node){ return !!(node && node.nodeType === 1 && node.closest && node.closest(HOST_NODES)); }
  function setText(el, value){ if (el.textContent !== value) el.textContent = value; }
  function setTitle(el, value){ if (el.title !== value) el.title = value; }
  function setPx(el, prop, value){ var next = value + 'px'; if (el.style[prop] !== next) el.style[prop] = next; }
  function setDisplay(el, value){ if (el.style.display !== value) el.style.display = value; }
  function setFlag(el, attr, on){
    if (on && !el.hasAttribute(attr)) el.setAttribute(attr, '');
    else if (!on && el.hasAttribute(attr)) el.removeAttribute(attr);
  }
  var enabled = false;
  var labels = {};
  var highlightRef = null;
  var activeRef = null;
  var container = null;
  var frame = 0;
  var observer = null;

  function ensureContainer(){
    if (container && container.isConnected) return container;
    container = document.createElement('div');
    container.setAttribute(CONTAINER_ATTR, '');
    container.setAttribute('aria-hidden', 'true');
    (document.body || document.documentElement).appendChild(container);
    return container;
  }

  function instances(){
    var nodes = document.querySelectorAll('[' + ATTR + ']');
    var out = [];
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (isHostNode(el)) continue;
      var ref = el.getAttribute(ATTR) || '';
      if (!/^[^\\/\\s]+\\/[^\\/\\s]+$/.test(ref)) continue;
      out.push({ el: el, ref: ref });
    }
    return out;
  }

  function visible(el, rect){
    if (rect.width < 2 || rect.height < 2) return false;
    var style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }

  function layout(){
    frame = 0;
    window.__odComponentMarksLayouts = (window.__odComponentMarksLayouts || 0) + 1;
    if (!enabled) return;
    var root = ensureContainer();
    var list = instances();
    var scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    var keep = new Set();
    var placed = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      setHighlight(item.el, !!highlightRef && item.ref === highlightRef);
      var rect = item.el.getBoundingClientRect();
      var shown = visible(item.el, rect);
      var badge = item.el.__odComponentBadge;
      if (!shown) {
        if (badge) setDisplay(badge, 'none');
        continue;
      }
      if (!badge || !badge.isConnected) {
        badge = document.createElement('button');
        badge.type = 'button';
        badge.setAttribute('data-od-component-badge', item.ref);
        badge.addEventListener('click', onBadgeClick, true);
        badge.addEventListener('mousedown', stop, true);
        badge.addEventListener('pointerdown', stop, true);
        root.appendChild(badge);
        item.el.__odComponentBadge = badge;
        badge.__odComponentTarget = item.el;
      }
      keep.add(badge);
      var label = labels[item.ref] || item.ref;
      setText(badge, label);
      setTitle(badge, label);
      setFlag(badge, 'data-active', activeRef === item.ref);
      // Above the instance when there is room, else just inside its top edge.
      var left = rect.left + scrollX;
      var top = rect.top + scrollY - 20;
      if (rect.top < 20) top = rect.top + scrollY + 2;
      // Adjacent instances (two buttons in a toolbar) would stack their badges
      // on top of each other; fall back to inside the instance, then hide. The
      // page list still reaches every instance.
      var width = badge.offsetWidth || (label.length * 7 + 16);
      if (collides(placed, left, top, width)) top = rect.top + scrollY + 2;
      if (collides(placed, left, top, width)) { setDisplay(badge, 'none'); continue; }
      placed.push({ left: left, top: top, width: width });
      setDisplay(badge, '');
      setPx(badge, 'left', Math.round(left));
      setPx(badge, 'top', Math.round(top));
    }
    var children = Array.prototype.slice.call(root.children);
    for (var c = 0; c < children.length; c += 1) {
      if (!keep.has(children[c])) children[c].remove();
    }
  }

  // Only touch the attribute when it changes: the mutation observer below
  // would otherwise see our own write every frame and schedule forever.
  function setHighlight(el, on){
    if (on && !el.hasAttribute('data-od-component-highlight')) el.setAttribute('data-od-component-highlight', '');
    else if (!on && el.hasAttribute('data-od-component-highlight')) el.removeAttribute('data-od-component-highlight');
  }

  function collides(placed, left, top, width){
    for (var i = 0; i < placed.length; i += 1) {
      var p = placed[i];
      if (Math.abs(p.top - top) < 18 && left < p.left + p.width + 4 && p.left < left + width + 4) return true;
    }
    return false;
  }

  function schedule(){
    if (!enabled || frame) return;
    frame = requestAnimationFrame(layout);
  }

  function stop(ev){ ev.stopPropagation(); }

  function onBadgeClick(ev){
    ev.preventDefault();
    ev.stopPropagation();
    var badge = ev.currentTarget;
    var el = badge && badge.__odComponentTarget;
    if (!el || !el.isConnected) return;
    var rect = el.getBoundingClientRect();
    try {
      parent.postMessage({
        type: '${COMPONENT_BADGE_CLICK_MESSAGE}',
        ref: el.getAttribute(ATTR) || '',
        odId: el.getAttribute('data-od-id') || undefined,
        selector: el.getAttribute('data-od-id') ? '[data-od-id="' + el.getAttribute('data-od-id') + '"]' : undefined,
        rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
      }, '*');
    } catch (e) {}
  }

  function teardown(){
    document.documentElement.removeAttribute('data-od-component-marks');
    var marked = document.querySelectorAll('[data-od-component-highlight]');
    for (var i = 0; i < marked.length; i += 1) marked[i].removeAttribute('data-od-component-highlight');
    if (container) { container.remove(); container = null; }
    var nodes = document.querySelectorAll('[' + ATTR + ']');
    for (var n = 0; n < nodes.length; n += 1) nodes[n].__odComponentBadge = null;
    if (observer) { observer.disconnect(); observer = null; }
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
  }

  function setEnabled(next){
    if (next === enabled) { schedule(); return; }
    enabled = next;
    if (!enabled) { teardown(); return; }
    document.documentElement.setAttribute('data-od-component-marks', '');
    if (!observer && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(function(records){
        for (var i = 0; i < records.length; i += 1) {
          var t = records[i].target;
          if (isHostNode(t)) continue;
          if (records[i].type === 'attributes' && records[i].attributeName === 'data-od-component-highlight') continue;
          schedule();
          return;
        }
      });
      observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
    }
    schedule();
  }

  window.addEventListener('message', function(ev){
    var data = ev && ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === '${COMPONENT_MARKS_MESSAGE}') {
      labels = (data.labels && typeof data.labels === 'object') ? data.labels : {};
      activeRef = typeof data.activeRef === 'string' ? data.activeRef : null;
      setEnabled(!!data.enabled);
      return;
    }
    if (data.type === '${COMPONENT_HIGHLIGHT_MESSAGE}') {
      highlightRef = typeof data.ref === 'string' && data.ref ? data.ref : null;
      if (!enabled) {
        // Highlight works without the badge layer so the sidebar list can point
        // at instances while badges stay off.
        var all = document.querySelectorAll('[' + ATTR + ']');
        for (var i = 0; i < all.length; i += 1) {
          setHighlight(all[i], !!highlightRef && all[i].getAttribute(ATTR) === highlightRef);
        }
        return;
      }
      schedule();
    }
  });
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
})();</script>`;
}
