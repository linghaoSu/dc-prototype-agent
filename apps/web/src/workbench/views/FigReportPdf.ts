import type { FigElement } from '@open-design/contracts';
import { symbolFragment } from './NativeSymbolPreview';

// Download the body instance, without the dialog controls, the modal
// backdrop or the underlying application. Use the actual expanded table
// height and the same slot values as the preview, including Chinese fonts.
export async function saveResultPdf(body: FigElement,value: (field:FigElement)=>string) {
  const { jsPDF }=await import('jspdf');
  const preview=body.nativePreview;
  if(!preview) throw Error('Missing report instance');
  const svg=symbolFragment(preview.svg).querySelector('svg');
  if(!svg) throw Error('Invalid report SVG');
  const fields=preview.fields??[];
  const height=Math.ceil(Math.max(body.height,...fields.map(f=>f.y+f.height)));
  const width=Math.ceil(body.width);
  svg.setAttribute('height',String(height));
  svg.setAttribute('viewBox',[0,0,width,height].join(' '));
  const replacements=new Map<string,FigElement>();
  for(const field of fields){
    if(field.kind!=='text'||typeof field.hints?.slot!=='string')continue;
    if(field.hints.replaceText||value(field)!==field.text)replacements.set(field.hints.slot,field);
  }
  for(const node of svg.querySelectorAll('[data-loom-slot]')){
    if(replacements.has(node.getAttribute('data-loom-slot')!))node.remove();
  }
  const data=new Blob([new XMLSerializer().serializeToString(svg)],{type:'image/svg+xml'});
  const url=URL.createObjectURL(data);
  try{
    const image=new Image();
    image.src=url;
    await Promise.all([image.decode(),document.fonts.ready]);
    const pad=20;
    const canvas=document.createElement('canvas');
    canvas.width=(width+2*pad)*2;
    canvas.height=(height+2*pad)*2;
    const ctx=canvas.getContext('2d');
    if(!ctx) throw Error('Canvas unavailable');
    ctx.fillStyle=getComputedStyle(document.documentElement).getPropertyValue('--fig-paper').trim();
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.scale(2,2);
    ctx.translate(pad,pad);
    ctx.drawImage(image,0,0,width,height);
    ctx.textBaseline='middle';
    for(const field of replacements.values()){
      ctx.fillStyle=field.color;
      ctx.font=field.fontWeight+' '+field.fontSize+'px Nunito, "Noto Sans SC", sans-serif';
      const text=value(field);
      const lines=[''];
      if(field.name==='content'&&field.hints?.repeat==='cell'){
        for(const letter of text) {
          if(lines.length===1&&ctx.measureText(lines[0]+letter).width>field.width)lines.push('');
          lines[lines.length-1]+=letter;
        }
      }else lines[0]=text;
      lines.forEach((line,i)=>ctx.fillText(line,field.x,field.y+field.height/2+(i-(lines.length-1)/2)*17,field.width));
    }
    const h=210*canvas.height/canvas.width;
    const pdf=new jsPDF({orientation:h>210?'portrait':'landscape',unit:'mm',format:[210,h],compress:true});
    pdf.addImage(canvas,'PNG',0,0,210,h,undefined,'FAST');
    pdf.save('report.pdf');
  }finally{
    URL.revokeObjectURL(url);
  }
}
