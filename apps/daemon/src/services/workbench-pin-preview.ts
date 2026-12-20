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
  let activeHighlightEl = null;
  let highlightBox = null;
  let highlightTag = null;
  const send = data => channel?.postMessage({ ...data, nonce });
  const tag = element => element.tagName.toLowerCase();
  const bound = number => Math.max(0, Math.min(1, number));

  function ensureHighlightOverlay() {
    if (highlightBox && highlightBox.isConnected) return;
    highlightBox = document.createElement('div');
    highlightBox.setAttribute('data-od-highlight-overlay', '1');
    Object.assign(highlightBox.style, {
      position: 'fixed', pointerEvents: 'none', zIndex: '2147483646',
      border: '2px solid #059669', background: 'rgba(16, 185, 129, 0.10)',
      borderRadius: '8px', boxSizing: 'border-box', transition: 'all 140ms ease',
      display: 'none',
    });
    highlightTag = document.createElement('span');
    Object.assign(highlightTag.style, {
      position: 'absolute', top: '-22px', left: '0',
      background: '#059669', color: '#ffffff', fontSize: '11px', fontWeight: '600',
      padding: '2px 7px', borderRadius: '4px', whiteSpace: 'nowrap',
      maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis',
      fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
    });
    highlightBox.appendChild(highlightTag);
    (document.body || document.documentElement).appendChild(highlightBox);
  }

  function updateHighlightRect() {
    if (!highlightBox) return;
    if (!activeHighlightEl || !activeHighlightEl.isConnected) {
      highlightBox.style.display = 'none';
      return;
    }
    const r = activeHighlightEl.getBoundingClientRect();
    if (!r.width || !r.height) { highlightBox.style.display = 'none'; return; }
    highlightBox.style.display = 'block';
    highlightBox.style.left = Math.max(0, r.left - 3) + 'px';
    highlightBox.style.top = Math.max(0, r.top - 3) + 'px';
    highlightBox.style.width = (r.width + 6) + 'px';
    highlightBox.style.height = (r.height + 6) + 'px';
  }

  function showHighlight(el, label) {
    activeHighlightEl = el;
    if (!el) {
      if (highlightBox) highlightBox.style.display = 'none';
      return;
    }
    ensureHighlightOverlay();
    if (highlightTag) {
      highlightTag.textContent = label || '';
      highlightTag.style.display = label ? 'inline-block' : 'none';
    }
    try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
    updateHighlightRect();
    setTimeout(updateHighlightRect, 220);
  }

  function findBestElementForSection(sectionId, title, keywords) {
    if (sectionId) {
      const exact = document.querySelector('[data-od-section="' + CSS.escape(sectionId) + '"], [data-section-id="' + CSS.escape(sectionId) + '"]');
      if (exact) return exact;
    }
    const rawTerms = [title, ...(Array.isArray(keywords) ? keywords : [])]
      .filter(Boolean)
      .map(s => String(s).toLowerCase().replace(/[（(][pP]\d[)）]/g, '').trim())
      .filter(s => s.length >= 2);
    if (!rawTerms.length) return null;
    const candidates = Array.from(document.querySelectorAll(
      '[data-od-section], .f-row, .form-card, .card, section, form, table, .page-header, .modal-head, [role="tabpanel"], [role="dialog"], article, tr, header, main > div'
    ));
    let bestEl = null;
    let bestScore = 0;
    for (const el of candidates) {
      if (el.hasAttribute('data-od-highlight-overlay')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 16) continue;
      const text = (el.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!text || text.length > 4000) continue;
      const heading = (el.querySelector('h1, h2, h3, h4, .f-label, .card-title, .page-title, .modal-head-title, th, legend, label')?.textContent || '').toLowerCase();
      let score = 0;
      for (const term of rawTerms) {
        if (heading && heading.includes(term)) score += 12;
        else if (text.includes(term)) score += 4;
      }
      if (score <= 0) continue;
      // Prefer tighter, more specific UI blocks over whole-page wrappers
      const areaPenalty = Math.min(6, Math.floor((r.width * r.height) / 180000));
      const finalScore = score - areaPenalty;
      if (finalScore > bestScore) { bestScore = finalScore; bestEl = el; }
    }
    return bestEl;
  }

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
    updateHighlightRect();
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

  // Capture layout inside the opaque preview. Only numeric geometry, colors
  // and visible text cross the private channel, never scripts or form values.
  const bindings = new Map();
  const rgb = value => {
    const parts = value.match(/[\d.]+/g);
    if (!parts || parts.length < 3 || parts[3] === '0') return 'transparent';
    return '#' + parts.slice(0,3).map(x => Math.min(255,Math.round(+x)).toString(16).padStart(2,'0')).join('');
  };
  function capture() {
    bindings.clear();
    const elements = [];
    const px = (n,min,max) => Math.max(min,Math.min(max,Math.round(parseFloat(n)||0)));
    const key = value => {
      let hash=2166136261;
      for(const c of value) hash=Math.imul(hash^c.charCodeAt(0),16777619);
      return 'dom/'+(hash>>>0).toString(36);
    };
    function visit(el,parent,path,depth) {
      if (depth>44 || elements.length>3000 || el.matches('script,style,noscript,iframe,template,[role=alert],[data-od-highlight-overlay],input[type=password]')) return;
      const style=getComputedStyle(el);
      if (style.display==='none'||style.visibility==='hidden'||style.opacity==='0') return;
      const box=el.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const fontSize=px(style.fontSize,8,72);
      const fontWeight=px(style.fontWeight,100,900);
      const color=rgb(style.color);
      function add(kind,rect,text,name,suffix,target,owner) {
        const id=key(path+suffix);
        const layer={id,parent:owner,kind,name:name.slice(0,120),text:text.slice(0,4096),
          x:Math.round(rect.left+scrollX),y:Math.round(rect.top+scrollY),
          width:px(rect.width,1,16384),height:px(rect.height,1,16384),fontSize,fontWeight,color,
          radius:suffix?0:px(style.borderRadius,0,200),fill:suffix?'transparent':rgb(style.backgroundColor)};
        elements.push(layer);
        bindings.set(id,{el,target,layer});
        return id;
      }
      const control=el.matches('button,a.btn,[role=button]')?'button':el.matches('input,textarea')?'input':el.matches('select')?'select':'';
      const label=control==='input'?el.placeholder||'':control==='select'?el.selectedOptions[0]?.text||'':control?el.innerText.trim():'';
      const title=label||el.getAttribute('aria-label')||el.getAttribute('title')||el.id||el.classList[0]||tag(el);
      const id=add(control||'panel',box,label,title,'',el,parent);
      if(control) return;
      Array.from(el.childNodes).forEach((child,i)=>{
        if(child.nodeType===1) visit(child,id,path+'-'+i+'-'+tag(child),depth+1);
        else if(child.nodeType===3&&child.textContent.trim()){
          const range=document.createRange();
          range.selectNodeContents(child);
          const rect=range.getBoundingClientRect();
          const text=child.textContent.trim();
          if(rect.width&&rect.height)add('text',rect,text,text,'-t'+i,child,id);
        }
      });
    }
    visit(document.body,undefined,'body',0);
    return {width:innerWidth,height:Math.max(innerHeight,document.documentElement.scrollHeight),elements};
  }
  function project(changes) {
    if (!bindings.size) capture();
    for(const change of changes){
      const b=bindings.get(change.id);
      if(!b || !b.el.isConnected) continue;
      const a=change.attributes, el=b.el, initial=b.layer;
      if(a.text!==undefined){
        if(b.target.nodeType===3)b.target.textContent=a.text;
        else if(initial.kind==='input')el.placeholder=a.text;
        else if(initial.kind==='button'){
          const text=Array.from(el.childNodes).find(n=>n.nodeType===3&&n.textContent.trim());
          if(text)text.textContent=a.text;
          else if(el.children.length===1&&!el.children[0].children.length)el.children[0].textContent=a.text;
        }
      }
      for(const [field,css] of Object.entries({fill:'background-color',color:'color',radius:'border-radius',width:'width',height:'height',fontSize:'font-size',fontWeight:'font-weight'})){
        const v=a[field];
        if(v!==undefined)el.style.setProperty(css,typeof v==='number'&&field!=='fontWeight'?v+'px':String(v),'important');
      }
      if(a.x!==undefined||a.y!==undefined)el.style.translate=((a.x??initial.x)-initial.x)+'px '+((a.y??initial.y)-initial.y)+'px';
    }
  }
  function receive(event) {
    const data = event.data;
    if (data?.nonce !== nonce) return;
    if (data.type === 'od:fig-capture') {
      send({type:'od:fig-page',request:data.request,screen:capture(),file:decodeURIComponent(location.pathname.split('/').pop())});
    } else if (data.type === 'od:fig-project' && Array.isArray(data.changes)) {
      project(data.changes);
    } else if (data.type === 'od:workbench-pin-track' && Array.isArray(data.anchors)) {
      anchors = data.anchors.slice(0, 500);
      report();
    } else if (data?.type === 'od:workbench-pin-place' && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      const anchor = anchorAt(bound(data.x / 100) * (innerWidth - 1), bound(data.y / 100) * (innerHeight - 1));
      send({ type: 'od:workbench-pin-point', request: data.request, anchor });
    } else if (data?.type === 'od:workbench-section-highlight') {
      if (!data.sectionId && !data.title) {
        showHighlight(null, '');
      } else {
        const matched = findBestElementForSection(data.sectionId, data.title, data.keywords);
        showHighlight(matched, data.title || data.sectionId || '');
      }
    }
  }

  document.addEventListener('click', event => {
    if (!channel) return;
    const rawTarget = event.target instanceof Element ? event.target : null;
    if (!rawTarget || rawTarget.closest('[data-od-highlight-overlay]')) return;
    const block = rawTarget.closest('[data-od-section], [data-section-id], .f-row, .form-card, .card, section, tr, .page-header, .modal-head, [role="dialog"], article') || rawTarget;
    const sectionId = block.getAttribute('data-od-section') || block.getAttribute('data-section-id') || '';
    const headingEl = block.querySelector('h1, h2, h3, h4, .f-label, .card-title, .page-title, .modal-head-title, th, legend, label');
    const heading = (headingEl?.textContent || rawTarget.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const text = (block.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (!heading && !text && !sectionId) return;
    showHighlight(block, heading || sectionId);
    send({ type: 'od:workbench-dom-click', sectionId, heading, text });
  }, true);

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
