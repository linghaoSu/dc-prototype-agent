import { FigAssociations, FigNodeHighlight, nodeAt, sameAnchor } from './FigAssociations';
import {FigVersionDiff} from './FigVersionDiff';
import { MousePointer2 } from 'lucide-react';
import type {FigPane} from './useWorkbenchFig';
import { NativeSymbolPreview } from './NativeSymbolPreview';
import { FigDeliveryPanel } from './FigDeliveryPanel';
import { FigScenes } from './FigScenes';
import { FigSamples } from './FigSamples';
import { useProjectWorkspaceScope, projectWorkspaceContext } from '../../collab/useProjectWorkspaceScope';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useWorkspaceContext } from '../../collab/useWorkspaceContext';
import { workspaceIdentityCacheKey, workspaceProjectHeaders } from '../../collab/workspace-identity';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  DESIGN_LOOM_PRODUCT,
  type FigScreen,
  type FigElement,
  type FigMutation,
  type FigResponse,
  type WorkbenchPinDto,
} from '@open-design/contracts';
import {
  replyWorkbenchPin,
  createWorkbenchPin,
  loadWorkbenchPins,
  patchWorkbenchPin,
} from '../../providers/workbench-pins';
import { ArrowLeft, ChevronDown, Play, Layers, MessageSquare } from 'lucide-react';
import { NativeEditor } from './NativeEditor';
import { FigComponents } from './FigComponents';
import type { JourneyMemory, Tables } from './FigTasks';
import { useFigPlayback } from './FigPlayback';
import { FigLinks } from './FigLinks';
import './fig-studio.css';

type Props = {
  embed?:FigPane;
  initialPage?: string;
  shared?: FigResponse;
  publicView?: boolean;
  project: string;
  req: string;
  review: string | null;
};
function download(href: string, name: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
}
const FigLibrary = lazy(() => import('./FigLibrary'));

export default function FigStudio(props: Props) {
  const workspace = useWorkspaceContext();
  const scope = useProjectWorkspaceScope(props.project);
  if (
    workspace.identityChangePending ||
    (workspace.loading && !workspace.context) ||
    (scope.loading && !scope.scope)
  )
    return null;
  const context = projectWorkspaceContext(scope.scope) ?? workspace.context;
  const headers = context ? workspaceProjectHeaders(context) : {};
  return (
    <ProjectPreview
      key={[workspaceIdentityCacheKey(context), props.project, props.req, props.review].join('/')}
      {...props}
      headers={headers}
    />
  );
}

export function PublicFig(props: Props) {
  return <Studio {...props} publicView headers={{}} />;
}

type Destination = NonNullable<FigElement['destination']>;
type Journey = {
  memory: JourneyMemory;
  related: (target: 'services' | 'templates') => Promise<{screen: FigScreen; tables?: Tables} | undefined>;
  route?: {
    req: string;
    data: FigResponse;
    page: string;
    target: Destination;
    payload?: Record<string, string>;
  };
  visit: (target: Destination, payload?: Record<string, string>) => Promise<void>;
};

// Keep simulation state in this authenticated project tab only. A published
// snapshot must never resolve links against its owner's other requirements.
export function ProjectPreview(props: Props & { headers: HeadersInit }) {
  const [route, setRoute] = useState<Journey['route']>();
  const localMemory = useRef<Journey['memory']>(new Map());
  const memory = props.embed?.memory ?? localMemory.current;
  const pending = useRef(0);
  async function locate(target: Destination, payload?: Record<string, string>) {
    const base = '/api/projects/' + encodeURIComponent(props.project) + '/requirements';
    const patterns = {
      services: [/模型服务/, /模型服务列表/],
      monitor: [/模型服务|观测/, /运行监控/],
      tests: [/模型测试/, /模型测试列表/],
      createTest: [/模型测试/, /新建测试/],
      testDetail: [/模型测试/, /测试任务详情/],
      editTest: [/模型测试/, /编辑测试/],
      templates: [/部署模板/, /模板列表/],
      deploy: [/模型服务|模型部署/, /新建部署/],
    } as const;
    const [domain, page] = patterns[target];
    const options = { headers: props.headers, cache: 'no-store' as const };
    const index = await fetch(base, options);
    if (!index.ok) throw Error('无法读取当前项目的需求目录');
    const { requirements } = (await index.json()) as {
      requirements: { id: string; title: string; archived?: boolean }[];
    };
    const matches = [];
    for (const r of requirements.filter((r) => !r.archived && domain.test(r.title))) {
      const response = await fetch(base + '/' + encodeURIComponent(r.id) + '/fig', options);
      // A missing draft has a successful response with no document. Do not
      // confuse a failed directory read with a project without linked services.
      if (!response.ok) {
        if (target === 'services') throw Error('无法读取关联的模型服务');
        continue;
      }
      const data: FigResponse = await response.json();
      const board = data.document?.screens.find((s) => page.test(s.name));
      if (board) matches.push({ req: r.id, page: board.id, data, target, payload });
    }
    return matches;
  }
  async function related(target: 'services' | 'templates') {
    const choices = await locate(target);
    if (target === 'services' && choices.length > 1) throw Error('多个需求包含模型服务列表');
    if (choices.length !== 1) return;
    const choice = choices[0]!;
    const doc = choice.data.document!;
    const screen = doc.screens.find(s => s.id === choice.page);
    if (screen) return { screen, tables: memory.get(choice.req + '/' + doc.revision) };
  }
  async function visit(target: Destination, payload?: Record<string, string>) {
    const ticket = ++pending.current;
    const matches = await locate(target, payload);
    if (ticket !== pending.current) return;
    if (matches.length !== 1)
      throw Error(
        matches.length
          ? '多个需求包含目标画板，请从需求目录选择'
          : '当前项目没有可访问的目标 FIG，请先生成关联需求',
      );
    const match=matches[0]!;
    if(props.embed){
      props.embed.onVisit(match.req,match.page,{target,payload});
      return;
    }
    setRoute(match);
  }
  const journey =
    props.review === null && !props.shared && !props.publicView && !props.embed?.readonly
      ? { route, visit, related, memory }
      : undefined;
  return (
    <Studio
      {...props}
      key={route?.req ?? props.req}
      req={route?.req ?? props.req}
      initialPage={route?.page ?? props.initialPage}
      journey={journey}
    />
  );
}

function Studio({
  embed,
  journey,
  project,
  req,
  review,
  headers,
  shared,
  publicView,
  initialPage,
}: Props & { headers: HeadersInit; journey?: Journey }) {
  const url =
    '/api/projects/' + encodeURIComponent(project) + '/requirements/' + encodeURIComponent(req) + '/fig';
  const writeUrl = embed?.confirmedDigest ? url + '?sourceHash=' + encodeURIComponent(embed.confirmedDigest) : url;
  const [remoteData, setData] = useState<FigResponse | undefined>(shared ?? journey?.route?.data),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const data=embed?.data??remoteData;
  const doc = data?.document;
  const [libraryOpen,showLibrary]=useState(false);
  const [samples,showSamples]=useState<'draft'|'feishu'|'confirmed'>();
  const sharing=useRef<HTMLDetailsElement>(null);
  const tools=useRef<HTMLElement>(null);
  useEffect(()=>{
    const dismiss=(ev:Event)=>{
      if (ev instanceof KeyboardEvent && ev.key!=='Escape') return;
      tools.current?.querySelectorAll<HTMLDetailsElement>(':scope > details[open]').forEach(item=>{
        if(ev instanceof KeyboardEvent||!item.contains(ev.target as Node))item.open=false;
      });
    };
    document.addEventListener('pointerdown',dismiss,true);
    document.addEventListener('keydown',dismiss,true);
    return ()=>{
      document.removeEventListener('pointerdown',dismiss,true);
      document.removeEventListener('keydown',dismiss,true);
    };
  },[]);
  const arrival=embed?.arrival??journey?.route;
  const embedded=!!embed;
  const readOnly=review!==null||!!embed?.readonly;
  const params = new URLSearchParams(location.search);
  const design = !embed && review === null && params.get('figMode') === 'design';
  const [mode, setMode] = useState<'预览' | '设计' | '交付'>(design ? '设计' : '预览'),
    [tree, setTree] = useState(false),
    [comments, setComments] = useState(false);
  const [inspecting,inspect]=useState(false);
  const [hover,hoverNode]=useState('');
  const [page, setPage] = useState(doc?.states?.find(s=>s.id===initialPage)?.scene?.deployment?.owner||initialPage || params.get('figScreen') || ''),
    [stateId, setStateId] = useState(() => arrival?.target === 'deploy'
      ? doc?.states?.find(s => s.scene?.deployment?.owner===initialPage && s.scene?.deployment?.method==='预置模板')?.id ?? ''
      : doc?.states?.find(s=>s.id===initialPage)?.id??params.get('figState') ?? ''),
    [selected, select] = useState(embed?.selected?.node??''),
    [zoom, setZoom] = useState(0),
    [fit, setFit] = useState(1);
  const screens = doc?.screens ?? [];
  // A modal is an editable frame, never an independent route. Keep its
  // owning business page for preview, review and sharing.
  const businessPage = screens.find((s) => s.id === page) ?? screens[0];
  const states = mode === '预览' ? [] : (doc?.states ?? []);
  const stateFrame = doc?.states?.find((s) => s.id === stateId &&
    (mode!=='预览' || (s.scene?.deployment && s.scene.deployment.owner === businessPage?.id)));
  const screen = stateFrame ?? businessPage,
    nodes = [...screens, ...states].flatMap((s) => s.elements);
  const parent = screen?.elements.find(e=>e.id===selected || e.nativePreview?.fields?.some(f=>f.id===selected));
  const node = parent?.id===selected ? parent : parent?.nativePreview?.fields?.find(f=>f.id===selected);
  const selectedSpec = doc?.handoff?.[doc.handoffIndex?.[selected] ?? -1];
  const [values, setValues] = useState<Record<string, string>>({}),
    [notice, message] = useState('');
  const [pins, setPins] = useState<WorkbenchPinDto[]>([]),
    [anchor, pin] = useState<{ xPct: number; yPct: number; layerId: string; layerLabel: string }>(),
    [body, write] = useState('');
  const [record, setRecord] = useState<Record<string, string>>({});
  const [reply, setReply] = useState<Record<string, string>>({});
  const screenId = 'fig/' + doc?.revision + '/' + screen?.id;
  const stage = useRef<HTMLDivElement>(null);
  const scale = zoom || fit;
  const fail = (e: unknown) => setError(String(e));
  async function request(body?: FigMutation, signal?: AbortSignal) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(
        body ? writeUrl : url + (review !== null ? '?revision=' + encodeURIComponent(review) : ''),
        body
          ? {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }
          : { cache: 'no-store', headers, signal },
      );
      const json = await res.json();
      if (!res.ok) throw Error(json.error?.message || res.statusText);
      if (signal?.aborted) return;
      if(embed)embed.onSaved(json);
      else setData(json);
      if(body?.action!=='link'){
        setValues({});
        setRecord({});
      }
      pin(undefined);
      write('');
      message(body ? '已保存 v' + json.document.revision : '');
    } catch (e) {
      if(body?.action==='generate' && e instanceof Error && e.message.includes('需求分组') && embed?.onGroups) {
        embed.onGroups(body.source);
      } else if (!signal?.aborted) fail(e);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (embedded || shared || journey?.route) return;
    // Discard a superseded initial load before it can clear a new comment or edits.
    const controller = new AbortController();
    void request(undefined, controller.signal);
    return () => controller.abort();
  }, [url, review]);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setFit(
        Math.max(
          0.1,
          Math.min(
            (el.clientWidth - 48) / (screen?.width ?? 1040),
            (el.clientHeight - 100) / Math.min(screen?.height ?? 652, 940),
            1.25,
          ),
        ),
      ),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!doc, mode, screen?.width, screen?.height]);
  useEffect(() => {
    if (!comments) return;
    const c = new AbortController();
    const refresh = () =>
      loadWorkbenchPins(project, c.signal, headers)
        .then(setPins)
        .catch((e) => {
          if (!c.signal.aborted) fail(e);
        });
    void refresh();
    const t = setInterval(refresh, 5000);
    return () => {
      clearInterval(t);
      c.abort();
    };
  }, [comments, project]);
  function go(id: string) {
    const interaction = doc?.states?.find(s => s.id===id && (mode!=='预览'||s.scene?.deployment));
    setStateId(interaction?.id ?? '');
    if (interaction?.scene?.deployment) setPage(interaction.scene.deployment.owner);
    else if (!interaction) setPage(id);
    select('');
    setTree(false);
    pin(undefined);
    write('');
    message('');
    stage.current?.scrollTo(0, 0);
  }
  const playback = useFigPlayback(screens, stateFrame?.scene?.deployment ? stateFrame : businessPage, doc?.revision, values, setValues, go, message, {
    req,
    states: doc?.states,
    memory: journey?.memory,
    related: journey?.related,
    arrival,
    // Only an authenticated, local prototype journey accepts a simulation
    // payload. Never copy external launch values into a share or a FIG.
    launch: !embedded && journey && !journey.route && mode==='预览' ? params : undefined,
    visit: journey
      ? async (target, payload) => {
          setBusy(true);
          try {
            await journey.visit(target, payload);
          } catch (err) {
            fail(err);
          } finally {
            setBusy(false);
          }
        }
      : undefined,
  });
  const compact=embedded && mode==='预览';
  const picking=!!(inspecting&&compact&&!comments&&!embed?.stale);
  const showLinks=!!(compact&&!comments&&doc?.requirement&&(picking||node||embed?.anchor));
  function endSelection() {
    select('');hoverNode('');inspect(false);
    embed?.onClear();
  }
  function fieldAt(ev:React.MouseEvent<HTMLDivElement>, e:FigElement) {
    const box=ev.currentTarget.getBoundingClientRect();
    return nodeAt(e,(ev.clientX-box.left)/scale,(ev.clientY-box.top)/scale,playback.slotVisible);
  }
  function chooseNode(target:FigElement){
    if(!embed||!screen)return;
    select(target.id);
    const links=doc?.requirement?.links.filter(l=>l.screen===screen.id&&l.node===target.id)??[];
    const linked=links.find(l=>!embed.anchor||sameAnchor(l,embed.anchor));
    if(linked)embed.onAnchor(linked);
    else if(!embed.compare)embed.onCompare();
  }
  useEffect(()=>{
    if(!picking)return;
    const stop=(ev:KeyboardEvent)=>{if(ev.key==='Escape')endSelection()};
    document.addEventListener('keydown',stop);
    return ()=>document.removeEventListener('keydown',stop);
  });

  useEffect(()=>{
    if(!embed?.intent||!doc)return;
    const {mode:next,focus}=embed.intent;
    if(focus?.screen && focus.screen!==screen?.id)go(focus.screen);
    if(focus)select(focus.node??'');
    setTree(false);
    setComments(next==='评论');
    if(sharing.current)sharing.current.open=next==='分享';
    if(next!=='预览'&&next!=='关联')inspect(false);
    if(next==='预览'||(next==='交付'&&review===null&&!publicView)||(next==='设计'&&!readOnly))setMode(next);
    embed.onExit();
  },[embed?.intent,doc?.revision]);
  useEffect(()=>{
    if(!embed||!screen)return;
    embed.onFocus({screen:screen.id,node:selected||undefined});
  },[screen?.id,selected,embed?.onFocus]);
  function play(e: FigElement) {
    if (e.action === 'submit' && !screen?.scene?.records && !playback.importing) {
      const inputs = playback.previewElements.filter(n=>playback.shown(n)).flatMap(n=>[n,...(n.nativePreview?.fields??[])])
        .filter(n=> n.kind==='input' && n.action!=='filter' && playback.slotVisible(n) && !playback.locked(n));
      if(inputs.some(n=>n.required!==false&&!playback.value(n)?.trim())){
        message(inputs.some(n=>n.required)?'请填写必填项':'请填写所有输入项');
        return;
      }
    }
    if (playback.run(e)) return;
    if (e.parent && e.action === 'navigate') {
      const cells = screen?.elements.filter((n) => n.parent === e.parent && n.dataKey);
      setRecord(Object.fromEntries((cells ?? []).map((n) => [n.dataKey!, n.text])));
    }
    if (e.target) go(e.target);
    if (e.action === 'submit') message('已提交 · 模拟操作');
  }
  const sourceDigest = (source: 'draft' | 'feishu' | 'confirmed') =>
    source === 'confirmed' ? embed?.confirmedDigest : source === 'feishu' ? embed?.feishuDigest : embed?.draftDigest;
  const generate = (source: 'draft' | 'feishu' | 'confirmed', onlyScreen?: string) =>
    embed?.onGroups && (!onlyScreen||doc?.screens.some(s=>s.scene?.records?.group)) ? embed.onGroups(source) : request({ action: 'generate', source, expected: doc?.revision ?? data?.headRevision ?? 0,
      expectedDigest: sourceDigest(source), ...(onlyScreen ? { onlyScreen } : {}) });
  const sources = embed?.confirmedDigest ? (
    <>
      <button disabled={busy} onClick={() => generate('confirmed')}>
        {busy ? '正在生成 FIG…' : '从锁定需求 v' + embed.baseline + ' 生成 FIG'}
      </button>
      <button className="fs-check-samples" type="button" disabled={busy} onClick={() => showSamples('confirmed')}>
        核对 v{embed.baseline} 样板
      </button>
    </>
  ) : (
    <>
      {data?.linked && (
        <button disabled={busy||embed?.loadingSource} onClick={() => generate('feishu')}>
          {embed?.loadingSource?'正在读取飞书…':busy?'正在生成 FIG…':'从飞书生成 FIG'}
        </button>
      )}
      {(!embed||embed.hasDraft||!data?.linked)&&<button disabled={busy||!!(embed&&!embed.hasDraft)} onClick={() => generate('draft')}>
        从需求草稿生成 FIG
      </button>}
      {data?.linked&&<button className="fs-check-samples" type="button" disabled={busy||embed?.loadingSource} onClick={()=>showSamples('feishu')}>核对飞书样板</button>}
      {(!embed||embed.hasDraft||!data?.linked)&&<button className="fs-check-samples" type="button" disabled={busy||!!(embed&&!embed.hasDraft)} onClick={()=>showSamples('draft')}>核对草稿样板</button>}
    </>
  );
  const reviewUrl = new URL(location.href);
  reviewUrl.searchParams.delete('figMode');
  for (const k of Array.from(reviewUrl.searchParams.keys()))if (k.startsWith('hydra')) reviewUrl.searchParams.delete(k);
  reviewUrl.searchParams.set('figProject',project);
  reviewUrl.searchParams.set('figRequirement', req);
  if (businessPage) reviewUrl.searchParams.set('figScreen', businessPage.id);
  if (stateFrame?.scene?.deployment) reviewUrl.searchParams.set('figState', stateFrame.id);
  else reviewUrl.searchParams.delete('figState');
  reviewUrl.searchParams.set('figReview', String(doc?.revision));
  const preview = mode === '预览';
  const filter = values[screen?.id + '/filter']?.toLowerCase();
  const hidden = new Set<string>();
  const criteria =
    screen?.elements.filter(
      (e) => e.action === 'filter' && e.kind === 'select' && values[e.id] && values[e.id] !== e.text,
    ) ?? [];
  if (preview && !playback.paged && (filter || criteria.length) && screen) {
    const rows = new Map<string, FigElement[]>();
    for (const cell of screen.elements) {
      if (!cell.dataKey || !cell.parent || cell.kind !== 'text') continue;
      const row = rows.get(cell.parent) ?? [];
      row.push(cell);
      rows.set(cell.parent, row);
    }
    for (const [parent, cells] of rows) {
      if (
        (filter && !cells.some((cell) => playback.text(cell).toLowerCase().includes(filter))) ||
        criteria.some(
          (c) => !cells.some((cell) => cell.dataKey === c.dataKey && playback.text(cell) === values[c.id]),
        )
      )
        hidden.add(parent);
    }
  }
  const thread = pins.filter((p) => {
    if (p.reqId !== req) return false;
    if (p.screenId === screenId) return true;
    const prior = /^fig\/(\d+)\/(.+)$/.exec(p.screenId);
    return (
      review === null &&
      !p.resolved &&
      prior &&
      Number(prior[1]) < (doc?.revision ?? 0) &&
      prior[2] === screen?.id &&
      screen?.elements.some((e) => e.id === p.layerId)
    );
  });
  if (mode === '设计' && doc && screen && !readOnly)
    return (
      <NativeEditor
        key={writeUrl}
        url={writeUrl}
        headers={headers}
        initial={doc}
        editorUrl={data?.editorUrl}
        screen={screen.id}
        onSaved={(next) => {
          if(embed)embed.onSaved(next);
          else setData(next);
          setValues({});
          setRecord({});
          select('');
          message('已保存 v' + next.document?.revision);
        }}
        onExit={() => setMode(stateFrame&&!stateFrame.scene?.deployment ? '交付' : '预览')}
      />
    );
  return (
    <div className={'fig-studio'+(compact?' fs-embedded':'')+(showLinks?' fs-with-links':'')} data-fig-revision={doc?.revision} data-fig-screen={screen?.id}>
      {samples&&!readOnly&&!publicView&&<FigSamples key={url+samples} url={url} headers={headers} source={samples}
        digest={sourceDigest(samples)} onClose={()=>showSamples(undefined)}/>}
      {libraryOpen&&!readOnly&&!publicView&&doc&&<Suspense fallback={<div role="status">正在打开共享组件库…</div>}>
        <FigLibrary headers={headers} projects={[{id:project,name:doc.title+' 所在项目'}]}
          defaultSource={parent?.librarySource?.symbolId??parent?.librarySource?.groupId}
          onClose={changed=>{showLibrary(false);if(changed)void request()}}/>
      </Suspense>}
      <header ref={tools}>
        {!embedded && review === null && (
          <a href={'/projects/' + encodeURIComponent(project)} aria-label="返回项目">
            <ArrowLeft size={17} />
          </a>
        )}
        {!embedded && <b>{DESIGN_LOOM_PRODUCT.name}</b>}
        {embedded&&!compact&&<button type="button" onClick={()=>setMode('预览')}><ArrowLeft size={14}/>返回工作台</button>}
        {doc && screen && (
          <>
            <button className="fs-picker" aria-expanded={tree} onClick={() => setTree(!tree)}>
              <Layers size={14} />
              {screen.name}
              <ChevronDown size={14} />
            </button>
            <small>{embedded?'FIG ':''}v{doc.revision}</small>
            <small className="fs-source">{embed?.baseline ? '需求 v' + embed.baseline : doc.source === 'confirmed' ? '已锁定需求' : doc.source === 'feishu' ? '飞书' : '草稿'}</small>
            {embed?.stale&&<small className="fs-stale">需求有变更</small>}
            <div className="fs-spacer" />
            {preview&&!comments&&screen.elements.filter(e=>e.hints?.importTemplate===true&&e.nativePreview?.fields?.some(f=>f.dataKey==='YAML')).map(e=>(
              <button key={e.id} type="button" onClick={()=>play({...e,command:'upload'})}>导入 YAML 文件</button>
            ))}
            {review===null&&!publicView&&(
                <FigLinks
                  lockedOnly={readOnly}
                  detailsRef={sharing}
                  project={project}
                  req={req}
                  screen={businessPage!.id}
                  revision={doc.revision}
                  headers={headers}
                />)}
            {!readOnly && (
              <>
                <details>
                  <summary>文件</summary>
                  <nav>
                    {doc.library&&<button type="button" onClick={e=>{
                      const menu=e.currentTarget.closest('details');if(menu)menu.open=false;
                      showLibrary(true);
                    }}>DCE6 共享组件库</button>}
                    {doc.library?.impact && (
                      <details className="fs-impact">
                        <summary>组件库影响范围 · {doc.library.impact.length} 页</summary>
                        <div>
                          DCE6 {doc.library.current}
                          {doc.library.current !== doc.library.available && ' → ' + doc.library.available}
                        </div>
                        {doc.library.impact.map((item) => (
                          <div className="fs-impact-row" key={item.screen}>
                            <strong>{item.name}</strong>
                            <div>
                              {item.components} 个组件 · {item.derived} 个派生或关联图层
                            </div>
                            {item.issues.map((issue) => (
                              <div key={issue}>需核对 · {issue}</div>
                            ))}
                          </div>
                        ))}
                        {doc.library.changes?.map((change) => (
                          <div key={change}>{change}</div>
                        ))}
                      </details>
                    )}
                    {doc.library && (
                      <button
                        disabled={
                          busy ||
                          doc.library.current === doc.library.available ||
                          !!doc.library.incompatible.length
                        }
                        title={
                          doc.library.incompatible.length
                            ? '请核对 ' + doc.library.incompatible.join(', ')
                            : doc.library.current
                        }
                        onClick={() => {
                          if (
                            doc.library &&
                            confirm(
                              '按当前业务图层重建组件库，新版本仅保留已绑定的图层和属性。原始 FIG 可在历史版本恢复。' +
                                (doc.library.changes?.join('\n') ?? ''),
                            )
                          )
                            request({
                              action: 'upgrade',
                              expected: doc.revision,
                              libraryRevision: doc.library.available,
                            });
                        }}
                      >
                        {doc.library.current === doc.library.available
                          ? 'DCE6 · ' + doc.library.current
                          : doc.library.incompatible.length
                            ? '组件待核对 · ' + doc.library.incompatible.length
                            : '升级 DCE6 · ' + doc.library.available}
                      </button>
                    )}
                    {screen && (data?.linked||embed?.hasDraft||embed?.confirmedDigest||!embed) && (
                      <button disabled={busy||embed?.loadingSource} onClick={()=>{
                        const source=embed?.confirmedDigest?'confirmed':data?.linked&&(embed?.feishuDigest||!embed?.hasDraft)?'feishu':'draft';
                        void generate(source,screen.id);
                      }}>
                        仅更新当前画板
                      </button>
                    )}
                    {sources}
                    <button
                      onClick={() =>
                        download('data:application/octet-stream;base64,' + doc.fileBase64, req + '.fig')
                      }
                    >
                      下载 FIG
                    </button>
                    <a href={reviewUrl.href} target="_blank" rel="noopener">
                      打开团队评审 v{doc.revision}
                    </a>
                    {doc.history.slice(1).map((v) => (
                      <div key={v}>
                        <a
                          target="_blank"
                          rel="noopener"
                          href={reviewUrl.href.replace(/figReview=\d+/, 'figReview=' + v)}
                        >
                          查看 v{v} 与评论
                        </a>
                        <button
                          disabled={busy}
                          onClick={() => request({ action: 'restore', expected: doc.revision, revision: v })}
                        >
                          恢复 v{v}
                        </button>
                      </div>
                    ))}
                  </nav>
                </details>
                {!compact&&(['设计', '交付', '预览'] as const).map((m) => (
                  <button
                    key={m}
                    className={mode === m ? 'on' : ''}
                    onClick={() => {
                      setMode(m);
                      if (m === '预览' && stateFrame && !stateFrame.scene?.deployment) go(businessPage!.id);
                      setComments(false);
                      setTree(false);
                    }}
                  >
                    {m === '预览' && <Play size={13} />}
                    {m}
                  </button>
                ))}
              </>
            )}
            {compact&&!embed.compare&&<button type="button" aria-pressed={embed.diff} onClick={embed.onDiff}>Diff</button>}
            {compact&&doc.requirement&&(
              <button type="button" disabled={embed.stale} aria-pressed={picking}
                className={picking?'on fs-inspect':'fs-inspect'} onClick={()=>{
                  if(picking)return endSelection();
                  setTree(false);setComments(false);inspect(true);
                  if(!embed.compare)embed.onCompare();
                }}>
                <MousePointer2 size={13}/>{embed.zh?'定位节点':'Inspect'}
              </button>
            )}
            {preview && !publicView && (
              <button
                className={comments ? 'on' : ''}
                title="定位评论"
                onClick={() => {
                  setComments(!comments);
                  pin(undefined);
                }}
              >
                <MessageSquare size={14} />
                评论
              </button>
            )}
          </>
        )}
      </header>
      {compact&&doc&&embed.diff&&<FigVersionDiff key={doc.revision} pane={embed} doc={doc} busy={busy}
        save={mutation=>void request(mutation)} jump={row=>{
          const state=doc.states?.find(s=>s.id===row.screen);
          if(state&&!state.scene?.deployment){
            setMode('交付');setStateId(row.screen);
          }else if(screen?.id!==row.screen)go(row.screen);
          setComments(false);
          select(row.node??'');
          const link=doc.requirement?.links.find(l=>l.screen===row.screen&&l.node===row.node);
          if(link&&!embed.stale)embed.onAnchor(link);
          else embed.onClear();
        }}/> }
      {showLinks&&screen&&embed&&doc&&(
        <FigAssociations key={screen.id+'/'+selected} doc={doc} pane={embed} screen={screen} node={node}
          inspecting={picking} busy={busy} change={mutation=>void request(mutation)}
          close={endSelection} navigate={target=>{if(target.screen!==screen.id)go(target.screen);select(target.node)}}/>
      )}
      {preview && !comments && playback.dialog}
      {tree && doc && (
        <nav className="fs-tree">
          <details open>
            <summary>{doc.title}</summary>
            {screens.map((s) => (
              <button key={s.id} className={businessPage === s ? 'active' : ''} onClick={() => go(s.id)}>
                ↳ {s.name}
              </button>
            ))}
          </details>
          {states.length > 0 && (
            <details open>
              <summary>交互状态</summary>
              {states.map((s) => (
                <button key={s.id} className={screen === s ? 'active' : ''} onClick={() => go(s.id)}>
                  {s.name.replace(/^交互 · /, '')}
                </button>
              ))}
            </details>
          )}
        </nav>
      )}
      {error && (
        <button role="alert" onClick={() => setError('')}>
          {error} ×
        </button>
      )}
      {!doc || !screen ? (
        <article>
          <h2>{!data ? '正在读取需求…' : readOnly?'暂无匹配设计':'生成交互原型'}</h2>
          {data && (readOnly ? <p>当前需求版本没有对应的 FIG，请切换需求版本。</p> :
            <>
              <p>{busy?'正在核对原稿与组件库，请稍候。':embed?.confirmedDigest?'生成将使用已锁定的正文。保留已有组件微调，旧版可在历史记录中查看。':embed&&!data.linked&&!embed.hasDraft?'请先关联飞书或填写需求草稿。':embed ? '可在 AI 对话中描述原型，或直接从需求生成。' : '生成的 FIG 版本将对项目成员可见。'}</p>
              {sources}
            </>
          )}
        </article>
      ) : (
        <>
          {!preview && (
            <aside>
              <h4>页面</h4>
              {screens.map((s) => (
                <button key={s.id} className={screen === s ? 'active' : ''} onClick={() => go(s.id)}>
                  {s.name}
                </button>
              ))}
              {states.length > 0 && <h4>交互状态</h4>}
              {states.map((s) => (
                <button key={s.id} className={screen === s ? 'active' : ''} onClick={() => go(s.id)}>
                  {s.name.replace(/^交互 · /, '')}
                </button>
              ))}
              <h4>组件</h4>
              {screen.elements
                .filter((e) => e.component)
                .map((e) => (
                  <button key={e.id} className={e === node ? 'active' : ''} onClick={() => select(e.id)}>
                    {e.component ? '◇ ' : e.kind === 'text' ? 'T ' : '▢ '}
                    {e.text || e.name}
                  </button>
                ))}
            </aside>
          )}
          <main ref={stage}>
            <div
              style={{
                width: screen.width * scale,
                height: (preview ? playback.previewHeight : screen.height) * scale,
                margin: 'auto',
                position: 'relative',
              }}
            >
              <div
                className={'fs-frame'+(picking?' fs-picking':'')}
                data-dropdown-boundary=""
                style={{
                  width: screen.width,
                  height: preview ? playback.previewHeight : screen.height,
                  background: screen.background,
                  transform: 'scale(' + scale + ')',
                }}
                onClick={(ev) => {
                  if (!comments) return;
                  const rect = ev.currentTarget.getBoundingClientRect();
                  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-layer]')?.dataset.layer;
                  pin({
                    xPct: ((ev.clientX - rect.left) / rect.width) * 100,
                    yPct: ((ev.clientY - rect.top) / rect.height) * 100,
                    layerId: el || screen.id,
                    layerLabel: screen.elements.find((n) => n.id === el)?.name || screen.name,
                  });
                }}
              >
                {(preview ? playback.previewElements : screen.elements).map((e) => {
                  if (hidden.has(e.id) || (e.parent && hidden.has(e.parent))) return null;
                  if (preview && !playback.shown(e)) return null;
                  const row = e.id.match(/\/(?:row|status|open)(\d+)$/);
                  if (
                    preview &&
                    filter &&
                    row &&
                    !screen.elements
                      .find((n) => n.id === screen.id + '/row' + row[1])
                      ?.text.toLowerCase()
                      .includes(filter)
                  )
                    return null;
                  const props = {
                    value: playback.value(e),
                    onChange: (ev: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
                      if (e.action === 'filter') playback.resetPage();
                      setValues({ ...values, [e.id]: ev.target.value });
                    },
                  };
                  return (
                    <div
                      key={e.id}
                      data-layer={e.id}
                      onPointerDownCapture={picking?ev=>{ev.preventDefault();ev.stopPropagation()}:undefined}
                      onClickCapture={picking?ev=>{
                        ev.preventDefault();ev.stopPropagation();
                        chooseNode(fieldAt(ev,e));
                      }:undefined}
                      onPointerMove={picking?ev=>hoverNode(fieldAt(ev,e).id):undefined}
                      onPointerLeave={picking?()=>hoverNode(''):undefined}
                      data-fig-overlay={e.hints?.overlay||(e.hints?.serviceMenu?'service':undefined)}
                      className={
                        'fs-element' +
                        (e.shadow && !e.nativePreview ? ' fs-shadow' : '') +
                        (!preview && node === e ? ' selected' : '')
                      }
                      style={{
                        left: e.x,
                        top: preview ? playback.top(e) : e.y,
                        width: e.width,
                        height: e.height,
                        background: e.nativePreview ? 'transparent' : e.iconPng
                          ? 'center / contain no-repeat url(data:image/png;base64,' + e.iconPng + ')'
                          : preview
                            ? playback.markerFill(e)
                            : e.fill,
                        boxSizing: 'border-box',
                        border: !e.nativePreview && e.borderWidth
                          ? e.borderWidth +
                            'px solid ' +
                            (e.choice && preview
                              ? (screen.elements.find(
                                  (c) =>
                                    c.choice?.key === e.choice!.key &&
                                    c.choice?.selected === playback.active(e),
                                )?.border ?? e.border)
                              : e.border)
                          : undefined,
                        pointerEvents:
                          preview &&
                          !comments &&
                          (e.iconPng || screen.elements.some((c) => c.choice && c.id === e.parent))
                            ? 'none'
                            : undefined,
                        color: e.color,
                        borderRadius: e.nativePreview ? 0 : e.radius,
                        fontSize: e.fontSize,
                        fontWeight: e.fontWeight,
                        justifyContent:
                          e.align === 'right'
                            ? 'end'
                            : e.align === 'left'
                              ? 'start'
                              : e.kind === 'button'
                                ? 'center'
                                : 'start',
                        cursor: comments ? 'crosshair' : preview ? 'default' : 'pointer',
                      }}
                      onClick={() => {
                        if (!preview) select(e.id);
                      }}
                    >
                      {e.nativePreview ? (
                        <NativeSymbolPreview element={preview ? playback.cardFor(e) : e}
                          actionDisabled={e.hints?.overlay || e.hints?.serviceMenu ? playback.menuDisabled :
                            playback.disabled(e) ? (_, action) => action === 'activate' : undefined}
                          playback={preview&&!comments ? {errors:playback.recordErrors,states:playback.cardStates(e),value:playback.value,visible:playback.slotVisible,label:playback.controlLabel,locked:playback.locked,pressed:playback.pressed,options:playback.options,change:(field,value)=>{
  if(field.action==='filter'||field.hints?.pageSize) playback.resetPage();
  setValues(prev=>({...prev,[field.id]:value}));
},play,page:playback.page}:undefined}
                          onAction={preview && !comments && (e.kind === 'button' || e.action || e.command || e.destination || e.nativePreview.controls.some(c=>c.link)) ? (_,link) => {
                            if(!link)return play(e);
                            const {operation,action,hints,target,command,...origin}=e;
                            play({...origin, ...link, ...(hints?.overlay||hints?.serviceMenu?{hints:{...hints, overlay:hints?.overlay??'service'}}:{}), text:link.label, ...(link.target?{action:'navigate' as const}:{}),
                              ...(hints?.peer===link.target&&link.target?{hints:{templateStage:'previous'}}:{})});
                          } : undefined}
                        />
                      ) : preview && !comments && e.choice ? (
                        <button
                          aria-label={e.choice.value}
                          aria-pressed={playback.active(e)}
                          disabled={e.readonly}
                          onClick={() => playback.pick(e)}
                        />
                      ) : preview && !comments && e.kind === 'button' ? (
                        <button
                          style={
                            e.align
                              ? { justifyContent: e.align, padding: 0, textAlign: e.align }
                              : { paddingInline: 4 }
                          }
                          aria-pressed={playback.caseChecked(e)}
                          disabled={playback.disabled(e) || (!!e.destination && (!journey || busy))}
                          onClick={() => play(e)}
                        >
                          {e.caseName && (
                            <span
                              aria-hidden="true"
                              style={{
                                color: playback.caseChecked(e)
                                  ? 'var(--fig-checked)'
                                  : 'var(--fig-unchecked)',
                                marginRight: 8,
                              }}
                            >
                              {playback.caseChecked(e) ? '☑' : '☐'}
                            </span>
                          )}
                          {e.text}
                        </button>
                      ) : preview && !comments && e.kind === 'input' ? (
                        e.dataKey === 'YAML' ? (
                          <textarea
                            readOnly={playback.locked(e)}
                            aria-label="YAML"
                            placeholder={e.text}
                            value={props.value}
                            onChange={(ev) => setValues({ ...values, [e.id]: ev.target.value })}
                          />
                        ) : (
                          <input
                            readOnly={playback.locked(e)}
                            aria-label={e.name}
                            placeholder={e.text}
                            {...props}
                          />
                        )
                      ) : preview && !comments && !playback.locked(e) && e.kind === 'select' ? (
                        <WorkbenchDropdown
                          value={props.value ?? ''}
                          ariaLabel={e.name}
                          options={(e.options ?? []).map((value) => ({
                            value,
                            label: value,
                          }))}
                          onChange={(value) => {
                            if (e.action === 'filter') playback.resetPage();
                            setValues({ ...values, [e.id]: value });
                          }}
                        />
                      ) : (
                        <span style={e.readonly ? { paddingLeft: 10 } : undefined}>
                          {preview && playback.locked(e) && e.kind === 'select'
                            ? playback.value(e)
                            : preview &&
                                e.dataKey &&
                                Object.hasOwn(record, e.dataKey) &&
                                !playback.paged &&
                                !screen.elements.some((n) => n.action === 'filter')
                              ? record[e.dataKey]
                              : preview
                                ? playback.text(e)
                                : e.text}
                        </span>
                      )}
                      {showLinks&&parent===e&&node&&<FigNodeHighlight selected scale={scale}
                        field={node===e?undefined:node} offset={playback.top(e)}/>}
                      {picking&&hover&&hover!==selected&&(hover===e.id||e.nativePreview?.fields?.some(f=>f.id===hover))&&
                        <FigNodeHighlight selected={false} scale={scale} field={e.nativePreview?.fields?.find(f=>f.id===hover)}
                          offset={playback.top(e)}/>}
                      {!preview && e.nativePreview?.fields?.filter(field =>
                        field.component && doc.handoffIndex?.[field.id] !== undefined &&
                        field.width > 0 && field.height > 0
                      ).sort((a,b)=>b.width*b.height-a.width*a.height).map(field=>
                        <button type="button" key={field.id}
                          data-handoff={field.id}
                          className="fs-part"
                          aria-label={'查看组件属性 · '+field.name}
                          aria-pressed={field.id === selected}
                          style={{top:field.y,left:field.x,width:field.width,height:field.height}}
                          onClick={event=>{event.stopPropagation();select(field.id)}}/>
                      )}
                    </div>
                  );
                })}
                {comments &&
                  pins
                    .filter((p) => p.reqId === req && p.screenId === screenId)
                    .map((p) => (
                      <em key={p.id} title={p.body} style={{ left: p.xPct + '%', top: p.yPct + '%' }}>
                        {p.pinNumber}
                      </em>
                    ))}
                {comments && anchor && <em style={{ left: anchor.xPct + '%', top: anchor.yPct + '%' }}>+</em>}
              </div>
            </div>
          </main>
          <footer>
            <button onClick={() => setZoom(Math.max(0.2, scale - 0.1))}>−</button>
            {Math.round(scale * 100)}%<button onClick={() => setZoom(Math.min(3, scale + 0.1))}>＋</button>
            <button onClick={() => setZoom(0)}>适配</button>
            {compact&&<a title="独立预览" aria-label="独立预览" href={readOnly?reviewUrl.href:reviewUrl.href.replace(/&figReview=\d+/, '')} target="_blank" rel="noopener">↗</a>}
            <span role="status">{notice || (preview && playback.taskFormNotice) ||
              (preview && playback.templateReadonly ? '只读 · 请从列表选择工作空间模板后编辑' : '')}</span>
            {doc.conflicts.length > 0 && (
              <span title={doc.conflicts.join(', ')}>{doc.conflicts.length} 个图层待核对</span>
            )}
          </footer>
          {!preview && (
            <aside className="fs-right">
              <h4>组件交付</h4>
              {mode==='交付'&&review===null&&!publicView&&doc.requirement&&<FigDeliveryPanel
                key={url+'/'+doc.revision+'/'+embed?.baseline} doc={doc} baseline={embed?.baseline} previewUrl={reviewUrl.href} headers={headers} url={url} requirement={req} stale={!!embed?.stale}
                compare={embed?(revision)=>{setMode('预览');embed.comparison.select(revision);if(!embed.diff)embed.onDiff();}:undefined}
              />}
              {doc.sceneLibrary && (
                <FigScenes
                  key={screen.id}
                  library={doc.sceneLibrary}
                  composition={screen.scene?.composition}
                  screen={screen.id}
                  save={() =>
                    download(
                      'data:application/json;charset=utf-8,' +
                        encodeURIComponent(JSON.stringify(doc.sceneLibrary, null, 2)),
                      req + '-scenes.json',
                    )
                  }
                />
              )}
              {mode === '交付' && (
                <button
                  onClick={() =>
                    download(
                      'data:application/json;charset=utf-8,' +
                        encodeURIComponent(
                          JSON.stringify(
                            doc.handoff ?? [],
                            null,
                            2,
                          ),
                        ),
                      req + '.json',
                    )
                  }
                >
                  下载组件规格
                </button>
              )}
              {!readOnly && node === parent && node?.component && (node.kind !== 'panel'||node.hints?.nativeSymbol===true) && review===null && !publicView && (
                <FigComponents
                  key={node.id + '/' + doc.revision}
                  node={node}
                  nodes={nodes}
                  busy={busy}
                  save={(op) =>
                    void request({ ...op, action: 'component', expected: doc.revision, id: node.id })
                  }
                />
              )}
              {node?.librarySource && (
                <details>
                  <summary>
                    组件来源 · {node.librarySource.symbolId ? 'Sketch Symbol' : node.librarySource.groupId ? 'Sketch 原稿分组' : 'DCE6 Preview'}
                  </summary>
                  <p>{node.librarySource.master}</p>
                  <p>
                    {node.librarySource.key} · {node.librarySource.revision}
                  </p>
                  {node.librarySource.symbolId && <code>{node.librarySource.symbolId}</code>}
                </details>
              )}
              {node && node !== parent && parent?.component && (
                <button type="button" onClick={()=>select(parent.id)}>返回 {parent.component}</button>
              )}
              {selectedSpec ? (
                <pre aria-label="前端组件属性">{JSON.stringify(selectedSpec,null,2)}</pre>
              ) : (
                <p>{node ? '该图层暂无前端组件映射。' : '点选组件查看属性与事件。'}</p>
              )}
            </aside>
          )}
          {comments && (
            <aside className="fs-right">
              <h4>评论 · v{doc.revision}</h4>
              {anchor ? (
                <>
                  <p>{anchor.layerLabel}</p>
                  <textarea
                    autoFocus
                    value={body}
                    placeholder="添加评论"
                    onChange={(e) => write(e.target.value)}
                  />
                  <button
                    className="on"
                    disabled={!body.trim() || busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const result = await createWorkbenchPin(
                          project,
                          {
                            reqId: req,
                            screenId,
                            ...anchor,
                            body,
                          },
                          headers,
                        );
                        setPins([...pins, result.pin]);
                        write('');
                        pin(undefined);
                      } catch (e) {
                        fail(e);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    发送评论
                  </button>
                </>
              ) : (
                <p>点击画板标记位置</p>
              )}
              {thread.map((p) => (
                <section key={p.id}>
                  <strong>
                    #{p.pinNumber} {p.author}
                  </strong>
                  {p.screenId !== screenId && <small>来自 v{p.screenId.split('/')[1]}</small>}
                  <p>{p.body}</p>
                  {p.replies.map((r) => (
                    <p key={r.id}>{r.body}</p>
                  ))}
                  <form
                    onSubmit={async (event) => {
                      event.preventDefault();
                      if (!reply[p.id]?.trim() || busy) return;
                      setBusy(true);
                      try {
                        const result = await replyWorkbenchPin(project, p.id, reply[p.id]!, headers);
                        setPins((current) => current.map((n) => (n.id === p.id ? result.pin : n)));
                        setReply((current) => ({ ...current, [p.id]: '' }));
                      } catch (error) {
                        fail(error);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <textarea
                      aria-label="回复评论"
                      value={reply[p.id] ?? ''}
                      onChange={(e) => setReply({ ...reply, [p.id]: e.target.value })}
                    />
                    <button disabled={busy || !reply[p.id]?.trim()}>回复</button>
                  </form>
                  {review === null && (
                    <button
                      onClick={() =>
                        patchWorkbenchPin(project, p.id, { resolved: !p.resolved }, headers)
                          .then((r) => setPins(pins.map((n) => (n.id === p.id ? r.pin : n))))
                          .catch(fail)
                      }
                    >
                      {p.resolved ? '重新打开' : '解决'}
                    </button>
                  )}
                </section>
              ))}
            </aside>
          )}
        </>
      )}
    </div>
  );
}
