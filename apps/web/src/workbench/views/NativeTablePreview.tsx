import { FigSelect } from './FigSelect';
import type { FigElement, FigScreen } from '@open-design/contracts';
import { useLayoutEffect, useRef, type ReactNode, type CSSProperties } from 'react';

export interface TablePlayback {
  play: (field: FigElement)=>void;
  value: (field: FigElement)=>string;
  change: (field: FigElement,value: string)=>void;
  options: (field:FigElement)=>string[];
  page: {data:Record<string,string>[];total:number;pageSize:number;currentPage:number;pageCount:number;empty?:FigScreen};
}
type Box=Pick<FigElement,'x'|'y'|'width'|'height'>;
function area(f:Box,dy=0):CSSProperties{
  return {position:'absolute',top:f.y+dy,left:f.x,width:f.width,height:f.height,cursor:'pointer',
    border:0,padding:0,background:'transparent',color:'transparent',boxSizing:'border-box'};
}
function slot(n:FigElement){
  return String(n.hints?.slot??'');
}
function label(n:FigElement,value:string,dy=0){
  return <span aria-hidden="true" key={n.id+'-value'} style={{
    ...area(n,dy),display:'flex',alignItems:'center',pointerEvents:'none',overflow:'hidden',whiteSpace:'nowrap',
    color:n.color,fontSize:n.fontSize,fontWeight:n.fontWeight,fontFamily:'Nunito, "Noto Sans SC", sans-serif'
  }}>{value}</span>;
}

// Match filtered rows to their original FIG instances. The hit targets and the
// graphics move together, even if the author moved a column or swapped a cell.
// No table layout, header, icon, background or pager is recreated in HTML.
export function NativeTablePreview({element,fields,playback,children,emptyBody}:{
  element:FigElement;
  fields:FigElement[];
  playback:TablePlayback;
  children:ReactNode;
  emptyBody?:ReactNode;
}){
  const host=useRef<HTMLDivElement>(null);
  const page=playback.page;
  const rows=fields.filter(f=>f.rowIndex!==undefined);
  const rowIds=new Set(rows.map(r=>r.id));
  const count=rows.length;
  const step=rows[1]?rows[1].y-rows[0]!.y:(rows[0]?.height??0);
  const pagination=fields.find(f=>f.component==='dao-pagination');
  const body=emptyBody && !page.total && rows.length ? page.empty : undefined;
  const bodyTop=rows[0]?.y??0;
  const extra=element.hints?.resourceGrid?0:step*Math.max(0,page.data.length-count);
  const blanks=new Set<string>();
  const rendered:ReactNode[]=[];
  const used=new Set<number>();
  const role=element.hints?.resourceGrid?rows[0]?.dataset?.角色:undefined;
  const placedRows=role?page.data.filter(item=>item.角色===role):page.data;
  const recordTable = element.hints?.recordRole === 'table';
  const statusKey = recordTable && typeof element.hints?.statusIndex === 'number'
    ? 'field' + element.hints.statusIndex : '状态';
  const placements=(count?placedRows:[]).map((data,index)=>{
    const sameStatus = (f: FigElement) => f.dataset?.[statusKey] === data[statusKey];
    const matching = rows.findIndex((f, i) => !used.has(i) && sameStatus(f) && (recordTable
      ? f.dataset?.field0 === data.field0
      : f.dataset?.任务名称 === data.任务名称 && f.dataset?.资源名称 === data.资源名称));
    const status = rows.findIndex((f, i) => !used.has(i) && sameStatus(f));
    // Repeated statuses must reuse the corresponding authored marker.
    // Borrowing the next unused row could show a completed dot on a pending item.
    const source = matching >= 0 ? matching : status >= 0 ? status :
      recordTable && rows.some(sameStatus) ? -1 : rows.findIndex((_,i)=>!used.has(i));
    const row=rows[source]??rows.find(sameStatus)??rows[0]!;
    if(source>=0)used.add(source);
    const dy=(rows[index]?.y??(rows.at(-1)!.y+step*(index-count+1)))-row.y;
    const edits:string[]=[];
    for(const f of fields.filter(c=>c.parent===row.id)){
      const value=f.dataKey?data[f.dataKey]??'—':f.name;
      const id=f.id.replace(/\/(actions|cell)-\d+/, '/$1-'+index);
      const changed=f.dataKey&&value!==f.text;
      const clickable=!!(f.action||f.command||f.destination);
      if(changed)edits.push(slot(f));
      const style=area(f,dy);
      if(clickable)rendered.push(<button type="button" key={id} data-layer={id} aria-label={value}
        aria-haspopup={f.command==='actions' && !f.dataKey?'menu':undefined}
        style={style} onClick={()=>playback.play({...f,hints:{...f.hints,visibleIndex:role?page.data.indexOf(data):index}})}/>);
      else rendered.push(<span data-layer={id} key={id} role="img" aria-label={f.name+' '+value} style={{...style,pointerEvents:'none'}}/>);
      if(changed)rendered.push(label({...f,id},value,dy));
    }
    return {source:row,dy,edits,repeat:source<0};
  });
  for(const f of fields){
    if(rowIds.has(f.parent??'')||f.kind==='panel'||(body&&f.y>=bodyTop))continue;
    const dy=pagination&&f.y>=pagination.y?extra:0;
    const name=slot(f);
    if(f.kind==='text'){
      const number=name==='total'?page.total:name==='currentPage'?page.currentPage:page.pageCount;
      const value=f.text.replace(/\d+/,String(number));
      if(value!==f.text){blanks.add(name);rendered.push(label(f,value,dy))}
    }else if(f.kind==='button'){
      const disabled=f.command==='prevPage'?page.currentPage<=1:f.command==='nextPage'?page.currentPage>=page.pageCount:false;
      rendered.push(<button type="button" aria-label={f.name} disabled={disabled} data-layer={f.id} key={f.id}
        style={{...area(f,dy),cursor:disabled?'default':'pointer'}} onClick={()=>playback.play(f)}/>);
    }else if(f.kind==='select'){
      const value=playback.value(f);
      const editing=value!==f.text;
      if(editing)blanks.add(name);
      const choices=f.hints?.choicesFromRows&&f.dataKey?[...f.options??[],...playback.options(f)]:f.options??[];
      rendered.push(<FigSelect key={f.id} field={f} value={value} choices={choices}
        onChange={next=>playback.change(f,next)}
        style={{...area(f,dy),paddingLeft:10,fontSize:f.fontSize,fontWeight:f.fontWeight,color:editing?f.color:'transparent'}}/>);
    }else if(f.kind==='input'){
      const value=playback.value(f);
      if(value)blanks.add(name);
      rendered.push(<input key={f.id} data-layer={f.id} aria-label={f.name} type="search" value={value}
        onChange={e=>playback.change(f,e.target.value)}
        style={{...area(f),cursor:'text',fontSize:f.fontSize,color:element.color,fontWeight:f.fontWeight}}/>);
    }
  }
  useLayoutEffect(()=>{
    const shadow=host.current?.querySelector('[role=img]')?.shadowRoot;
    const svg=shadow?.querySelector('svg');
    if(!svg)return;
    const els=new Map(Array.from(svg.querySelectorAll<SVGElement>('[data-loom-slot]')).map(n=>[n.getAttribute('data-loom-slot')!,n]));
    const restore:(()=>void)[]=[];
    function hide(el:SVGElement|undefined|null){
      if(!el)return;
      const old=el.style.visibility;
      el.style.visibility='hidden';
      restore.push(()=>{el.style.visibility=old});
    }
    function move(el:SVGElement,dy:number){
      if(!dy)return;
      const before=el.getAttribute('transform');
      el.setAttribute('transform','translate(0 '+dy+') '+(before??''));
      restore.push(()=>before?el.setAttribute('transform',before):el.removeAttribute('transform'));
    }
    for (const name of blanks)hide(els.get(name));
    const footer=els.get('pagination');
    if(body)hide(footer);
    else if(footer)move(footer,extra);
    const originals=new Map(rows.map(r=>[r.id,els.get(slot(r))]));
    // Reuse another instance only for runtime rows beyond the designed
    // page. Clean clones up before the next update and on navigation.
    const copies=placements.map(({source,repeat})=>repeat?originals.get(source.id)?.cloneNode(true) as SVGElement:undefined);
    for(const row of rows)if(!used.has(row.rowIndex!))hide(originals.get(row.id));
    for(const [i,{source,dy,edits}]of placements.entries()){
      const copy=copies[i],node=copy??originals.get(source.id);
      if(!node)continue;
      if(copy){originals.get(source.id)?.after(copy);restore.push(()=>copy.remove())}
      move(node,dy);
      for(const key of edits)hide(node.querySelector<SVGElement>('[data-loom-slot="'+CSS.escape(key)+'"]'));
    }
    return ()=>{for(const fn of restore.reverse())fn()};
  });
  // The enclosing FIG frame centers ordinary controls. Keep the header
  // anchored when the body's height changes after a search or insertion.
  return <div ref={host} style={{position:'relative',alignSelf:'flex-start',maxWidth:'100%',overflowX:'auto',width:element.width,height:body?bodyTop+body.height:element.height+extra}}>
    {/* Keep the search field and the original header mounted while switching
        between the two FIG bodies. A paginator isn't present in the empty sample. */}
    <div style={body?{height:bodyTop,overflow:'hidden'}:undefined}>{children}</div>
    {body && <div style={{position:'absolute',left:0,top:bodyTop,width:body.width,height:body.height,background:body.background}}>
      {emptyBody}
    </div>}
    {rendered}
  </div>
}
