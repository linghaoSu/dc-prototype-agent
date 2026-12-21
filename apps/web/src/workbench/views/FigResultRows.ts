import type { FigElement } from '@open-design/contracts';

export interface TestResult {
  code: string;
  group: string;
  name: string;
  state: string;
  result: string;
  description: string;
  content: string;
}

// A result set can have more (or fewer) rows than the sample in the
// artboard. Repeat the original row instance and let the existing text
// bindings handle changes. The SVG stays inert until NativeDrawing
// sanitizes it. No markup comes from task names or other user input.
export function projectResults(
  source: FigElement,
  results: TestResult[],
  row: Record<string, string>,
): { element: FigElement; delta: number } {
  const unchanged={element:source,delta:0};
  const report=source.hints?.section==='ReportContent';
  const preview=source.nativePreview;
  const layout=preview?.fields;
  if(!preview?.svg || !layout || typeof DOMParser==='undefined')return unchanged;
  const doc=new DOMParser().parseFromString(preview.svg,'image/svg+xml');
  const root=doc.documentElement;
  const slots=new Map<string,Element>();
  for(const node of Array.from(root.querySelectorAll('[data-loom-slot]'))){
    const key=node.getAttribute('data-loom-slot')!;
    if(!slots.has(key))slots.set(key,node);
  }
  const get=(field:FigElement)=>slots.get(String(field.hints?.slot));
  const fields=layout.filter(f=>!f.hints?.repeat);
  const tables=layout.filter(f=>f.hints?.repeat==='table').sort((a,b)=>a.y-b.y);
  let delta=0;
  for(const [i,table] of tables.entries()){
    const group=get(table);
    const members=layout.filter(f=>f.hints?.resultList===table.name);
    const rows=members.filter(f=>f.hints?.repeat==='row').sort((a,b)=>a.y-b.y);
    const cells=members.filter(f=>f.hints?.repeat==='cell');
    const count=members.find(f=>f.hints?.repeat==='count');
    const first=rows[0], last=rows.at(-1);
    const item=first&&get(first);
    const bg=slots.get('grid-bg-'+i);
    const shape=bg?.querySelector('path');
    if(!group||!item||!first||!last||!count||(!report&&(!bg||!shape)))return unchanged;
    const data=results.filter(t=>t.group===table.name);
    const end=last.y+last.height;
    const change=first.y+data.length*first.height-end;
    if(delta)group.setAttribute('transform','translate(0 '+delta+') '+(group.getAttribute('transform')??''));
    const number='('+data.length+(data.length>=10?'项)':' 项)');
    fields.push({...count,y:count.y+delta,hints:{...count.hints,liveText:number}});
    // The white table surface has rounded top corners and two bottom
    // vertices. Move only the lower edge, keeping its radius and shadow.
    if(change&&shape&&bg){
      const outline=shape.getAttribute('d')??'';
      const bottom=Number(table.hints?.surfaceHeight);
      const path=outline.replace(/(L[.\d-]+ )([.\d-]+)/g,(s,x,y)=>Math.abs(Number(y)-bottom)<0.01?x+String(Number(y)+change):s);
      if(path===outline)return unchanged;
      shape.setAttribute('d',path);
      const id=bg.getAttribute('filter')?.match(/^url\(#([\w-]+)\)$/)?.[1];
      const filter=id&&doc.getElementById(id);
      if(filter)filter.setAttribute('height',String(Number(filter.getAttribute('height'))+change));
    }
    for(const [j,result] of data.entries()){
      const clone=item.cloneNode(true) as Element;
      const move=j*first.height;
      if(move)clone.setAttribute('transform','translate(0 '+move+') '+(clone.getAttribute('transform')??''));
      const suffix='-live-'+j;
      clone.setAttribute('data-loom-slot',String(first.hints?.slot)+suffix);
      for(const n of Array.from(clone.querySelectorAll('[data-loom-slot]'))){
        n.setAttribute('data-loom-slot',n.getAttribute('data-loom-slot')+suffix);
      }
      const values:Record<string,string>=report?
        {...result,code:result.code||'—',content:result.name,description:result.description+' · '+result.content}:
        {...result};
      for(const cell of cells){
        const liveText=values[cell.name]??'';
        const center=cell.name==='name'&&!values.code;
        const textColor=(cell.name==='state'||cell.name==='result')&&liveText!==cell.text?cells.find(c=>c.name==='content')?.color:undefined;
        fields.push({...cell,...(textColor?{color:textColor}:{}),id:cell.id+suffix,y:(center?first.y+(first.height-cell.height)/2:cell.y)+delta+move,
          hints:{...cell.hints,slot:String(cell.hints?.slot)+suffix,liveText,
            replaceText:center||cell.name==='description'||cell.name==='content'}});
      }
      group.insertBefore(clone,item);
    }
    for(const field of rows)get(field)?.remove();
    // Keep status artwork only when its original meaning still applies.
    if(!data.length||!data.every(r=>r.result==='通过'))slots.get('result-icon-'+i)?.remove();
    delta+=change;
  }
  for(const key of ['warning-badge','skip-badge','skip-count'])slots.get(key)?.remove();
  if(row.状态!=='已完成')slots.get('task-state-icon')?.remove();
  if(row.测试结果!=='部分通过')slots.get('task-result-icon')?.remove();
  // In Sketch the report group is shorter than its visible descendants.
  // Its full ink extent, not its 281 px group frame, determines scroll size.
  const height=Math.max(source.height,...tables.map(t=>t.y+t.height))+delta;
  root.setAttribute('height',String(height));
  root.setAttribute('viewBox',[0,0,source.width,height].join(' '));
  return {element:{...source,height,nativePreview:{...preview,fields,svg:new XMLSerializer().serializeToString(root)}},delta};
}
