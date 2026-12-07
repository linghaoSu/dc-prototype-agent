import { endOfTag, findRealTagOffset, prependAfterDoctype } from '@open-design/contracts';

// This bridge runs in an opaque, script-only preview frame. It reports geometry
// to its parent and never reads or changes project files.
const PIN_PREVIEW_MARKER = 'data-od-workbench-pin-bridge';
const PIN_PREVIEW_BRIDGE = String.raw`
(() => {
  const nonce = document.currentScript.getAttribute('data-od-workbench-pin-bridge');
  let anchors = [];
  let channel = null;
  let scheduled = false;
  const send = data => channel?.postMessage({ ...data, nonce });
  const tag = element => element.tagName.toLowerCase();
  const bound = number => Math.max(0, Math.min(1, number));

  function signature(element) {
    const label = element.getAttribute('aria-label') || Array.from(element.childNodes)
      .filter(node => node.nodeType === 3).map(node => node.textContent).join(' ');
    let hash = 2166136261;
    for (const char of label.trim().replace(/\s+/g, ' ').slice(0, 128)) {
      hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function bounds(element) {
    const rect = element.getBoundingClientRect();
    return element === document.documentElement
      ? { left: rect.left, top: rect.top, width: Math.max(rect.width, innerWidth), height: Math.max(rect.height, innerHeight) }
      : rect;
  }

  function anchorAt(x, y) {
    const element = document.elementFromPoint(x, y);
    if (!element) return null;
    const rect = bounds(element);
    if (!rect.width || !rect.height) return null;
    const path = [];
    for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
      if (!node.parentElement || path.length === 48) return null;
      path.unshift(Array.prototype.indexOf.call(node.parentElement.children, node));
    }
    const id = element.id;
    return { path, tag: tag(element), x: bound((x - rect.left) / rect.width), y: bound((y - rect.top) / rect.height),
      ...(id && id.length <= 128 && document.getElementById(id) === element ? { elementId: id } : { signature: signature(element) }) };
  }

  function position(anchor) {
    if (!anchor || !Array.isArray(anchor.path) || anchor.path.length > 48) return null;
    let element = anchor.elementId ? document.getElementById(anchor.elementId) : null;
    if (!element && !anchor.elementId) {
      element = document.documentElement;
      for (const index of anchor.path) element = element?.children.item(index);
    }
    if (!element || tag(element) !== anchor.tag || (anchor.signature && signature(element) !== anchor.signature)) return null;
    const rect = bounds(element);
    if (!rect.width || !rect.height) return null;
    const x = (rect.left + rect.width * anchor.x) / innerWidth * 100;
    const y = (rect.top + rect.height * anchor.y) / innerHeight * 100;
    return x >= 0 && x <= 100 && y >= 0 && y <= 100 ? { x, y } : null;
  }

  function report() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      const positions = anchors.flatMap(({ id, anchor }) => {
        const point = position(anchor);
        return point ? [{ id, ...point }] : [];
      });
      send({ type: 'od:workbench-pin-positions', positions });
    });
  }

  function receive(event) {
    const data = event.data;
    if (data?.nonce !== nonce) return;
    if (data.type === 'od:workbench-pin-track' && Array.isArray(data.anchors)) {
      anchors = data.anchors.slice(0, 500);
      report();
    } else if (data?.type === 'od:workbench-pin-place' && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      const anchor = anchorAt(bound(data.x / 100) * (innerWidth - 1), bound(data.y / 100) * (innerHeight - 1));
      send({ type: 'od:workbench-pin-point', request: data.request, anchor });
    }
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.type !== 'od:workbench-pin-probe') return;
    channel?.close();
    anchors = [];
    const ports = new MessageChannel();
    channel = ports.port1;
    channel.onmessage = receive;
    window.parent.postMessage({ type: 'od:workbench-pin-ready', nonce }, '*', [ports.port2]);
  });
  addEventListener('scroll', report, true);
  addEventListener('resize', report);
  if ('ResizeObserver' in window) new ResizeObserver(report).observe(document.documentElement);
  function watchBody() {
    if (document.body) new MutationObserver(() => { if (anchors.length) report(); })
      .observe(document.body, { attributes: true, childList: true, subtree: true });
  }
  if (document.body) watchBody();
  else document.addEventListener('DOMContentLoaded', watchBody, { once: true });
})();
`;

export function addWorkbenchPinPreviewBridge(html: string, nonce: unknown): string {
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/u.test(nonce) || html.includes(PIN_PREVIEW_MARKER)) return html;
  const script = `<script ${PIN_PREVIEW_MARKER}="${nonce}">${PIN_PREVIEW_BRIDGE}</script>`;
  const bodyClose = findRealTagOffset(html, /<\/body(?=[\t\n\f\r >])/i);
  if (bodyClose >= 0) return html.slice(0, bodyClose) + script + html.slice(bodyClose);
  const headStart = findRealTagOffset(html, /<head(?=[\t\n\f\r />])/i);
  const headEnd = headStart >= 0 ? endOfTag(html, headStart) : -1;
  if (headEnd >= 0) return html.slice(0, headEnd + 1) + script + html.slice(headEnd + 1);
  return prependAfterDoctype(html, script);
}
