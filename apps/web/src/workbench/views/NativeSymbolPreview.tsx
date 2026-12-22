import { applyChoiceState } from './FigChoiceState';
import { FigSelect } from './FigSelect';
import type { FigElement, FigNavigationLink, FigSymbolControl } from '@open-design/contracts';

import { NativeTablePreview, type TablePlayback } from './NativeTablePreview';
import DOMPurify from 'dompurify';
import { useLayoutEffect, useState, useRef, type CSSProperties } from 'react';

// Each native SVG keeps its own clip-path IDs and inherits same-origin fonts.
// Accept only static vector geometry and text. The host owns every event.
type PlaybackFields = TablePlayback & {
  errors?: Record<string, string> | undefined;
  insideDialog?: boolean;
  states?: Record<string,string|{svg:string,from:string}>|undefined;
  // Apply native instance state to a sanitized, detached SVG. This hook
  // belongs to the player, never to the downloaded document.
  prepare?: ((fragment:DocumentFragment)=>void) | undefined;
  label?: (field:FigElement)=>string;
  value: (field:FigElement)=>string;
  change: (field:FigElement, value:string)=>void;
  locked: (field:FigElement)=>boolean;
  visible: (field:FigElement)=>boolean;
  pressed: (field:FigElement)=>boolean | undefined;
};

// CanvasKit renders in the frame's float32 coordinate space, whereas each
// SVG has a local viewport. Restore the same vertical precision on tall
// frames. Only the exported 16.16 glyphs are affected, never the FIG or
// authored shape paths. Collect matrices before making any DOM changes.
function alignGlyphs(svg: SVGSVGElement, top: number) {
  // Starting at 1024px the frame's coordinate step spans eight of
  // the exported outline's units. Preserve the local paths above it.
  const boundary = 1024;
  if (top+svg.viewBox.baseVal.height<=boundary) return;
  const paths = Array.from(svg.querySelectorAll<SVGPathElement>('title ~ path[transform$="scale(0.0000152587890625 -0.0000152587890625)"]'));
  const origins=paths.map(path=>{
    const m=path.getCTM();
    return m && m.b===0 && m.c===0 && Math.abs(m.d*65536+1)<1e-6 ? {y:top + m.f,scale:-1/65536} : null;
  });
  paths.forEach((path,index)=>{
    const origin=origins[index];
    if(origin==null || Math.abs(origin.y)<boundary) return;
    const data=path.getAttribute('d');
    if(!data || !/^[MLQCZ 0-9-]+$/.test(data))return;
    let x=true;
    const rounded=data.replace(/-?\d+/g,v=>{
      x=!x;
      if(!x)return v;
      return String(Math.round((Math.fround(origin.y+Number(v)*origin.scale)-origin.y)/origin.scale));
    });
    if(data!==rounded)path.setAttribute('d',rounded);
  });
}
// Chromium composes each inline glyph translation with the table's scroll
// origin in float32. Express its origin and outline in the same 16.16 grid
// before compositing. Keep each path, fill and slot node independently editable.
function alignTableGlyphs(svg:SVGSVGElement){
 for(const path of svg.querySelectorAll<SVGPathElement>('title ~ path[transform]')){
   const matrix=path.transform.baseVal.consolidate()?.matrix;
   const units=65536;
   if(!matrix || matrix.b||matrix.c||Math.abs(matrix.a*units-1)>1e-6||matrix.d!==-matrix.a)continue;
   const data=path.getAttribute('d');
   if(!data || !/^[MLQCZ 0-9-]+$/.test(data))continue;
   let vertical=false;
   const moved=data.replace(/-?\d+/g,v=>{
       const origin=vertical?matrix.f:matrix.e;
       const offset=(vertical?matrix.d:matrix.a)*Number(v);
       vertical=!vertical;
       return String(Math.round((origin+offset)*units));
   });
   path.setAttribute('d',moved);
   path.setAttribute('transform','scale('+1/units+')');
 }
}

function alignCardGrid(svg:SVGSVGElement,depth:number,top:number){
  // Render independent cards in their own compositing layer. Never split
  // fractional cards or inner shadow subtrees at compositor tile boundaries.
  const cards=Array.from(svg.querySelectorAll<SVGGElement>(':scope'+' > g'.repeat(depth)));
  for(const el of cards){
    if(depth>=4?(!Number.isInteger(el.getCTM()?.e??NaN)||!el.querySelector('title')):el.querySelector('g[filter]'))continue;
    el.style.willChange='transform';
  }
  const glyphs=Array.from(svg.querySelectorAll<SVGPathElement>('title ~ path[transform]')).map(path=>({path,m:path.getCTM(),l:path.transform.baseVal.consolidate()?.matrix}));
  const units=65536;
  for(const {path,m,l} of glyphs){
     if(!m||!l||m.b||m.c||l.d!==-l.a||l.a>1/8192)continue;
     const d=path.getAttribute('d');
     if(!d||!/^[MLQCZ 0-9-]+$/.test(d))continue;
     let vertical=false;
     const moved=d.replace(/-?\d+/g,n=>{
        const a=vertical?m.d:m.a,b=vertical?(m.f+top):m.e,origin=vertical?l.f:l.e;
        vertical=!vertical;
        return String(Math.round((Math.fround(b+Number(n)*a)-b+origin)*units));
     });
     path.setAttribute('d',moved);
     path.setAttribute('transform','scale('+1/units+')');
  }
}

export function symbolFragment(svg:string){
    // OpenPencil writes a single CSS declaration for an alpha mask. Keep
    // the presentation attribute without allowing general inline styles.
    const fragment = DOMPurify.sanitize(svg.replaceAll('style="mask-type:alpha"', 'mask-type="alpha"'), {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: [
        'svg',
        'title',
        'defs','image','pattern','linearGradient','radialGradient','stop',
        'filter',
        'feFlood',
        'feGaussianBlur',
        'feOffset',
        'feComposite',
        'feComponentTransfer', 'feColorMatrix',
        'feFuncA',
        'feBlend',
        'clipPath',
        'mask',
        'g',
        'path',
        'rect',
        'circle',
        'ellipse',
        'line',
        'polygon',
        'polyline',
        'text',
        'tspan',
      ],
      ALLOWED_ATTR: [
        'id',
        'data-loom-slot',
        'viewBox','href','patternUnits','preserveAspectRatio',
        'width',
        'height',
        'x',
        'y',
        'x1',
        'y1',
        'x2',
        'y2',
        'cx',
        'cy',
        'r',
        'rx',
        'ry',
        'points',
        'transform',
        'd',
        'opacity',
        'clip-path',
        'mask',
        'maskUnits',
        'maskContentUnits',
        'mask-type',
        'fill',
        'fill-opacity','gradientTransform','gradientUnits','stop-color','stop-opacity','offset','fx','fy',
        'fill-rule',
        'stroke',
        'stroke-width',
        'stroke-opacity',
        'stroke-linecap',
        'stroke-linejoin',
        'stroke-dasharray',
        'text-anchor',
        'text-rendering',
        'font-family',
        'font-size',
        'font-style',
        'font-weight',
        'letter-spacing',
        'xml:space',
        'filter',
        'filterUnits',
        'in',
        'in2',
        'result',
        'color-interpolation-filters',
        'flood-color',
        'flood-opacity',
        'dx',
        'dy',
        'stdDeviation',
        'type',
        'slope','values','tableValues',
        'intercept',
        'mode',
        'operator',
      ],
    });
    for (const n of fragment.querySelectorAll('*')) {
      // Only self-contained PNG fills from the FIG are allowed. An
      // external URL must never be requested from a shared prototype.
      const href=n.getAttribute('href');
      if(href!==null && (n.localName!=='image'||n.parentElement?.localName!=='pattern'||!/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(href)))n.removeAttribute('href');
      for (const k of ['fill', 'stroke', 'clip-path', 'mask', 'filter', 'flood-color','stop-color']) {
        const value = n.getAttribute(k);
        if (value && !/^(?:none|#[a-f0-9]{3,8}|url\(#[a-z0-9_-]+\))$/i.test(value)) n.removeAttribute(k);
      }
    }
  return fragment;
}

function NativeDrawing({ prepare,states,grid,grouped,svg, name, editing, expanded, top, gutter }: { prepare:PlaybackFields['prepare'];states:Record<string,string|{svg:string,from:string}>|undefined;grid:number;grouped?:boolean; gutter:boolean|number; top:number; svg: string; name: string; editing:string;expanded:boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const fragment = symbolFragment(svg);
    // Reuse the selected record's original nested instance. Only move its
    // contents. The destination owns the transform and remains editable.
    if(states){
      const variants = new Map<string,DocumentFragment>();
      for(const [slot,asset] of Object.entries(states)){
        const source=typeof asset==='string'?asset:asset.svg;
        const origin=typeof asset==='string'?slot:asset.from;
        if(!/^[a-z0-9_-]+$/.test(origin)||!/^[a-z0-9_-]+$/.test(slot))continue;
        if(!source)continue;
        if(!variants.has(source))variants.set(source,symbolFragment(source));
        const selector='[data-loom-slot="'+slot+'"]';
        const from=variants.get(source)?.querySelector('[data-loom-slot="'+origin+'"]');
        const to=fragment.querySelector(selector);
        if(from&&to){
          to.replaceChildren(...Array.from(from.childNodes,child=>child.cloneNode(true)));
          // A complete 20px tag occupies the row, unlike a centred 10px dot.
          if(origin==='status-tag')to.removeAttribute('transform');
        }
      }
    }
    prepare?.(fragment);
    // An unclipped Sketch group can cast a shadow outside its layout box.
    // Isolate filtered SVG groups so clip tiles do not split text paths.
    const drawing=fragment.querySelector('svg');
    if (drawing && !drawing.querySelector(':scope > g[clip-path]')) {
      drawing.style.overflow = 'visible';
      for (const group of drawing.querySelectorAll<SVGElement>('g[filter]')) {
        // Isolate path panels and plain rectangles. A separate compositor
        // layer for a rounded card shifts the origin of glyphs above it.
        if (group.querySelector(':scope > rect:not([rx]),:scope > path:not([fill-opacity])')) group.style.willChange = 'transform';
        // In a joined field the coloured track and the shadowed thumb
        // form one switch. Keep both on the same layer when a long form
        // crosses a compositor tile boundary.
        if(gutter&&group.querySelector(':scope > ellipse')&&group.parentElement?.querySelector(':scope > rect[rx]')){
          group.parentElement.style.willChange='transform';
        }
      }
    }
    if (drawing && gutter && drawing.querySelector('g[filter] > path[fill-rule]')) {
      // A popover above several cards crosses Chromium compositor tiles.
      // Composite that vector group in one pass at its authored origin.
      const ns='http://www.w3.org/2000/svg';
      const wrapper=document.createElementNS(ns,'g');
      const pass=document.createElementNS(ns,'filter');
      const offset=document.createElementNS(ns,'feOffset');
      pass.id='loom-vector-layer';
      pass.setAttribute('color-interpolation-filters','sRGB');
      pass.setAttribute('filterUnits','userSpaceOnUse');
      const view=drawing.viewBox.baseVal;
      pass.setAttribute('x',String(view.x-12));
      pass.setAttribute('y',String(view.y-12));
      pass.setAttribute('width',String(view.width+24));
      pass.setAttribute('height',String(view.height+24));
      pass.append(offset);
      for(const child of Array.from(drawing.children))if(child.localName!=='defs')wrapper.append(child);
      wrapper.setAttribute('filter','url(#'+pass.id+')');
      drawing.append(pass,wrapper);
    }
    root.replaceChildren(fragment);
    if(drawing&&grid)alignCardGrid(drawing,grid,Math.round(top));else if (drawing && grouped)alignTableGlyphs(drawing);else if(drawing)alignGlyphs(drawing,Math.round(top));
    return () => root.replaceChildren();
  }, [svg,top,grouped,gutter,grid,states,prepare]);
  // The FIG stays authoritative. While a user edits a value, hand just
  // that text slot to the live control. Never replace a field background,
  // label, border, tag, menu or any other part of the original component.
  useLayoutEffect(()=>{
    for(const el of host.current?.shadowRoot?.querySelectorAll<SVGElement>('[data-loom-slot]')??[]){
      const slot=el.getAttribute('data-loom-slot')??'';
      const active = slot==='options' ? !expanded : editing.split(' ').includes(slot);
      el.style.visibility=active?'hidden':'';
    }
  },[svg,editing,expanded,top,grouped,gutter,grid,states,prepare]);
  // Keep the stroke clip gutter for joined fields and reserve the full
  // shadow extent for forms with floating panels.
  const pad = !gutter&&grid!==6?0:svg.includes('_bounds" maskUnits=') ? 2 : typeof gutter==='number' ? gutter : 12;
  // The negative margin keeps their layout origin unchanged.
  // Give a symbol its own compositor origin. A long step strip straddles
  // Chromium's page tiles, which can split the AA edge of a status circle.
  return <div role="img" aria-label={name} ref={host} style={{transform:'translateZ(0)',lineHeight:0,...(pad?{padding:pad,margin:-pad}:{})}} />;
}

export function NativeSymbolPreview({
  element,
  onAction,
  actionDisabled,
  playback,
}: {
  element: FigElement;
  playback?: PlaybackFields | undefined;
  actionDisabled?: ((command: FigNavigationLink['command'], action: FigSymbolControl['action']) => boolean) | undefined;
  onAction?: (action: FigSymbolControl['action'], link?: FigNavigationLink) => void;
}) {
  const [focus,setFocus]=useState('');
  const [hover, setHover] = useState<string>();
  const [expanded,expand]=useState(true);
  const preview = element.nativePreview;
  if (!preview) return null;
  // CSS snaps absolute boxes to device pixels. Keep fractional origins
  // in the SVG viewport so that Skia rasterizes the same placed paths.
  const dx=Math.round(element.x)-element.x,dy=Math.round(element.y)-element.y;
  const svg=dx||dy?preview.svg.replace('viewBox="0 0 ', 'viewBox="'+dx+' '+dy+' '):preview.svg;
  const { total, pageSize, currentPage } = element.props ?? {};
  const names = { previous: '上一页', next: '下一页', size: '每页条数', navigate: '导航', activate: element.action==='submit' && element.text || element.name };
  const fields=preview.fields??[];
  const grid=preview.columns?.length && fields.some(f=>f.rowIndex!==undefined);
  const empty=grid && element.hints?.recordRole==='table'
    ? playback?.page.empty?.elements.find(f=>f.hints?.recordRole==='empty') : undefined;
  if((grid||element.hints?.collection&&(element.component==='dao-toolbar'||element.component==='dao-pagination'))&&playback)return <NativeTablePreview element={element} fields={fields} playback={playback}
    emptyBody={empty?.nativePreview && <div role="status" aria-label={empty.text} data-layer={empty.id}
      style={{position:'absolute',left:empty.x,top:empty.y,width:empty.width,height:empty.height}}>
      <NativeDrawing prepare={undefined} states={undefined} grid={0} gutter={false} top={empty.y}
        svg={empty.nativePreview.svg} name={empty.text} editing="" expanded/>
    </div>}>
    <NativeDrawing prepare={playback?.prepare} states={playback?.states} grid={Number(element.hints?.cardGrid??0)} grouped={!!element.hints?.resourceGrid} gutter={element.hints?.interactionDialog ? 24 : (!element.hints?.cardGrid && element.designKey==='core/form' && !!element.hints?.section)} top={element.y} svg={svg} name={element.name} editing="" expanded/>
  </NativeTablePreview>;
  const statusTag=(field:FigElement)=>{
    const name=field.dataKey??field.name;
    const asset=name==='资源状态'?playback?.states?.['resource-icon']:name==='同步状态'?playback?.states?.['sync-icon']:undefined;
    return typeof asset==='object'&&asset.from==='status-tag';
  };
  const active=(field:FigElement)=> {
    if(!playback)return false;
    if(field.kind==='button'||field.kind==='panel')return false;
    const value=playback.value(field);
    if(field.kind==='text'){
      if(field.hints?.serviceData&&((field.name==='推理模式'&&playback.states?.['mode-tag'])||(field.name==='编排框架'&&playback.states?.['framework-tag'])))return false;
      return statusTag(field)||field.hints?.replaceText===true||value!==field.text;
    }
    if(field.kind==='select')return value!==(field.initialValue??field.text);
    if(field.hints?.inset!==undefined) return focus===field.id || value!==(field.hints.scaleRole?field.text:(field.initialValue??field.text));
    return focus===field.id || (field.dataKey==='YAML'?value!==field.text:!!value);
  }
  const radio = playback && fields.some(field=>field.hints?.nativeRadio);
  const unavailable = playback && fields.some(f => f.command === 'changeStatus' && playback.locked(f));
  const prepare = radio || unavailable ? (fragment: DocumentFragment) => {
    playback.prepare?.(fragment);
    if (radio) applyChoiceState(fragment, fields, playback.pressed);
    if (unavailable) fragment.querySelector('[data-loom-slot="trigger"]')?.setAttribute('opacity', '0.45');
  } : playback?.prepare;
  const editing=fields.filter(f=>active(f)||(playback&&!playback.visible(f)) ||
    (f.hints?.templateTip && hover!==undefined && f.hints.templateTip!==hover)).map(f=>String(f.hints?.slot)).join(' ');
  const controls = !onAction ? [] : preview.controls.length
    ? preview.controls
    : [{ action: 'activate' as const, x: 0, y: 0, width: element.width, height: element.height, disabled:false, selected:false, link:undefined }];
  return (
    <div role={!playback?.insideDialog&&element.hints?.dialog&&element.id.endsWith('/dialog')?'dialog':undefined} style={{ position: 'relative', display: element.hints?.interactionDialog ? 'flow-root' : undefined, width: element.width, height: element.height }}>
      <NativeDrawing prepare={prepare} states={playback?.states} grid={Number(element.hints?.cardGrid??0)} grouped={!!element.hints?.resourceGrid} gutter={element.hints?.interactionDialog ? 24 : (!element.hints?.cardGrid && element.designKey==='core/form' && !!element.hints?.section)} top={element.y} svg={svg} name={element.name} editing={editing} expanded={expanded} />
      {playback && fields.map(field=>{
        if(!playback.visible(field)||field.kind==='panel'||statusTag(field))return null;
        const slot=String(field.hints?.slot);
        const invalid = playback.errors?.[field.id]
          ? { 'aria-invalid': true, 'aria-describedby': field.id + '-error' } as const
          : undefined;
        const value=playback.value(field);
        const locked=playback.locked(field);
        if (locked && typeof field.hints?.monitorIndex === 'number') return null;
        const area:CSSProperties={
          position:'absolute', top:field.y,left:field.x, width:field.width,height:field.height,
          minHeight:0,padding:0,paddingLeft:Number(field.hints?.inset??0),border:0,margin:0,boxSizing:'border-box',
          fontFamily:'Nunito, "Noto Sans SC", sans-serif',fontSize:field.fontSize,
          lineHeight:'20px',color:active(field)?field.color:'transparent',
          background:'transparent',resize:'none',whiteSpace:'pre',textAlign:field.hints?.alignRight?'right':'left',fontWeight:field.fontWeight,
          userSelect:'text',touchAction:'auto',
        };
        if(field.hints?.yamlPreview){
          return active(field)?<pre key={field.id} aria-label="当前配置" style={{...area,display:'block',overflow:'auto',padding:12,fontFamily:'monospace',fontSize:12,background:'var(--fig-console)',color:element.fill==='transparent'?'var(--fig-paper)':element.color,userSelect:'text',lineHeight:'18px'}}>{value}</pre>:null;
        }
        if(field.kind==='text'&&field.hints?.repeat==='cell'&&field.name==='content')return <span key={field.id} title={value} style={{...area,display:'flex',alignItems:'center',pointerEvents:'none'}}><span style={{display:'-webkit-box',WebkitLineClamp:2,WebkitBoxOrient:'vertical',lineHeight:'17px',whiteSpace:'normal',overflow:'hidden'}}>{value}</span></span>;
        if(field.kind==='text')return active(field)?<span key={field.id} title={value} style={{...area,display:'block',lineHeight:slot==='retry-instruction'?'20px':field.height+'px',textOverflow:'ellipsis',whiteSpace:'nowrap',pointerEvents:'none',overflow:field.name==='角色'?'visible':'hidden'}}>{value}</span>:null;
        if(field.kind==='button'){
          const pressed=playback.pressed(field);
          const label=playback.label?.(field)??field.name;
          const originalState=!!field.hints?.nativeRadio||!!field.hints?.hydraTemplate||slot==='expand'||typeof field.hints?.resource==='number'||typeof field.hints?.option==='number'||slot==='split'||slot==='inline';
          return <button type="button" data-layer={field.id} key={field.id}
            {...(field.hints?.hydraTemplate ? {
              onPointerEnter:()=>setHover(slot), onPointerLeave:()=>setHover(''),
              onFocus:()=>setHover(slot),onBlur:()=>setHover(''),
            } : {})}
            disabled={locked} aria-pressed={slot==='expand'?undefined:pressed} aria-expanded={slot==='expand'?pressed:undefined} aria-haspopup={field.command==='actions'?'menu':undefined} aria-label={label}
            title={locked && field.command === 'changeStatus' ? '当前状态不支持此操作' : originalState ? label : undefined}
            style={{...area,cursor:locked?'not-allowed':'pointer',outline:pressed&&!originalState&&!field.caseName&&!field.hints?.healthCheck&&!field.choice?.selected?'2px solid var(--fig-field-accent)':undefined,outlineOffset:-2}}
            onClick={()=>playback.play(field)}/>
        }
        if(field.kind==='select'){
          const opts=field.hints?.availableOnly || field.hints?.presetFilter ? playback.options(field) : field.options??[];
          if(field.hints?.menuX===undefined){
            return <FigSelect key={field.id} field={field} value={value} disabled={locked} choices={opts} validation={invalid}
              style={{...area,cursor:locked?'not-allowed':'pointer'}} onChange={next=>playback.change(field,next)} />;
          }
          const pick=(v:string)=>{if(!locked)playback.change(field,v);expand(false)};
          return <div data-layer={field.id} key={field.id} onBlur={ev=>{if(!ev.currentTarget.contains(ev.relatedTarget))expand(false)}} onKeyDown={ev=>{if(ev.key==='Escape')expand(false)}}>
            <button type="button" aria-label={field.name} disabled={locked} aria-expanded={expanded} aria-haspopup="listbox" onClick={()=>expand(!expanded)}
              style={{...area,justifyContent:'flex-start',paddingLeft:18,color:active(field)?'var(--fig-field-accent)':'transparent',fontWeight:600}}>{value}</button>
            {expanded&&<div role="listbox" aria-label={field.name} style={{position:'absolute',left:Number(field.hints?.menuX),top:Number(field.hints?.menuY),width:Number(field.hints?.menuWidth),height:Number(field.hints?.menuHeight),paddingBlock:5,boxSizing:'border-box'}}>
              {opts.map(option=><button type="button" role="option" disabled={locked} aria-label={option} key={option} aria-selected={value===option} onClick={()=>pick(option)}
               style={{display:'block',background:'transparent',color:'transparent',padding:0,height:100/opts.length+'%',width:'100%'}}/>)}
            </div>}
          </div>
        }
        const props={...invalid,...(field.hints?.type==='number'?{inputMode:'numeric' as const}:{}),style:slot==='yaml'?{...area,fontFamily:'monospace',overflow:'auto'}:area,value,readOnly:locked,'aria-label':field.name,'aria-required':field.required,onFocus:()=>{setFocus(field.id);expand(false)},onBlur:()=>setFocus('')};
        return <div key={field.id} data-layer={field.id}>
          {slot==='yaml'||slot==='description'?<textarea {...props} spellCheck={false} onChange={e=>playback.change(field,e.target.value)}/>:<input {...props} onChange={e=>playback.change(field,e.target.value)}/>}
        </div>
      })}
      {playback?.errors && fields.map((field) => {
        const error = playback.errors?.[field.id];
        return error && <span key={field.id} id={field.id + '-error'} role="alert"
          style={{ position: 'absolute', left: field.x, top: field.y + field.height, width: field.width,
            lineHeight: '18px', fontSize: 12, color: 'var(--fig-danger, #d93026)', pointerEvents: 'none' }}>{error}</span>;
      })}
      {controls.map(({ action, x, y, width, height, link, disabled, selected },i) => (
        <button
          key={action+'-'+i}
          type="button"
          aria-label={link?.label??names[action]}
          aria-current={selected?'page':undefined} aria-haspopup={link?.command==='actions'?'menu':undefined}
          disabled={
            disabled || actionDisabled?.(link?.command, action) || (action === 'previous' && Number(currentPage) <= 1) ||
            (action === 'next' && Number(currentPage) * Number(pageSize) >= Number(total))
          }
          style={{
            position: 'absolute',
            left: x,
            top: y,
            width,
            height,
            padding: 0,
            border: 0,
            background: 'transparent',
          }}
          onClick={() => link?onAction?.(action,link):onAction?.(action)}
        />
      ))}
    </div>
  );
}
