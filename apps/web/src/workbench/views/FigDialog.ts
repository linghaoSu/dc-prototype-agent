import type { FigElement } from '@open-design/contracts';

// Move the original footer and its own hit areas together. The backdrop
// and shadow stretch vertically; all glyphs, radii and icons stay at 1x.
export function fitDialogLayer(layer:FigElement,delta:number):FigElement {
  const dialog=layer.hints?.section==='ReportDialog'||layer.hints?.section==='ScaleSimple';
  const preview=layer.nativePreview;
  if(!delta||!preview?.svg||(!dialog&&layer.hints?.section!=='ReportBackdrop'))return layer;
  const doc=new DOMParser().parseFromString(preview.svg,'image/svg+xml');
  const root=doc.documentElement;
  const back=dialog?root.querySelector('[data-loom-slot="dialog-back"]'):root;
  const box=back?.querySelector('rect');
  const footer=root.querySelector('[data-loom-slot="dialog-footer"]');
  if(!box||(dialog&&!footer))return layer;
  const height=layer.height+delta;
  box.setAttribute('height',String(height));
  for(const filter of Array.from(root.querySelectorAll('filter'))){
    const h=Number(filter.getAttribute('height'));
    if(h>=layer.height)filter.setAttribute('height',String(h+delta));
  }
  if(footer)footer.setAttribute('transform','translate(0 '+delta+') '+(footer.getAttribute('transform')??''));
  root.setAttribute('height',String(height));
  root.setAttribute('viewBox',[0,0,layer.width,height].join(' '));
  const fields=preview.fields?.map(field=>field.hints?.slot==='close'||field.hints?.slot==='download'||field.hints?.slot==='confirm'?{...field,y:field.y+delta}:field);
  return {...layer,height,nativePreview:{...preview,...(fields?{fields}:{}),svg:new XMLSerializer().serializeToString(root)}};
}

// Repeat the complete placed G2-Deployment group, including both suffixes,
// number stepper buttons and validation hint, for every service role.
// The repetition is runtime data, never a change to the source instance.
export function projectScaleRows(layer:FigElement,service:Record<string,string>,roles:string[]){
  const row=layer.nativePreview?.fields?.find(f=>f.hints?.scaleRow);
  if(!row||!roles.length||typeof DOMParser==='undefined')return layer;
  const sheet=fitDialogLayer(layer,row.height*(roles.length-1));
  const preview=sheet.nativePreview;
  if(!preview?.fields)return layer;
  const doc=new DOMParser().parseFromString(preview.svg,'image/svg+xml');
  const group=doc.querySelector('[data-loom-slot="scale-row"]');
  if(!group)return layer;
  const slots=new Set(Array.from(group.querySelectorAll('[data-loom-slot]'),n=>n.getAttribute('data-loom-slot')));
  const repeated=preview.fields.filter(f=>slots.has(String(f.hints?.slot)));
  const current=repeated.find(f=>f.hints?.slot==='scale-current')?.text;
  const fields=preview.fields.filter(f=>!repeated.includes(f)).map(f=>f.hints?.slot==='scale-title'?
    {...f,hints:{...f.hints,liveText:'扩缩容（服务 '+service.服务名称+'）'}}:f);
  for(const [index,role] of roles.entries()){
    const suffix='-role-'+index;
    const move=index*row.height;
    const clone=group.cloneNode(true) as Element;
    clone.setAttribute('data-loom-slot','scale-row'+suffix);
    if(move)clone.setAttribute('transform','translate(0 '+move+') '+(clone.getAttribute('transform')??''));
    for(const item of Array.from(clone.querySelectorAll('[data-loom-slot]'))){
      item.setAttribute('data-loom-slot',item.getAttribute('data-loom-slot')+suffix);
    }
    group.before(clone);
    const key=role+' 实例数';
    const count=service[key]||service.实例数||current||'1';
    for(const field of repeated){
      const slot=String(field.hints?.slot);
      fields.push({...field,id:field.id+suffix,y:field.y+move,
        name:role+' '+field.name,
        ...(field.kind==='input'?{dataKey:key,initialValue:count}:{}),
        hints:{...field.hints,slot:slot+suffix,scaleRole:role,
          ...(slot==='scale-role'?{liveText:role+' 实例数',alignRight:true}:{}),
          ...(slot==='scale-current'?{liveText:count}:{}),
        }});
    }
  }
  group.remove();
  return {...sheet,nativePreview:{...preview,fields,svg:new XMLSerializer().serializeToString(doc.documentElement)}};
}
