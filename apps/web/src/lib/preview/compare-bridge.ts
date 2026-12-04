// F13e §6.4 — the read-only compare bridge injected into both compare iframes
// (srcDoc). Posts `{ type: 'od:outline', nodes }` for every `[data-od-id]`
// block: rect, text hash, attribute hash, computed-style hash (#87). Re-posts
// on resize/scroll, on load and once at 1.5 s, so the style hash reflects
// settled fonts and images. Never writes to the document.

import { HTML_TAG_PATTERNS, findRealTagEnd } from '@open-design/contracts/runtime/html-injection-points';

export const COMPARE_BRIDGE_MESSAGE = 'od:outline';
export const COMPARE_SCROLL_MESSAGE = 'od:outline-scroll';

/**
 * #87 — the computed-style properties that define a block's appearance, in a
 * fixed order (the hash depends on it). `width`/`height` are read from the
 * layout rect, rounded to integer px, and are dropped from the hash for a
 * block whose size the viewport drives (see `STYLE_VIEWPORT_RATIO`).
 */
export const COMPARE_STYLE_PROPERTIES: readonly string[] = [
  'color', 'background-color', 'background-image',
  'border-top-width', 'border-top-style', 'border-top-color',
  'border-right-width', 'border-right-style', 'border-right-color',
  'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
  'border-left-width', 'border-left-style', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
  'box-shadow', 'opacity',
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-decoration-line',
  'display', 'position',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'gap',
];

/**
 * Noise rule: the two panes need not be the same width, so a block sized by
 * the viewport (position fixed/sticky, or at least 95 % of the viewport wide)
 * would differ in width/height between sides without any edit. Such blocks
 * hash without `width`/`height`; every other block hashes its rounded size.
 */
export const STYLE_VIEWPORT_RATIO = 0.95;

export interface CompareBridgeNode {
  odId: string;
  rect: { x: number; y: number; width: number; height: number };
  textHash: string;
  attrHash: string;
  /** #87 — hash of `COMPARE_STYLE_PROPERTIES` (+ size unless viewport-driven); absent from older bridges. */
  styleHash?: string;
  /** #87 — rounded `<width>x<height>`. */
  sizeKey?: string;
}

export interface CompareBridgeMessage {
  type: typeof COMPARE_BRIDGE_MESSAGE;
  side?: string;
  nodes: CompareBridgeNode[];
  scrollY: number;
  docHeight: number;
}

export function isCompareBridgeMessage(data: unknown): data is CompareBridgeMessage {
  return Boolean(data) && typeof data === 'object' && (data as { type?: unknown }).type === COMPARE_BRIDGE_MESSAGE && Array.isArray((data as { nodes?: unknown }).nodes);
}

/** Script text; `side` labels which pane posted. */
export function compareBridgeScript(side: string): string {
  return `<script data-od-compare-bridge>(function(){
var SIDE=${JSON.stringify(side)};
function h(s){var x=2166136261;for(var i=0;i<s.length;i++){x^=s.charCodeAt(i);x=Math.imul(x,16777619)>>>0;}return x.toString(16);}
var SP=${JSON.stringify(COMPARE_STYLE_PROPERTIES)};var VR=${STYLE_VIEWPORT_RATIO};
function st(el,r){var cs=window.getComputedStyle(el);var out=[];for(var i=0;i<SP.length;i++){out.push(cs.getPropertyValue(SP[i]));}var pos=cs.getPropertyValue('position');var vw=window.innerWidth||document.documentElement.clientWidth||0;if(!(pos==='fixed'||pos==='sticky'||(vw>0&&r.width>=vw*VR))){out.push(Math.round(r.width)+'x'+Math.round(r.height));}return h(out.join(';'));}
function attrs(el){var out=[];for(var i=0;i<el.attributes.length;i++){var a=el.attributes[i];if(a.name==='data-od-id')continue;out.push(a.name+'='+a.value);}return out.sort().join('|');}
function post(){try{var nodes=[];var els=document.querySelectorAll('[data-od-id]');for(var i=0;i<els.length;i++){var el=els[i];var r=el.getBoundingClientRect();if(r.width===0&&r.height===0)continue;nodes.push({odId:el.getAttribute('data-od-id'),rect:{x:r.left+window.scrollX,y:r.top+window.scrollY,width:r.width,height:r.height},textHash:h((el.textContent||'').replace(/\\s+/g,' ').trim()),attrHash:h(attrs(el)),styleHash:st(el,r),sizeKey:Math.round(r.width)+'x'+Math.round(r.height)});}
parent.postMessage({type:${JSON.stringify(COMPARE_BRIDGE_MESSAGE)},side:SIDE,nodes:nodes,scrollY:window.scrollY,docHeight:document.documentElement.scrollHeight},'*');}catch(e){}}
window.addEventListener('load',post);window.addEventListener('resize',post);var t=null;window.addEventListener('scroll',function(){if(t)clearTimeout(t);t=setTimeout(post,60);});
window.addEventListener('message',function(ev){var d=ev&&ev.data;if(d&&d.type===${JSON.stringify(COMPARE_SCROLL_MESSAGE)}&&typeof d.scrollY==='number'){window.scrollTo(0,d.scrollY);}});
setTimeout(post,1500);if(document.readyState==='complete')post();
})();</script>`;
}

/**
 * Injects the bridge at the start of the REAL <head> (a `<head>` an author
 * wrote into a script string or attribute never matches), falling back to
 * after <html>, then to the document start.
 */
export function injectCompareBridge(html: string, side: string): string {
  const script = compareBridgeScript(side);
  const headEnd = findRealTagEnd(html, HTML_TAG_PATTERNS.headOpen);
  if (headEnd >= 0) return `${html.slice(0, headEnd)}${script}${html.slice(headEnd)}`;
  const htmlEnd = findRealTagEnd(html, HTML_TAG_PATTERNS.htmlOpen);
  if (htmlEnd >= 0) return `${html.slice(0, htmlEnd)}<head>${script}</head>${html.slice(htmlEnd)}`;
  return `${script}${html}`;
}
