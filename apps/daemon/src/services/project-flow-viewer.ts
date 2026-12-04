import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildProjectFlowPresentation, type ProjectFlowEdge, type ProjectFlowPosition, type ProjectFlowSemanticSummary, type ProjectFlowViewerResponse, type PrototypeStateReference } from '@open-design/contracts';
import { findRealTagEnd, findRealTagOffset, HTML_TAG_PATTERNS } from '@open-design/contracts/runtime/html-injection-points';
import { resolveArchifyBin } from './archify-runtime.js';
import { projectFlowViewerCopy } from './project-flow-viewer-copy.js';

export type ProjectFlowViewer = Pick<ProjectFlowViewerResponse, 'channel' | 'html'>;
type ViewerNode = PrototypeStateReference & { title: string; retired?: true };
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</gu, '\\u003c').replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029');
const escape = (value: string) => value.replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

// Enter the Reader's own viewport stage before its first layout and camera
// initialization; entering after ready would reset a restored camera on RAF.
const VIEWER_STAGE = `<script data-design-loom-flow-stage>document.documentElement.setAttribute('data-present','true');document.documentElement.setAttribute('data-loom-flow-camera','true');</script>`;
const VIEWER_STYLE = `<style data-design-loom-flow-style>
html[data-loom-flow-camera="true"] .diagram-container>svg{transition:none}
.loom-state>rect{fill:var(--mask)!important;stroke:var(--lane-stroke)}.loom-state text{fill:var(--text);font:12px system-ui,sans-serif}.loom-state .loom-name{font-weight:650;font-size:13px}.loom-state .loom-state-name{fill:var(--text-muted);font-size:11px}.loom-image{pointer-events:none}.loom-edge{fill:none;stroke:var(--arrow);stroke-width:1.6}.loom-edge-label{font:11px system-ui,sans-serif;fill:var(--text);paint-order:stroke;stroke:var(--bg);stroke-width:5px;stroke-linejoin:round}.loom-variants{display:flex;flex:none;gap:8px;align-items:center;padding:10px 14px;flex-wrap:wrap;font:12px system-ui,sans-serif}.loom-variants select,.loom-variants button{font:inherit;border:1px solid var(--panel-border);border-radius:6px;padding:6px 10px;background:var(--mask);color:var(--text)}.loom-variants span{flex:1;min-width:120px;overflow-wrap:anywhere}.loom-variants[hidden]{display:none}
svg[data-focus-active] .loom-edge-label{opacity:.12}svg[data-focus-active] .loom-edge[data-focus-match]+.loom-edge-label{opacity:1}
html[data-loom-relationships="business"] [data-loom-relationships="original"],html[data-loom-relationships="original"] [data-loom-relationships="business"]{display:none}
</style>`;

const VIEWER_BRIDGE = String.raw`(function(){
  var data=JSON.parse(document.querySelector('[data-design-loom-flow-data]').textContent),P='design-loom-flow:',nodes=data.nodes,byId=Object.create(null),members=Object.create(null),images=Object.create(null),choices=Object.create(null),editable=false,selected=null,drag=null,viewFrame=0;
  if(data.relationships){document.documentElement.setAttribute('data-loom-relationships',data.relationships);if(data.relationshipControl){var relations=document.createElement('div');relations.className='loom-variants';['business','original'].forEach(function(mode){var button=document.createElement('button');button.type='button';button.setAttribute('data-loom-presentation',mode);button.textContent=mode==='business'?data.copy.businessRelationships:data.copy.originalRelationships;button.setAttribute('aria-pressed',String(data.relationships===mode));button.addEventListener('click',function(){document.documentElement.setAttribute('data-loom-relationships',mode);Array.from(relations.children).forEach(function(item){item.setAttribute('aria-pressed',String(item===button));});});relations.appendChild(button);});document.querySelector('.diagram-container').before(relations);}}
  // Fitted stages use the Reader's transform camera. Its automatic wide-page
  // marker would route narrow-pane camera restore and radar to scroll-only APIs.
  if(document.documentElement.getAttribute('data-present')==='true'&&document.documentElement.getAttribute('data-embed')!=='true')document.querySelector('.diagram-container').removeAttribute('data-wide-diagram');
  nodes.forEach(function(n){byId[n.id]=n;choices[n.id]=n.members[0].id;n.members.forEach(function(m){members[m.id]=n.id;});});
  function send(type,extra){if(window.parent!==window)window.parent.postMessage(Object.assign({type:P+type,channel:data.channel},extra||{}),'*');}
  function valid(id,member){return typeof id==='string'&&byId[id]&&typeof member==='string'&&members[member]===id;}
  function element(id){return Array.from(document.querySelectorAll('svg > [data-node-id]')).find(function(n){return n.getAttribute('data-node-id')===id;});}
  function paint(id){var group=element(id),image=group&&group.querySelector('[data-loom-image]'),member=choices[id],uri=images[member];if(!image)return;if(uri)image.setAttribute('href',uri);else image.removeAttribute('href');}
  // Inline the authorized PNG so the Reader's existing SVG/HTML exports keep
  // the screenshot offline. Bounded chunks avoid browser argument-count limits.
  function pngUri(bytes){var binary='';for(var start=0;start<bytes.length;start+=32768)binary+=String.fromCharCode.apply(null,bytes.subarray(start,start+32768));return 'data:image/png;base64,'+btoa(binary);}
  var panel=document.createElement('div');panel.className='loom-variants';panel.hidden=true;
  var label=document.createElement('span'),selector=document.createElement('select'),open=document.createElement('button');selector.setAttribute('data-loom-viewport','');selector.setAttribute('aria-label',data.copy.prototypeSize);open.type='button';open.setAttribute('data-loom-open','');open.textContent=data.copy.openPrototype;panel.append(label,selector,open);document.querySelector('.diagram-container').after(panel);
  function choose(id,member,notify,focus){if(!valid(id,member))return;selected=id;choices[id]=member;var node=byId[id];label.textContent=node.title+' · '+(node.state||data.copy.defaultState);selector.textContent='';node.members.forEach(function(m){var o=document.createElement('option');o.value=m.id;o.textContent=m.viewport.width+' × '+m.viewport.height;selector.appendChild(o);});selector.value=member;panel.hidden=false;paint(id);if(focus&&window.Archify&&Archify.focus)Archify.focus.set(id,{toggle:false,updateUrl:false,preserveView:true});if(notify)send('select',{id:id,memberId:member});}
  selector.addEventListener('change',function(){if(selected)choose(selected,selector.value,true,false);});open.addEventListener('click',function(){if(selected)send('open',{id:selected,memberId:choices[selected]});});
  document.addEventListener('click',function(e){var n=e.target.closest&&e.target.closest('svg > [data-node-id]');if(n){var id=n.getAttribute('data-node-id');choose(id,choices[id],true,false);}scheduleView();});
  document.addEventListener('dblclick',function(e){var n=e.target.closest&&e.target.closest('svg > [data-node-id]');if(n){var id=n.getAttribute('data-node-id');if(valid(id,choices[id])){e.preventDefault();send('open',{id:id,memberId:choices[id]});}}});
  document.addEventListener('keydown',function(e){var n=e.target.closest&&e.target.closest('svg > [data-node-id]');if(n&&(e.key==='Enter'||e.key===' ')){var id=n.getAttribute('data-node-id');choose(id,choices[id],true,false);if(e.key==='Enter'&&(e.ctrlKey||e.metaKey))send('open',{id:id,memberId:choices[id]});}scheduleView();});
  function view(){if(!window.Archify||!Archify.view)return;var v=Archify.view.logicalViewport(),s=Archify.view.state();if(v&&s&&[v.x,v.y,v.width,v.height,s.scale].every(Number.isFinite))send('view',{center:{x:v.x+v.width/2,y:v.y+v.height/2},scale:s.scale});}
  function scheduleView(){if(viewFrame)return;viewFrame=requestAnimationFrame(function(){viewFrame=0;view();});}
  document.addEventListener('wheel',scheduleView,{passive:true});document.addEventListener('pointerup',scheduleView);window.addEventListener('resize',scheduleView);
  function cancelDrag(){if(!drag)return;var id=drag.id;drag.node.style.removeProperty('transform');drag.node.style.removeProperty('transition');try{drag.node.releasePointerCapture(drag.pointer);}catch(_){}drag=null;send('gesture',{id:id,active:false});}
  document.addEventListener('pointerdown',function(e){var n=e.target.closest&&e.target.closest('svg > [data-node-id]');if(!editable||!n||e.button!==0)return;var id=n.getAttribute('data-node-id'),svg=n.ownerSVGElement,ctm=svg.getScreenCTM();if(!byId[id]||!ctm)return;var p=new DOMPoint(e.clientX,e.clientY).matrixTransform(ctm.inverse());drag={node:n,id:id,pointer:e.pointerId,start:p,position:byId[id].rect,next:{x:byId[id].rect.x,y:byId[id].rect.y},moved:false};n.setPointerCapture(e.pointerId);e.stopPropagation();send('gesture',{id:id,active:true});},true);
  document.addEventListener('pointermove',function(e){if(!drag||drag.pointer!==e.pointerId)return;var ctm=drag.node.ownerSVGElement.getScreenCTM();if(!ctm)return;var p=new DOMPoint(e.clientX,e.clientY).matrixTransform(ctm.inverse()),x=p.x-drag.start.x,y=p.y-drag.start.y;drag.moved=drag.moved||Math.hypot(x,y)>3;drag.next={x:drag.position.x+x,y:drag.position.y+y};drag.node.style.transition='none';drag.node.style.transform='translate('+x+'px, '+y+'px)';e.stopPropagation();},true);
  document.addEventListener('pointerup',function(e){if(!drag||drag.pointer!==e.pointerId)return;var next=drag;cancelDrag();if(editable&&next.moved&&[next.next.x,next.next.y].every(function(v){return Number.isFinite(v)&&Math.abs(v)<=1000000;}))send('layout',{id:next.id,position:next.next});});document.addEventListener('pointercancel',cancelDrag);
  window.addEventListener('message',function(e){var m=e.data;if(e.source!==window.parent||!m||m.channel!==data.channel||typeof m.type!=='string')return;
    if(m.type===P+'permissions'){editable=m.editable===true;if(!editable)cancelDrag();}
    else if(m.type===P+'focus'&&valid(m.id,m.memberId))choose(m.id,m.memberId,false,true);
    else if(m.type===P+'restore'&&m.center&&[m.center.x,m.center.y,m.scale].every(Number.isFinite)&&Math.abs(m.center.x)<=1000000&&Math.abs(m.center.y)<=1000000&&m.scale>=0.25&&m.scale<=8&&window.Archify&&Archify.view&&typeof Archify.view.centerAt==='function')Archify.view.centerAt(m.center.x,m.center.y,{scale:m.scale,instant:true});
    else if(m.type===P+'images'&&Array.isArray(m.images)&&m.images.length<=256)m.images.forEach(function(item){if(!item||typeof item.id!=='string'||!members[item.id]||!(item.bytes instanceof ArrayBuffer)||item.bytes.byteLength<24||item.bytes.byteLength>67108864)return;var bytes=new Uint8Array(item.bytes);if(![137,80,78,71,13,10,26,10].every(function(v,i){return bytes[i]===v;}))return;images[item.id]=pngUri(bytes);paint(members[item.id]);});
  });
  window.addEventListener('pagehide',function(){cancelDrag();images=Object.create(null);nodes.forEach(function(n){paint(n.id);});});send('ready');
})();`;

/** The real business-diagram Reader receives only display semantics. Private
 * image bytes are supplied by its authorized parent, never fetched by HTML. */
export async function renderProjectFlowViewer(nodes: readonly ViewerNode[], edges: readonly ProjectFlowEdge[], positions: Readonly<Record<string, ProjectFlowPosition>>,
  options: { locale?: string | undefined; semanticSummary?: ProjectFlowSemanticSummary | undefined; presentation?: 'business' | 'original' | undefined } = {}): Promise<ProjectFlowViewer> {
  const bin = resolveArchifyBin();
  if (!bin) throw new Error('Bundled business-diagram reader is unavailable.');
  const root = path.resolve(path.dirname(bin), '..');
  const [template, utils, semantic] = await Promise.all([
    readFile(path.join(root, 'assets/template.html'), 'utf8'),
    import(pathToFileURL(path.join(root, 'renderers/shared/utils.mjs')).href),
    import(pathToFileURL(path.join(root, 'renderers/shared/cli.mjs')).href),
  ]);
  const summary = options.semanticSummary?.status === 'ready' ? options.semanticSummary : undefined;
  const scene = buildProjectFlowPresentation(nodes, edges, positions, summary), original = summary ? buildProjectFlowPresentation(nodes, edges, positions) : scene;
  const channel = randomBytes(24).toString('base64url'), copy = projectFlowViewerCopy(options.locale);
  const title = copy.title;
  const bounds = { x: Math.min(scene.bounds.x, original.bounds.x), y: Math.min(scene.bounds.y, original.bounds.y),
    width: Math.max(scene.bounds.x + scene.bounds.width, original.bounds.x + original.bounds.width) - Math.min(scene.bounds.x, original.bounds.x),
    height: Math.max(scene.bounds.y + scene.bounds.height, original.bounds.y + original.bounds.height) - Math.min(scene.bounds.y, original.bounds.y) }, padding = 36;
  const nodeSvg = scene.nodes.map(node => {
    const r = node.rect, label = node.title, state = node.state ?? copy.defaultState;
    return `<g class="loom-state" ${semantic.focusNodeAttrs(node.id, label, { kind: 'frontend', sublabel: state, context: node.file }, options.locale)}>${semantic.focusNodeTitle(label, { sublabel: state, context: node.file })}<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="9"/><text class="loom-name" x="${r.x + 12}" y="${r.y + 22}">${escape(Array.from(label).slice(0, 26).join(''))}</text><text class="loom-state-name" x="${r.x + 12}" y="${r.y + 41}">${escape(Array.from(state).slice(0, 32).join(''))}</text><image class="loom-image" data-loom-image="${escape(node.id)}" x="${r.x + 12}" y="${r.y + 51}" width="${r.width - 24}" height="${r.height - 76}" preserveAspectRatio="xMidYMid meet"/><text class="loom-state-name" x="${r.x + 12}" y="${r.y + r.height - 10}">${escape(copy.sizes.replace('{count}', String(node.members.length)))}${node.retired ? ` · ${escape(copy.retiredState)}` : ''}</text></g>`;
  }).join('');
  const edgeSvgFor = (selected: typeof scene, mode: 'business' | 'original') => selected.edges.filter(edge => mode === 'original' || edge.semantic?.relations[0]?.importance !== 'auxiliary').map(edge => {
    const details = edge.semantic ? edge.semantic.relations.map(relation => `${copy.aiInference} · ${relation.label}${relation.condition ? ` · ${relation.condition}` : ''}\n${relation.evidence.map(evidence => `${evidence.file}:${evidence.lineStart}-${evidence.lineEnd}`).join('\n')}`).join('\n') + '\n' + edge.semantic.sourceEdges.map(source => `${source.provenance}: ${source.label}`).join('\n') : edge.label;
    const modeAttr = summary ? ` data-loom-relationships="${mode}"` : '';
    return `<path class="loom-edge"${modeAttr} d="${escape(edge.path)}" marker-end="url(#loom-arrow)" ${edge.to ? semantic.focusEdgeAttrs(edge.from, edge.to, edge.label, edge.id, edge.id) : `data-external-edge="${escape(edge.id)}"`} data-provenance="${edge.provenance}"${edge.provenance === 'inferred' ? ' stroke-dasharray="2 4"' : edge.provenance === 'manual' ? ' stroke-dasharray="7 4"' : ''}><title>${escape(details)}</title></path><text class="loom-edge-label"${modeAttr} x="${edge.labelPoint.x}" y="${edge.labelPoint.y}" text-anchor="middle">${escape(edge.label)}</text>`;
  }).join('');
  const edgeSvg = edgeSvgFor(scene, 'business') + (summary ? edgeSvgFor(original, 'original') : '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bounds.x - padding} ${bounds.y - padding} ${Math.max(1, bounds.width + padding * 2)} ${Math.max(1, bounds.height + padding * 2)}" role="img" aria-labelledby="loom-title" data-preset="classic"><title id="loom-title">${title}</title><defs><marker id="loom-arrow" markerWidth="7" markerHeight="7" refX="7" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7" fill="#75849c"/></marker></defs>${edgeSvg}${nodeSvg}</svg>`;
  const html = utils.applyTemplate(template, { title, subtitle: copy.subtitle, svg, cards: '', locale: options.locale, visualPreset: 'classic' });
  const config = scriptJson({ channel, copy: { businessRelationships: copy.businessRelationships, originalRelationships: copy.originalRelationships, prototypeSize: copy.prototypeSize, openPrototype: copy.openPrototype, defaultState: copy.defaultState }, relationships: summary ? options.presentation ?? 'business' : null, relationshipControl: Boolean(summary && options.presentation === undefined), nodes: scene.nodes.map(node => ({ id: node.id, file: node.file, state: node.state, title: node.title, rect: node.rect,
    members: node.members.map(member => ({ id: member.id, viewport: member.viewport })) })) });
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">`;
  const headEnd = findRealTagEnd(html, HTML_TAG_PATTERNS.headOpen), headClose = findRealTagOffset(html, HTML_TAG_PATTERNS.headClose), bodyClose = findRealTagOffset(html, HTML_TAG_PATTERNS.bodyClose);
  if (headEnd < 0 || headClose <= headEnd || bodyClose <= headClose) throw new Error('Business-diagram reader has no safe HTML injection boundary.');
  return { channel, html: `${html.slice(0, headEnd)}${csp}${VIEWER_STAGE}${html.slice(headEnd, headClose)}${VIEWER_STYLE}${html.slice(headClose, bodyClose)}<script data-design-loom-flow-data type="application/json">${config}</script><script data-design-loom-flow-bridge>${VIEWER_BRIDGE}</script>${html.slice(bodyClose)}` };
}
