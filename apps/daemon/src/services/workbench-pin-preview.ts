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
  // The sandbox reports declarative DCE preview facts only. Resolve tags
  // and property types on the server. Never send field values or handlers.
  function describe(el, layer) {
    const nested=el.parentElement?.closest('[data-od-component]');
    const preview=el.closest('main[data-lib][data-component]');
    const example=preview&&el.dataset.dao&&el.dataset.dao==='dao-'+preview.dataset.component;
    const designKey=el.dataset.odComponent || (example?preview.dataset.lib+'/'+preview.dataset.component:'') ||
      (el.matches('a.name,button.name,.tbtn')?'core/text-button':el.matches('.aicon')?'core/action-icon':
       el.matches('.btn')?'core/button':el.matches('textarea.editor')?'extend/code-editor':
       el.matches('input.inp,textarea.ta')&&!nested?.matches('.search')?'core/input':'');
    if (!designKey) return;
    const field=el.matches('input,textarea,select,button')?el:el.querySelector('input,textarea,select,button');
    const cls=el.getAttribute('class')||'';
    const icon=el.querySelector('.dao-icon')?.className?.match?.(/icon-([a-z0-9-]+)/)?.[1];
    layer.designKey=designKey;
    layer.hints={
      tag:tag(el),heading:!!el.querySelector('h1,h2,.crumb-cur'),size:/--sm\b|--s\b/.test(cls)||layer.height<=24?'sm':'md',
      type:cls.match(/(?:btn--|^|\s)(primary|secondary|tertiary|danger|ghost)\b/)?.[1]||
        ({ok:'success',warn:'warning',err:'error',info:'info'})[cls.match(/state--(\w+)/)?.[1]]||
        (el.matches('.card')?(el.querySelector('.card-head--simple')?'simple':'standard'):field?.type),
      nativeType:el.type,disabled:!!field?.disabled||el.getAttribute('aria-disabled')==='true',
      tooltipContent:el.getAttribute('aria-label')||el.title,name:icon,
      color:cls.match(/\blt-([a-z-]+)/)?.[1],readonly:!!field?.readOnly,
      multiple:!!field?.multiple,clearable:el.matches('.is-clearable'),
      compact:el.matches('.compact'),closable:!!el.querySelector('.filter-remove'),
      selectable:!!el.querySelector('th input[type=checkbox]'),
      currentPage:Number(el.dataset.current),pageSize:parseInt(el.querySelector('select[name=page-size] option:checked')?.label,10),
      total:Number(el.querySelector('.pg-total')?.textContent.match(/\d+/)?.[0]),
      value:Number(el.getAttribute('aria-valuenow')??NaN),
      activeIndex:Array.from(el.querySelectorAll('.stp')).findIndex(n=>n.matches('.is-active,.active')),
      column:designKey==='extend/key-value-layout'?getComputedStyle(el).gridTemplateColumns.split(' ').length:undefined,
    };
  }
  function imageAsset(el){
    if(!el.complete||!el.src.startsWith('data:image/')||!el.naturalWidth)return;
    try{
      const c=document.createElement('canvas');
      c.width=256;c.height=Math.max(1,Math.min(256,Math.round(256*el.naturalHeight/el.naturalWidth)));
      c.getContext('2d').drawImage(el,0,0,c.width,c.height);
      return c.toDataURL().split(',')[1];
    }catch{return;}
  }
  function glyph(el) {
    const style=getComputedStyle(el,'::before');
    const content=style.content.slice(1,-1);
    if(!content||content.length>1)return;
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=64;
    const ctx=canvas.getContext('2d');
    if(!ctx)return;
    ctx.font='56px '+style.fontFamily;
    ctx.fillStyle=style.color;ctx.textAlign='center';ctx.textBaseline='middle';
    ctx.fillText(content,32,32);
    return canvas.toDataURL().split(',')[1];
  }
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
      // Key repeated records by business identity so filtering cannot transfer
      // an edit to the next visible record.
      if(el.matches('tr,[data-row]')){
        const name=el.querySelector('a.name,[data-id],a[href]');
        const ref=name?.dataset.id||name?.getAttribute('href')||name?.textContent;
        if(ref)path+='-'+ref;
      }
      const fontSize=px(style.fontSize,8,72);
      const fontWeight=px(style.fontWeight,100,900);
      const color=rgb(style.color);
      function add(kind,rect,text,name,suffix,target,owner) {
        const id=key(path+suffix);
        const layer={id,parent:owner,kind,name:name.slice(0,120),text:text.slice(0,4096),
          x:Math.round(rect.left+scrollX),y:Math.round(rect.top+scrollY),
          width:px(rect.width,1,16384),height:px(rect.height,1,16384),fontSize,fontWeight,color,
          radius:suffix?0:px(style.borderRadius,0,200),fill:suffix?'transparent':rgb(style.backgroundColor)};
        if(!suffix){
          describe(el,layer);
          if(el.matches('textarea'))layer.clip=true;
          if(style.boxShadow!=='none')layer.shadow=true;
          if(el.matches('img'))layer.iconPng=imageAsset(el);
          if(el.matches('i.dao-icon')){
            layer.iconPng=glyph(el);
          }
          if(style.overflow==='hidden'||style.overflow==='clip'||style.overflowX==='auto')layer.clip=true;
          if(parseFloat(style.borderTopWidth)>0 && style.borderTopStyle==='solid'){
            layer.borderWidth=px(style.borderTopWidth,1,16);
            layer.border=rgb(style.borderTopColor);
          }
        }
        elements.push(layer);
        bindings.set(id,{el,target,layer});
        return id;
      }
      const control=el.childElementCount&&tag(el)!=='select'?'':el.matches('button,a.btn,a.name,a.tbtn,[role=button]')?'button':el.matches('input,textarea')?'input':el.matches('select')?'select':'';
      // Code previews use authored markup only. Do not capture the
      // current value, which can contain unsaved input.
      const code=el.matches('[data-od-component="extend/code-editor"] textarea');
      const label=code?el.textContent.slice(0,4096):control==='input'?el.placeholder||'':control==='select'?el.selectedOptions[0]?.text||'':control?el.innerText.trim():'';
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
  // Read all design properties from the FIG scene. The original DOM supplies
  // interaction handlers and live state. Avoid touching matching layout values
  // (forcing them inline would break flex, hover and native focus behavior).
  const originalText=new Map();
  let currentScene=[];
  let observer;
  function project(changes, refreshed=false) {
    if(!refreshed)currentScene=changes;
    const screen=currentScene[0]?.screen;
    if(screen&&decodeURIComponent(location.pathname.split('/').pop())!==screen.file.split('/').pop())return;
    const resize=!refreshed&&(!screen||screen.width===innerWidth);
    if (!bindings.size) capture();
    if(!originalText.size)for(const [id,b] of bindings)originalText.set(id,b.layer.text);
    const offsets=new Map();
    for(const change of changes){
      const b=bindings.get(change.id);
      if(!b || !b.el.isConnected) continue;
      const a=change.attributes, el=b.el, initial=b.layer;
      const dx=(a.x??initial.x)-initial.x, dy=(a.y??initial.y)-initial.y;
      const [px,py]=offsets.get(change.parent)||[0,0];
      offsets.set(change.id,[dx,dy]);
      if(originalText.get(change.id)===initial.text&&a.text!==undefined&&a.text!==initial.text){
        if(b.target.nodeType===3)b.target.textContent=a.text;
        else if(el.matches('[data-od-component="extend/code-editor"] textarea')){
          if(el.defaultValue===initial.text)el.defaultValue=a.text;
        }else if(initial.kind==='input')el.placeholder=a.text;
        else if(initial.kind==='select'&&el.selectedOptions[0])el.selectedOptions[0].text=a.text;
        else if(initial.kind==='button'){
          const text=Array.from(el.childNodes).find(n=>n.nodeType===3&&n.textContent.trim());
          if(text)text.textContent=a.text;
          else if(el.children.length===1&&!el.children[0].children.length)el.children[0].textContent=a.text;
        }
      }
      for(const [field,css] of Object.entries({fill:'background-color',color:'color',radius:'border-radius',width:'width',height:'height',fontSize:'font-size',fontWeight:'font-weight',border:'border-color',borderWidth:'border-width'})){
        const v=a[field];
        if(!resize&&(field==='width'||field==='height'))continue;
        if(v!==undefined&&v!==initial[field])el.style.setProperty(css,typeof v==='number'&&field!=='fontWeight'?v+'px':String(v),'important');
      }
      if(resize&&(dx!==px||dy!==py))el.style.translate=(dx-px)+'px '+(dy-py)+'px';
    }
    if(!observer){
      observer=new MutationObserver(()=>{
        if(!Array.from(bindings.values()).some(b=>!b.target.isConnected))return;
        const old=new Map(bindings);
        capture();
        for(const [id,b] of bindings)if(old.get(id)?.target===b.target)bindings.set(id,old.get(id));
        // Re-rendered content can be an interaction result (a new state,
        // a paged row, or a changed selection). Keep that state intact.
        project(currentScene.filter(c=>old.get(c.id)?.target!==bindings.get(c.id)?.target),true);
      });
      observer.observe(document.body,{subtree:true,childList:true});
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
