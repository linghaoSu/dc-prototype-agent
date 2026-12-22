import { canTransition, formRecord, transitionRecord } from './FigRecords';
import { presetCards, presetParameters } from './FigPresets';
import {deploymentFrame, deploymentValues, roleSlots, roles, serviceNameFromModel} from './FigDeploymentState';
import {FigInteraction} from './FigInteraction';
import {cardSource,monitorServices,retainCard,serviceActionAllowed,serviceStates as projectedStates,upcoming,finishedService} from './FigServices';
import {projectResults} from './FigResultRows';
import {fitDialogLayer,projectScaleRows} from './FigDialog';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useState, useEffect, useMemo } from 'react';
import type { FigElement, FigScreen, FigCommand } from '@open-design/contracts';
import { Deployment, validateDeployment } from './FigDeployment';
import { useTableMenu } from './useTableMenu';
import { stringify } from 'yaml';
import { config, workspaceTemplate } from './FigConfiguration';

import { historyKey, taskForm, receiveTask, replaceTask, resumeTask, serviceForTask, taskVersion,
type JourneyMemory, type Row, type Tables } from './FigTasks';
const labels: Record<FigCommand, string> = {
  changeStatus:'更改状态', confirmStatus:'确认变更',
  deployment: '模型与资源配置',
  monitor: '运行监控',
  kpanda: '前往 Kpanda',
  logs: '查看日志',
  actions: '操作',
  delete: '删除',
  duplicate: '复制任务',
  retry: '重新执行',
  pause: '暂停',
  resume: '启动',
  sync: 'Sync 恢复',
  topology: '角色与资源配置',
  results: '测试项结果',
  upload: '导入 YAML 文件',
  report: '下载报告',
  cases: '功能用例',
  resources: '资源列表',
  yaml: '查看 YAML',
  rollback: '回滚版本',
  copy: '访问方式',
  nextPage: '下一页',
  prevPage: '上一页',
  filters: '筛选',
  publish: '服务发布',
  complete: '模拟完成',
};
function destination(base: string | undefined, params: Row) {
  if (!base) return;
  try {
    const url = new URL(base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
    for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
    return url.href;
  } catch {
    return;
  }
}
function records(screen: FigScreen) {
  return screen.elements
    .filter((e) => e.rowIndex !== undefined)
    .map((row) => {
      const cells = screen.elements.filter((e) => e.parent === row.id && e.dataKey);
      const values:Row={...row.dataset,...Object.fromEntries(cells.map(c=>[c.dataKey!,c.text]))};
      if(values.模板类型){
        values.来源=values.模板类型.includes('自定义')?'工作空间':'全局内置';
        const gpu=values.资源配置?.match(/\b([AH]\d{2,3})\b/);
        if(gpu){values.GPU类型='英伟达'; values.GPU型号=gpu[1]!;}
      }
      if(row.hints?.historyRow && values.状态)values.版本=values.状态;
      return values;
    });
}
function identity(row: Row) {
  return row.任务名称 || row.服务名称 || row.模板名称 || row.资源名称 || row.版本 || '';
}
export function useFigPlayback(
  sourceScreens: FigScreen[],
  activeScreen: FigScreen | undefined,
  revision: number | undefined,
  values: Row,
  setValues: (v: Row) => void,
  go: (s: string) => void,
  message: (s: string) => void,
  session: {
    req: string;
    launch?: URLSearchParams | undefined;
    states?: FigScreen[] | undefined;
    memory?: JourneyMemory;
    related?: (target:'services' | 'templates') => Promise<{screen: FigScreen;tables?: Tables} | undefined>;
    arrival?: { target: NonNullable<FigElement['destination']>; payload?: Row };
    visit?: (target: NonNullable<FigElement['destination']>, payload?: Row) => Promise<void>;
  },
) {
  const screens=useMemo(()=>[...sourceScreens,...(session.states??[]).filter(s=>s.scene?.deployment)].map(s=>({
    ...s, elements:s.elements.flatMap(e=>[e,...(e.nativePreview?.fields??[])]),
  })),[sourceScreens,session.states]);
  const screen=screens.find(s=>s.id===activeScreen?.id);
  const alternate = activeScreen?.elements.find(e=>e.hints?.section==='ServiceTopology')?.links?.[0]?.target;
  const linkedMenu = alternate ? sourceScreens.find(s=>s.id===alternate)?.elements.find(e=>e.hints?.serviceMenu) : undefined;
  const menu=useTableMenu(activeScreen,revision,linkedMenu,sourceScreens);
  const initialRows=useMemo(()=>{
    const source=new Map(screens.map(s=>[s.id,records(s)]));
    // Bind topology counts to the actual service title, never to the first
    // matching display name when the artboard contains duplicates.
    const entries=Array.from(source.values()).flat().filter(r=>r.服务名称);
    for (const page of screens){
      const summary=page.elements.find(f=>f.hints?.section==='ServiceTopology');
      if(!summary)continue;
      const title=page.elements.find(f=>f.name==='服务名称'&&f.text.startsWith('模型服务：'))?.text;
      const matches=entries.filter(item=>'模型服务：'+item.服务名称===title);
      if(matches.length!==1)continue;
      const fields=summary.nativePreview?.fields??[];
      for(const field of fields.filter(f=>f.name==='资源健康')){
        const name=fields.find(f=>f.hints?.topologyIndex===field.hints?.topologyIndex&&f.name==='角色')?.text;
        const count=field.text.match(/(\d+)\s*总量/)?.[1];
        if(!name||!count)continue;
        const role=name.replace(/^prefill$|^decode$/i,m=>m[0]!.toUpperCase()+m.slice(1).toLowerCase());
        matches[0]![role+' 实例数']??=count;
      }
    }
    return source;
  },[screens]);
  const [advanced, setAdvanced] = useState<Row>({});
  const [tables, setTables] = useState<Tables>({});
  // Load only a single accessible service list from this project. Shared
  // reviews are isolated and never receive a lookup function.
  const createTask = taskForm(screens, false);
  const editTask = taskForm(screens, true);
  const hasTestForm = !!(createTask || editTask);
  // A task's own snapshot cannot tell us whether the service was updated
  // during this journey. Guard the first render, including revision switches.
  const lookupKey = hasTestForm && session.related ? session.req + '/' + revision : undefined;
  const [lookup, setLookup] = useState<{
    key: string;
    directory?: { rows: Row[]; tables: Tables | undefined };
    failed?: boolean;
  }>();
  const currentLookup = lookupKey && lookup?.key === lookupKey ? lookup : undefined;
  const directory = currentLookup?.directory;
  const serviceNotice = lookupKey && !currentLookup ? '正在核对服务版本' :
    currentLookup?.failed ? '无法核对服务版本，请重新打开原型' : '';
  const taskFormNotice = screen && (screen === createTask || screen === editTask) ? serviceNotice : '';
  useEffect(() => {
    setLookup(undefined);
    if (!lookupKey || !session.related) return;
    let cancelled = false;
    session.related('services').then(result => {
      if (cancelled) return;
      if (!result) {
        setLookup({ key: lookupKey });
        return;
      }
      const { screen, tables } = result;
      const rows = tables?.[screen.id] ?? records({
        ...screen,
        elements: screen.elements.flatMap(e => [e, ...(e.nativePreview?.fields ?? [])]),
      });
      setLookup({ key: lookupKey, directory: { rows, tables } });
    }).catch(() => {
      if (cancelled) return;
      setLookup({ key: lookupKey, failed: true });
      message('无法核对关联的模型服务，请重新打开原型后重试');
    });
    return () => { cancelled = true; };
  }, [lookupKey]);
  const [workspace, setWorkspace] = useState<Row[]>([]);
  const hasPresets = screen?.elements.some(field=>field.hints?.hydraTemplate);
  useEffect(() => {
    setWorkspace([]);
    if (!hasPresets || !session.related) return;
    let stopped = false;
    session.related('templates').then(result => {
      if (stopped || !result) return;
      const { screen, tables } = result;
      const list = tables?.[screen.id] ?? records({
        ...screen,
        elements: screen.elements.flatMap(e=>[e,...(e.nativePreview?.fields ?? [])]),
      });
      setWorkspace(list.filter(row => row.来源 === '工作空间'));
    }).catch(() => { if(!stopped) message('无法读取工作空间模板，仅显示当前 FIG 已有的模板'); });
    return () => { stopped = true; };
  }, [session.req, revision, hasPresets]);
  const [current, select] = useState<{ row: Row; table: string; owner?:Row }>();
  const [modal, open] = useState<{ kind: FigCommand; node: FigElement }>();
  const [chosen, choose] = useState<string[]>();
  const [confirm, setConfirm] = useState('');
  const [filters, filter] = useState<Row>({});
  const [filtersOpen,toggleFilters]=useState(true);
  const [requestedOffset, move] = useState(0);
  const [resource, setResource] = useState('Pod');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [validateRecord, setValidateRecord] = useState(false);
  useEffect(() => { setValidateRecord(false); }, [screen?.id, revision]);
  useEffect(() => {
    const cacheKey = session.req + '/' + revision;
    const saved = {...session.memory?.get(cacheKey)};
    const transfer = session.arrival?.payload;
    const isDeployment = session.arrival?.target === 'deploy';
    setAdvanced({});
    if(screen && session.launch && screen.elements.some(e=>e.hints?.hydraTemplate)){
      const keys:Row={'模型访问名称':'hydraModel','搜索模型名称':'hydraModel','集群':'hydraCluster','命名空间':'hydraNamespace','PVC名称':'hydraPvc','模型子路径':'hydraPath'};
      const incoming:Row={};
      for(const f of screen.elements){
        const query=f.dataKey && keys[f.dataKey];
        const value=query && session.launch.get(query)?.trim();
        if(value && value.length<=256)incoming[f.id]=value;
      }
      if(Object.keys(incoming).length)setValues(incoming);
    }
    if (screen && transfer && isDeployment) {
      try {
        const preset = presetParameters(transfer);
        setAdvanced(preset);
        setValues(deploymentValues(screen,preset,{}));
      } catch {
        message('无法解析所选模板的 YAML，未应用参数');
      }
    }
    const detail=session.arrival?.target==='testDetail';
    const editing=session.arrival?.target==='editTest';
    const copy=session.arrival?.target==='createTest';
    if(screen && transfer && (copy || editing)){
      setValues(Object.fromEntries(screen.elements.filter(e=>e.dataKey && transfer[e.dataKey]!==undefined)
        .map(e=>[e.id,transfer[e.dataKey!]!+(copy&&e.dataKey==='任务名称'?'-副本':'')])));
      setAdvanced(transfer);
    }
    if (screen && transfer && !isDeployment && !detail && !editing && !copy) {
      const existing = saved[screen.id] ?? records(screen);
      if (existing.some((r) => identity(r) === identity(transfer))) message('名称已存在，未新增记录');
      else {
        saved[screen.id] = [transfer, ...existing];
        message('已提交 · 模拟操作');
      }
    }
    const source=screens.find(s=>s.elements.some(n=>n.dataset?.任务名称 && n.rowIndex!==undefined));
    if((detail||editing)&&transfer&&source){
      saved[source.id]=receiveTask(saved[source.id]??initialRows.get(source.id)??[],transfer);
      select({row:transfer,table:source.id});
    } else select(undefined);
    setTables(saved);
    choose((editing || copy) && transfer?.用例 !== undefined ? transfer.用例.split('|').filter(Boolean) : undefined);
    open(undefined);
    filter({});
    move(0);
  }, [revision]);

  useEffect(() => {
    move(0);
    filter({});toggleFilters(true);
  }, [screen?.id]);
  const elements = screen?.elements ?? [];
  const rows = elements.filter((e) => e.rowIndex !== undefined);
  const getRows = (s: FigScreen) => tables[s.id] ?? initialRows.get(s.id) ?? [];
  const group=screen?.scene?.records?.group;
  const listPage = screens.find(s => s.scene?.records?.view === 'list' && s.scene.records.group===group);
  const flow = listPage?.scene?.records;
  const recordRows = listPage ? getRows(listPage) : [];
  const focused = flow && current?.table === listPage?.id && current
    ? recordRows.find(r => r[flow.key] === current.row[flow.key])
    : recordRows[0];
  const canChange = !!flow && canTransition(flow, focused) && !!session.states?.some(s => s.scene?.state === 'confirm');
  const templateOverview=elements.some(n=>n.hints?.templateOverview===true);
  const editingTemplate =
    elements.some((n) => n.hints?.editTemplate === true) ||
    (elements.some((n) => n.operation === 'update') && elements.some((n) => n.dataKey === '模板名称'));
  const templateReadonly = editingTemplate && current?.row.来源 !== '工作空间';
  const history = screens.find((s) => s.elements.some((e) => e.command === 'rollback'||e.hints?.historyRow));
  const services = screens.find((s) =>
    s.elements.some(
      (e) =>
        e.rowIndex !== undefined &&
        (e.dataset?.资源状态||e.hints?.collection) &&
        s.elements.some((c) => c.parent === e.id && c.dataKey === '服务名称'),
    ),
  );
  const serviceRows = services ? getRows(services) : [];
  const operation=upcoming(serviceRows);
  useEffect(()=>{
    if(!operation||!services)return;
    const {row,due}=operation,table=services.id;
    const timer=window.setTimeout(()=>{
      const next=finishedService(row);
      setTables(saved=>{
        if(!saved[table]?.includes(row))return saved;
        const updated={...saved,[table]:saved[table]!.flatMap(item=>item!==row?[item]:next?[next]:[])};
        if(!next)delete updated[historyKey(row)];
        return updated;
      });
      select(selection=>selection?.row===row ? next?{...selection,row:next}:undefined :
        selection?.owner===row&&next ? {...selection,owner:next}:selection);
    },Math.max(0,due-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[operation?.row,operation?.due,services?.id]);
  const service = (current?.table===services?.id && current?.row && serviceRows.includes(current.row)?current.row:current?.owner) ?? serviceRows.find((r) => r.服务名称 === (current?.row.所属服务??current?.row.服务名称)) ?? serviceRows[0];
  const scopedTasks=screen?.elements.some(e=>e.destination==='testDetail');
  function withOwner(task: Row) {
    if(!scopedTasks||!service?.服务名称)return task;
    return {...task,目标服务:service.服务名称,集群:service.集群??'',命名空间:service.命名空间??''};
  }
  function versionFor(task:Row) {
    return taskVersion(withOwner(task),directory?.rows??serviceRows,directory?.tables??tables);
  }
  function snapshots(r: Row): Row[] {
    if (!history) return [];
    return (
      tables[historyKey(r)] ??
      records(history).map((version, i) => {
        const config = i ? { ...r, 实例数: version.实例数!, 镜像: version.镜像! } : r;
        if (i) delete config.YAML;
        return { ...version, YAML: !i && r.YAML ? r.YAML : stringify(config), 配置: JSON.stringify(config) };
      })
    );
  }
  function appendVersion(before: Row | undefined, after: Row) {
    const previous = before ? snapshots(before) : [];
    return {
      [historyKey(after)]: [
        {
          版本: 'v' + (previous.length + 1),
          状态: '当前版本',
          更新时间: new Date().toLocaleString('zh-CN'),
          更新时长: '未记录',
          配置: JSON.stringify(after),
          YAML: after.YAML || stringify(after),
        },
        ...previous.map((r) => ({ ...r, 状态: '已归档' })),
      ],
    };
  }
  const all = screen === history && service ? snapshots(service) : screen ? getRows(screen) : [];
  // Filter records before pagination so actions and detail navigation use the displayed row.
  const paged = elements.some((e) => e.hints?.resourceGrid || e.component === 'dao-pagination' || (e.rowIndex!==undefined&&e.hints?.collection===true));
  const query = paged
    ? elements.filter((e) => e.action === 'filter' && values[e.id] && values[e.id] !== e.text)
    : [];
  const items = all.filter(
    (r) =>
      Object.entries(filters).every(([key, v]) => !v || r[key] === v) &&
      query.every((e) =>
        e.kind === 'select'
          ? r[e.dataKey!] === values[e.id]
          : (flow?.search ? [r[flow.search]] : [identity(r),r.测试范围,r.状态,r.目标服务,r.模型名称]).some(v=>v?.toLowerCase().includes(values[e.id]!.trim().toLowerCase())),
      ),
  );
  const sizeField = elements.find(n=>n.hints?.pageSize===true);
  const pageSize = sizeField ? Math.min(100,Math.max(1,parseInt(value(sizeField),10)||rows.length)) : Math.max(1,rows.length);
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const emptyBody = flow && !items.length ? session.states?.find(s=>s.scene?.state==='empty') : undefined;
  const offset = Math.min(requestedOffset, (pageCount - 1) * pageSize);

  const resourceDetail = elements.some((e) => e.hints?.resourceDetail || e.command==='kpanda'&&!e.parent);
  const resources = resourceDetail
    ? screens.find((s) => s.elements.some((e) => e.dataKey === '资源名称'))
    : undefined;
  const row =
    (resourceDetail
      ? current?.row.资源名称
        ? current.row
        : ((resources && getRows(resources).find((r) => r.资源类型 === 'Pod')) ??
          Object.fromEntries(elements.filter((e) => e.dataKey).map((e) => [e.dataKey!, e.text])))
      : current?.row.资源名称&&!elements.some(e=>e.hints?.resourceGrid)?service:current?.row) ??
    (elements.some((e) => e.command === 'results') ? getRows(screens[0]!)[0] : undefined) ??
    {};
  const key = identity(row);
  const fields = elements.filter(
    (e) => e.dataKey && e.action !== 'filter' && ['input', 'select'].includes(e.kind),
  );
  const cases = elements.find((e) => e.caseGroups)?.caseGroups;
  const authoredCases=elements.filter(e=>e.caseName&&e.hints?.caseGroup);
  const choices = chosen ?? (authoredCases.length?authoredCases.filter(e=>e.hints?.checked).map(e=>e.caseName!):cases?.['基本功能']??[]);
  // Reuse a real placed normal/selected pair for every toggle. Moving
  // the contents into a slot preserves the edited location in the FIG.
  const caseStates=useMemo(()=>{
    const output=new Map<string,Record<string,{svg:string,from:string}>>();
    if(!chosen)return output;
    const list=screen?.elements.filter(e=>e.caseName&&typeof e.hints?.caseIndex==='number')??[];
    for(const f of list){
      const active=chosen.includes(f.caseName!);
      if(!f.parent||active===f.hints?.checked)continue;
      const peer=list.find(e=>e.hints?.checked===active);
      const svg=peer&&screen?.elements.find(e=>e.id===peer.parent)?.nativePreview?.svg;
      if(!svg)continue;
      const mapping=output.get(f.parent)??{};
      for(const part of ['check-','outline-']){
        mapping[part+f.hints?.caseIndex]={svg,from:part+peer.hints?.caseIndex};
      }
      output.set(f.parent,mapping);
    }
    return output;
  },[screen,chosen]);
  const groups = screens.flatMap((s) => s.elements).find((n) => n.caseGroups)?.caseGroups;
  const {results,testNames}=useMemo(()=>{
  const descriptions=new Map<string,string>();
  const codes=new Map<string,string>();
  for(const s of screens)for(const field of s.elements){
    if(field.caseName&&typeof field.hints?.caseDescription==='string')descriptions.set(field.caseName,field.hints.caseDescription);
    if(typeof field.hints?.caseTitle==='string'&&typeof field.hints.caseCode==='string')codes.set(field.hints.caseTitle,field.hints.caseCode);
  }
  const testNames = [
    '健康检查',
    ...(row.用例 === undefined ? (groups?.['基本功能'] ?? []) : row.用例.split('|').filter(Boolean)),
  ];
  const passed = new Set((row.已通过 ?? '').split('|'));
  const results = testNames
    .map((name) => {
      const ok = (name==='健康检查' && row.健康检查==='通过') || passed.has(name) || row.测试结果 === '通过';
      const done = ok || row.状态 === '已完成';
      return {
        name,
        code:codes.get(name)??'',
        content:descriptions.get(name)??(name==='健康检查'?'服务可达、鉴权有效、模型可用':name),
        group: name === '健康检查' ? name : groups?.['高级功能']?.includes(name) ? '高级功能' : '基本功能',
        state: done ? '已完成' : (row.状态 ?? '未执行'),
        result: ok ? '通过' : done ? '不通过' : '未完成',
        description: ok
          ? '符合预期'
          : done
            ? '响应与预期不符'
            : row.状态 === '错误'
              ? '请求超时'
              : '等待执行完成',
      };
    })
    .sort((a, b) => Number(b.state === '已完成') - Number(a.state === '已完成'));
  return {results,testNames};
  },[screens,row,groups]);
  const [scaleFrom,returnTo]=useState('');
  const {previewElements,previewHeight}=useMemo(()=>{
    const original=activeScreen?.elements??[];
    let previewHeight=activeScreen?.height??0;
    let reportDelta=0;
    let previewElements=original.map(e=>{
      if(e.hints?.section==='ScaleSimple'&&current?.row.服务名称&&service){
        return projectScaleRows(e,service,roles((service.推理模式??'').replace(/\s/g,''),service.编排框架?.toLowerCase()==='dynamo'?'Dynamo':'llm-d'));
      }
      if((e.hints?.section!=='TestDetails'&&e.hints?.section!=='ReportContent')||!current?.row.任务名称)return e;
      const projected=projectResults(e,results,current.row);
      previewHeight+=projected.delta;
      if(e.hints.section==='ReportContent')reportDelta=projected.delta;
      return projected.element;
    });
    if(reportDelta)previewElements=previewElements.map(e=>fitDialogLayer(e,reportDelta));
    if(linkedMenu)previewElements.push(linkedMenu);
    if(menu.linkedStatus)previewElements.push(menu.linkedStatus);
    return {previewElements,previewHeight};
  },[activeScreen,linkedMenu,menu.linkedStatus,results,current,service]);
  const scaleSheet=previewElements.find(e=>e.hints?.section==='ScaleSimple');

  const yamlEditor=elements.find(f=>f.dataKey==='YAML'&&f.parent&&elements.some(o=>o.id===f.parent&&o.hints?.section==='YamlEditor'));
  const [yamlPreview,showYaml]=useState<{from?:string,editor?:string,visible:boolean}>();
  const yamlOpen=!!yamlEditor&&(yamlPreview?.editor===yamlEditor.id?yamlPreview.visible:!screen?.scene?.deployment&&!current?.row.服务名称);
  const [monitorOpen,setMonitorOpen]=useState(true);
  useEffect(()=>{setMonitorOpen(true)},[screen?.id]);
  const monitorSearch=elements.find(e=>e.parent&&e.action==='filter'&&e.name==='搜索模型服务');
  const monitorTerm=monitorSearch?values[monitorSearch.id]?.trim().toLowerCase():'';
  const monitorOptions = monitorSearch && services
    ? monitorServices(elements, initialRows.get(services.id) ?? [], serviceRows, monitorTerm ?? '')
    : [];
  // With no interaction, the reference board includes part of a sixth
  // placeholder. It has no action or keyboard target. A live filter or
  // changed table uses only the bound options in the original slots.
  const authoredMenu = !monitorTerm && services && serviceRows === initialRows.get(services.id);
  function controlLabel(field: FigElement) {
    if (field.hints?.hydraTemplate) return presets.label(field);
    const index = field.hints?.monitorIndex;
    return typeof index === 'number' ? monitorOptions[index]?.name ?? field.name : field.name;
  }
  const topology=service?roles((service.推理模式??'').replace(/\s/g,''), service.编排框架?.toLowerCase()==='dynamo'?'Dynamo':'llm-d').filter(n=>n!=='routing proxy').reverse():[];
  if(topology.length===3)[topology[1],topology[2]]=[topology[2]!,topology[1]!];
  const selectedService=!!service && !!(current?.row.所属服务 || current?.row.服务名称);
  const serviceStates=useMemo(()=>{
    if(!selectedService||!services||!service)return;
    const seed=initialRows.get(services.id)??[];
    if(seed[0]===service)return;
    return projectedStates(service,seed,services,session.states);
  },[initialRows,service,services,selectedService,session.states]);
  function cardStates(e:FigElement){
    if (e.hints?.section === 'Base' && e.hints?.deployMethod === '预置模板' && e.nativePreview) return presets.states(e.nativePreview.svg);
    if(e.id.endsWith('/summary'))return serviceStates;
    const record=byParent.get(e.id);
    if(services&&services===screen&&record?.服务名称){
      const originals=initialRows.get(services.id)??[];
      if(!originals.includes(record))return projectedStates(record,originals,services,session.states,true);
    }
    return caseStates.get(e.id);
  }
  function serviceValue(e:FigElement):string {
    if (typeof e.hints?.monitorIndex === 'number') {
      const option = monitorOptions[e.hints.monitorIndex];
      return option ? (e.name === '服务名称' ? option.name : option.model) : e.text;
    }
    if(!service||!selectedService)return e.text;
    if(e.name==='监控服务')return service.服务名称??e.text;
    // The reference detail is already authored for the first row.
    if(services&&initialRows.get(services.id)?.[0]===service)return e.text;
    if(typeof e.hints?.topologyIndex==='number'){
      const role=topology[e.hints.topologyIndex];
      if(!role)return '';
      const prop=(k:string)=>service[role+' '+k]??service[k];
      const instances=Number(prop('实例数')||1);
      if(e.name==='角色')return role;
      if(e.name==='镜像')return prop('镜像')||'—';
      if(e.name==='资源健康')return (service.资源状态==='运行中'?instances:0)+' 正常 / '+instances+' 总量';
      if(e.name==='资源配置'){
        const parallel=['TP','DP','PP'].filter(k=>Number(prop(k))>1).map(k=>k+prop(k));
        if(['开启','true'].includes(prop('EP')??''))parallel.push('EP');
        const cards=Number(prop('单机卡数')||0)*Number(prop('节点数')||1);
        const count=cards?cards*instances:service.GPU数量;
        return [instances+' 副本',count&&count+' GPU '+(prop('GPU型号')||''),cards?'每副本 '+cards+' GPU':'',parallel.join(' ')].filter(Boolean).join('，');
      }
    }
    if(e.name==='服务地址')return service.服务地址||[service.服务名称+'-istio',service.命名空间,'svc'].filter(Boolean).join('.');
    if(e.name==='模型 ID')return service['模型 ID']||service.模型访问名称||'—';
    if(e.name==='访问路径'||e.name==='模型来源'||e.name==='挂载路径')return service[e.name]||e.text;
    return (e.hints?.prefix??'')+String(service[e.name]||'—');
  }
  function value(e: FigElement) {
    if (flow && e.hints?.recordValue && e.dataKey) return focused?.[e.dataKey] || '—';
    if (e.hints?.templateSlot) return presets.text(e);
    if(e.hints?.yamlPreview&&yamlEditor){
      if(values[yamlEditor.id]===undefined&&!current?.row.服务名称)return e.text;
      return values[yamlEditor.id]??current?.row.YAML??yamlEditor.text;
    }
    if(typeof e.hints?.countGroup==='string'){
      const items=authoredCases.filter(c=>c.hints?.caseGroup===e.hints?.countGroup);
      return '已选 '+items.filter(c=>choices.includes(c.caseName!)).length+'/'+items.length;
    }
    if(e.hints?.reportValue&&current?.row.任务名称){
      const task=current.row;
      const model=task.请求模型名||task.模型访问名称||task.目标服务||'—';
      const health=results.find(item=>item.name==='健康检查');
      const report:Row={
        标题:task.任务名称||'—',
        生成时间:'报告生成时间：'+(task.报告生成时间||'—'),
        模型:task.模型||model,
        请求模型名:model,
        '任务 ID':task['任务 ID']||task.任务名称||'—',
        健康检查:health?.result??'—',
        健康说明:health?.result==='通过'?health.content:health?.description??'—',
      };
      return report[e.name]||task[e.name]||'—';
    }
    if(e.hints?.reportPassed&&current?.row.任务名称){
      const group=results.filter(item=>item.group===e.name);
      const passed=group.filter(item=>item.result==='通过').length;
      return passed+' 项'+(group.length>passed?'　不通过 '+(group.length-passed)+' 项':'');
    }
    if(e.hints?.testValue&&current?.row.任务名称)return current.row[e.name]||'—';
    if(e.resultGroup && current?.row.任务名称){
      const group=results.filter(r=>r.group===e.resultGroup);
      return group.length?'通过 ('+group.filter(r=>r.result==='通过').length+')':'—';
    }
    if(e.hints?.resultTotal&&current?.row.任务名称)return '共 '+results.filter(r=>r.group===e.name).length+' 项';
    if(typeof e.hints?.liveText==='string')return e.hints.liveText;
    if(e.hints?.serviceData)return serviceValue(e);
    if(e.hints?.podData && current?.row.资源类型==='Pod'){
      const data=current.row[e.name] || service?.[e.name];
      if(data)return String(e.hints.prefix??'')+data;
    }
    if(e.kind==='text'&&!e.dataKey)return e.text;
    if(e.kind==='text'&&e.dataKey&&e.parent&&byParent.has(e.parent))return byParent.get(e.parent)?.[e.dataKey]??e.text;
    return values[e.id] ?? e.initialValue ?? (e.kind === 'select' ? e.text : '');
  }
  const form: Row = { ...advanced, ...Object.fromEntries(fields.map((e) => [e.dataKey!, value(e)])) };
  const choicesInFrame = elements.filter((e) => e.choice);
  for (const e of choicesInFrame) {
    const c = e.choice!;
    if (c.selected) form[c.key] = advanced[c.key] ?? c.value;
  }
  const method=elements.find(e=>e.hints?.deployMethod)?.hints?.deployMethod;
  if(typeof method==='string') form.部署方式=method;
  const templates=choicesInFrame.filter(e=>e.hints?.hydraTemplate);
  const incoming = session.arrival?.target==='deploy' ? session.arrival.payload : undefined;
  const presets = presetCards(templates, workspace, incoming, advanced.部署模板,
    Object.fromEntries(elements.filter(f=>f.action==='filter').map(f=>[f.name,value(f).trim()])));
  function slotVisible(e:FigElement){
    if (e.command === 'changeStatus' && flow?.transition?.hideWhenUnavailable) return canChange;
    if(selectedService&&services&&service!==initialRows.get(services.id)?.[0] && (e.hints?.optionalCapability||e.name==='增强能力'))return !!service?.增强能力;
    if(typeof e.hints?.topologyIndex==='number' && selectedService && !topology[e.hints.topologyIndex])return false;
    if (typeof e.hints?.monitorIndex === 'number') {
      return !!authoredMenu || !!monitorOptions[e.hints.monitorIndex];
    }
    if (e.hints?.templateTip) {
      const owner = templates.find(card=>card.choice?.value === e.hints?.templateTip);
      return !!owner && presets.visible(owner) && !presets.current(owner) && !presets.changed;
    }
    if (!e.hints?.hydraTemplate && !e.hints?.templateSlot) return true;
    return form.部署方式 === '预置模板' && presets.visible(e);
  }
  const chosenTemplate = presets.chosen;
  if (chosenTemplate && form.部署方式 === '预置模板') {
    form.部署模板 = presets.data(chosenTemplate).模板名称 ?? '';
  }
  function active(e: FigElement) {
    if(e.hints?.hydraTemplate)return e===chosenTemplate || e.id===chosenTemplate?.id;
    return !!e.choice && form[e.choice.key] === e.choice.value;
  }
  function switchMethod(nextMethod: string) {
    if(!screen || method===nextMethod || elements.some(e=>e.operation==='update'))return;
    const owner=screen.scene?.deployment?.owner ?? screen.id;
    const target=deploymentFrame(screens,owner,nextMethod);
    if(!target){message('找不到该部署方式的原稿画板');return;}
    const shared:Row={...form,部署方式:nextMethod};
    if(form.部署方式==='预置模板') shared.存储目录=form.模型子路径??'';
    if(form.部署方式==='通用模板') shared.模型子路径=form.存储目录??'';
    if(chosenTemplate?.choice) shared.部署模板=presets.current(chosenTemplate)?.模板名称 ?? chosenTemplate.choice.value;
    if(nextMethod==='导入 YAML'){
      const name=fields.find(f=>f.dataKey==='服务名称');
      if (name && values[name.id]===undefined && !advanced.服务名称)delete shared.服务名称;
    }
    setAdvanced(shared);
    setValues(deploymentValues(target,shared,values));
    open(undefined);
    showYaml(undefined);
    go(target.id);
  }
  function pick(e: FigElement) {
    if (!e.choice || e.readonly) return;
    if(e.choice.key==='部署方式')return switchMethod(e.choice.value);
    setAdvanced({ ...advanced, [e.choice.key]: e.choice.value });
    if (e.choice.value==='启动命令') open({ kind: 'deployment', node: e });
  }
  const deployment = typeof method==='string' || elements.some((e) => e.command === 'deployment');
  const grouped = new Map<string, string | undefined>();
  const roleNames = new Map<string, string>();
  const slotKeys = new Map<string, string>();
  if (deployment) {
    // Keep the FIG's compute and routing slots, rebinding only the roles in use.
    const assignments: Row = {};
    for (const [original, role] of roleSlots(form)) {
      const parent = screen!.id + '/role-' + original;
      grouped.set(parent, role);
      if (role) roleNames.set(screen!.id + '/role-title-' + original, role);
      for (const field of fields.filter((e) => e.parent === parent || e.hints?.role===original)) {
        const key = field.dataKey!;
        if (role) {
          const name = role + key.slice(original.length);
          slotKeys.set(field.id, name);
          assignments[name] = values[field.id] ?? advanced[name] ?? form[key]!;
        }
        delete form[key];
      }
    }
    Object.assign(form, assignments);
  }
  const importing = deployment && form.部署方式 === '导入 YAML';
  if (!importing && deployment) delete form.YAML;
  const visibleRows=items.slice(offset,offset+pageSize);
  const byParent = new Map(rows.map((n) => [n.id, visibleRows[n.rowIndex!]]));
  // Retain the source card (including icon and status variants) when
  // filtering or reordering. Only newly added records need new slot text.
  function cardFor(e:FigElement){
    if(!screen||!e.nativePreview||!e.hints?.collection||e.rowIndex===undefined)return e;
    const record=byParent.get(e.id);
    if(!record)return e;
    const originals=initialRows.get(screen.id)??[];
    const index=originals.indexOf(cardSource(record));
    if(index===e.rowIndex)return e;
    const original=rows.find(n=>n.rowIndex===index)??(e.hints?.historyRow?rows.find(r=>r.rowIndex!==undefined&&originals[r.rowIndex]?.状态===record.状态):undefined)??rows.find(n=>n.rowIndex!==undefined&&originals[n.rowIndex]?.来源===record.来源)??e;
    if(!original.nativePreview)return e;
    return {...e,nativePreview:{...original.nativePreview,fields:(original.nativePreview.fields??[]).map(f=>({
      ...f,id:e.id+'/'+String(f.hints?.slot),parent:e.id,
      ...(record.服务名称 && f.hints?.slot==='details'?{name:record.服务名称}:{}),
      ...(record.服务名称 && f.hints?.slot==='actions'?{name:'操作 '+record.服务名称}:{}),
    }))}};
  }
  function shown(e: FigElement) {
    if(e.hints?.dialog==='Yaml')return yamlOpen;
    if(e.hints?.section==='MonitoringSearch')return monitorOpen;
    if(e.hints?.collection&&e.id.endsWith('/filters'))return filtersOpen;
    if(typeof e.hints?.anchor==='string'){
       const anchor=rows.find(n=>n.id===e.hints?.anchor);
       if(!screen||!anchor||anchor.rowIndex===undefined||!byParent.has(anchor.id))return false;
       return byParent.get(anchor.id)===initialRows.get(screen.id)?.[anchor.rowIndex];
    }
    if(!menu.visible(e))return false;
    const slot = grouped.has(e.id) ? e.id : e.parent;
    if (slot && grouped.has(slot) && !grouped.get(slot)) return false;
    if (e.rowIndex !== undefined) return !!visibleRows[e.rowIndex];
    return !e.parent || !byParent.has(e.parent) || !!byParent.get(e.parent);
  }
  function markerFill(e: FigElement) {
    if (e.component !== 'dao-state-icon' || typeof e.hints?.field !== 'string') return e.fill;
    const palette = e.hints;
    const ink = (key: string) => (typeof palette[key] === 'string' ? palette[key] : e.fill);
    const state = byParent.get(e.parent ?? '')?.[e.hints.field];
    if (!state || state === '-') return 'transparent';
    if (['历史版本', '初始版本', '已归档'].includes(state)) return 'transparent';
    if (['通过', '已完成', '当前版本'].includes(state)) return ink('success');
    if (['暂停', '部分通过'].includes(state)) return ink('warning');
    if (['错误', '不通过', '执行异常'].includes(state)) return ink('error');
    return ink('default');
  }
  function text(e: FigElement) {
    if (paged && e.id.endsWith('/total')) return '总共 ' + items.length + ' 条';
    if (paged && e.id.endsWith('/page')) return 1 + Math.floor(offset / pageSize) + '   /   ' + pageCount;

    if (roleNames.has(e.id)) return roleNames.get(e.id)!;
    if (e.resultGroup && current) {
      const totals = new Map<string, number>();
      for (const r of results.filter((r) => r.group === e.resultGroup)) {
        const label = r.state === '已完成' ? r.result : r.state;
        totals.set(label, (totals.get(label) ?? 0) + 1);
      }
      return [...totals].map(([k, v]) => k + ' ' + v).join(' · ') || '未选择';
    }
    if (e.resultCell && current) {
      const r = results[e.resultCell.row];
      return r ? ([r.name, r.state, r.result, r.description][e.resultCell.column] ?? '') : '—';
    }
    if (e.id.endsWith('/section') && screen === history && service) return service.服务名称 ?? e.text;
    if (e.id.endsWith('/cases') && chosen) return '功能用例 · 健康检查 + ' + choices.length + ' 项';
    if (!e.dataKey || e.kind !== 'text') return e.text;
    if (e.parent && byParent.has(e.parent)) return byParent.get(e.parent)?.[e.dataKey] ?? '—';
    return row[e.dataKey] ?? e.text;
  }
  function update(patch: Row, remove = false, selection=current, pending?:'sync'|'delete') {
    const target = screens.find((s) => s.id === selection?.table);
    if (!target||!selection) return;
    // An original design can repeat the same example name on several
    // rows. An action is scoped to the selected record, not its label.
    const original=getRows(target);
    const index=original.indexOf(selection.row);
    if(index<0)return;
    const next = { ...selection.row, ...patch };
    if(target===services)retainCard(selection.row,next,pending);
    replaceTask(session.memory,selection.row,remove?undefined:next);
    setTables({
      ...tables,
      [target.id]: original.flatMap((r,i) => (i !== index ? [r] : remove ? [] : [next])),
    });
    select(remove ? (scopedTasks&&service&&services?{row:service,table:services.id}:undefined) :
        { table: target.id, row: next, ...(scopedTasks&&service?{owner:service}:{}) });
    move(0);
  }
  function navigate(target: string, r: Row | undefined, copy = false) {
    const route = screens.find((s) => s.id === target);
    if (!route) return;
    const update=r?.部署方式 && route.elements.some(el=>el.operation==='update'&&el.hints?.deployMethod);
    const dest=update ? deploymentFrame(screens,target,r!.部署方式!) : route;
    if(!dest){message('无法解析部署方式，请通过编辑 YAML 更新服务'); return;}
    showYaml(undefined);
    const next = { ...values };
    if(route.elements.some(e=>e.hints?.deployMethod)){
      for(const alt of screens.filter(s=>s.scene?.deployment?.owner===target || s.id===target))
        for(const field of alt.elements)delete next[field.id];
    }
    if(dest.elements.some(el=>el.hints?.section==='ScaleSimple')){
      returnTo(screen?.id??'');
      for(const id of Object.keys(next))if(id.startsWith(dest.id+'/'))delete next[id];
    }
    for (const e of dest.elements) {
      if (!e.dataKey || e.action === 'filter') continue;
      delete next[e.id];
      if (r?.[e.dataKey] !== undefined)
        next[e.id] = r[e.dataKey]! + (copy && e.dataKey === '任务名称' ? '-副本' : '');
      if (r && e.dataKey === 'YAML') next[e.id] = r.YAML ?? stringify(r);
    }
    if (r && dest.elements.some(f=>f.hints?.deployMethod)) Object.assign(next, deploymentValues(dest,r,next));
    choose(r?.用例 !== undefined ? r.用例.split('|').filter(Boolean) : undefined);
    setAdvanced(r ? { ...r } : {});
    setValues(next);
    open(undefined);
    go(dest.id);
  }
  function transfer(target: NonNullable<FigElement['destination']>, payload?: Row) {
    if (!session.visit) { message('请在项目预览中打开关联需求');return; }
    let outgoing = payload;
    let saved = tables;
    if(scopedTasks && screen && (target==='editTest'||target==='testDetail'||target==='createTest')){
      outgoing=withOwner(payload??{});
      if(target!=='createTest'&&payload){
        const linked=outgoing;
        saved={...tables,[screen.id]:getRows(screen).map(r=>r===payload?linked:r)};
        replaceTask(session.memory,payload,linked);
      }
    }
    if (revision !== undefined) session.memory?.set(session.req + '/' + revision, saved);
    void session.visit(target, outgoing);
  }
  function run(e: FigElement) {
    if (flow && listPage && screen?.scene?.records) {
      if (e.action === 'submit' && screen.scene.records.view === 'create') {
        const result = formRecord(flow, recordRows, fields, value);
        if ('error' in result) {
          setValidateRecord(true);
          message(result.errors ? '' : result.error);
          return true;
        }
        setTables({ ...tables, [listPage.id]: [result.record, ...recordRows] });
        select({ row: result.record, table: listPage.id });
        setValues({});
        filter({});
        move(0);
        go(listPage.id);
        message('已提交');
        return true;
      }
      if (e.command === 'changeStatus') {
        if (canChange && focused) {
          select({ row: focused, table: listPage.id });
          open({ kind: e.command, node: e });
        }
        return true;
      }
      const target = e.target && screens.find(s => s.id === e.target);
      if (target && target.scene?.records) {
        if(target.scene.records.placeholder){
          go(target.id);message('此组尚待生成，已保留跳转位置');return true;
        }
        if(typeof e.hints?.relatedField==='string'){
          const index=e.hints.visibleIndex;
          const row=typeof index==='number'?visibleRows[index]:e.parent?byParent.get(e.parent):undefined;
          const owner=screens.find(s=>s.scene?.records?.group===target.scene?.records?.group&&s.scene?.records?.view==='list');
          const match=owner&&row&&getRows(owner).find(r=>r.field0===row[e.hints!.relatedField as string]);
          if(!owner||!match){message('关联记录未找到，请核对来源名称');return true}
          select({row:match,table:owner.id});
        }else if (target.scene.records.view === 'detail') {
          const index = e.hints?.visibleIndex;
          const match = typeof index === 'number' ? visibleRows[index] : e.parent ? byParent.get(e.parent) : undefined;
          if (!match) { message('请先选择一条记录'); return true; }
          select({ row: match, table: listPage.id });
        }
        if (screen.scene.records.view === 'create' || target.scene.records.view === 'create') {
          const formPage = screen.scene.records.view === 'create' ? screen : target;
          const remaining = { ...values };
          for (const field of formPage.elements) if (field.hints?.recordField) delete remaining[field.id];
          setValues(remaining);
        }
        go(target.id);
        return true;
      }
    }
    if(scaleSheet&&e.parent===scaleSheet.id){
      const slot=e.hints?.slot;
      if(slot==='dismiss'||slot==='close'){
        if(scaleFrom||e.target)go(scaleFrom||e.target!);
        return true;
      }
      const targets=scaleSheet.nativePreview?.fields?.filter(f=>f.kind==='input')??[];
      if(typeof e.hints?.increment==='number'){
        const field=targets.find(f=>f.hints?.scaleRole===e.hints?.scaleRole);
        if(field){
          const count=Number(value(field));
          setValues({...values,[field.id]:String(Math.max(1,Number.isSafeInteger(count)?count+e.hints.increment:1))});
        }
        return true;
      }
      if(slot==='confirm'){
        if(!service||!services||!targets.length){message('请先选择模型服务');return true;}
        const patch:Row={资源状态:'更新中'};
        for(const f of targets){
          const amount=value(f).trim();
          if(!/^[1-9]\d*$/.test(amount)||!Number.isSafeInteger(Number(amount))){
            message(f.name+'必须为正整数');return true;
          }
          patch[f.hints?.scaleRole?f.dataKey!:'实例数']=amount;
        }
        update(patch,false,{row:service,table:services.id});
        setValues({});setAdvanced({});
        go(scaleFrom||services.id);
        message('已提交扩缩容 · 更新中');
        return true;
      }
    }
    if(e.hints?.closeYaml){
      if(yamlPreview?.from)go(yamlPreview.from);
      showYaml({editor:yamlEditor?.id??'',visible:false});
      return true;
    }
    if(yamlEditor&&e.command==='yaml'){
      try{config(form.YAML??'')}catch{message('YAML 格式错误');return true}
      showYaml({editor:yamlEditor.id,visible:true});
      return true;
    }
    if(e.hints?.monitorToggle){setMonitorOpen(!monitorOpen);return true;}
    if(e.hints?.monitorRefresh){
      setMonitorOpen(false);message('已刷新 · '+(service?.服务名称??'')+' · 模拟操作');return true;
    }
    if(typeof e.hints?.monitorIndex==='number'){
      const item = monitorOptions[e.hints.monitorIndex]?.row;
      if(services&&item){
        select({table:services.id,row:item});
        setMonitorOpen(false);
        if(monitorSearch)setValues({...values,[monitorSearch.id]:''});
      }else message('未关联模型服务');
      return true;
    }
    if(e.command==='copy' && e.hints?.copy){
      const field=elements.find(f=>f.hints?.serviceData && f.name===e.hints?.copy);
      if(field){
        const v=serviceValue(field);
        void navigator.clipboard?.writeText(v).then(()=>message('已复制'+field.name)).catch(()=>open({kind:'copy',node:e}));
        if(!navigator.clipboard)open({kind:'copy',node:e});
      }
      return true;
    }

    if(e.name==='复制当前模板参数至通用模板' && templates.length){
      if(!e.readonly){
        switchMethod('通用模板');
        message('已带入当前模板参数');
      }
      return true;
    }
    if(e.choice){
      if(e.hints?.hydraTemplate && slotVisible(e)){
        if (!screen || e.readonly) return true;
        const template = presets.data(e);
        try {
          const params = presetParameters(template);
          const next = { ...values };
          // Reapply the new template from its own record. Retain the model
          // and cluster chosen on this form, never the last preset's GPU.
          for (const f of fields) if (f.hints?.role) delete next[f.id];
          const keep = Object.fromEntries(Object.entries(advanced).filter(([k]) =>
            !/^(Prefill|Decode|Worker pool|model-server|frontend|llm-d router|routing proxy) /.test(k)));
          setValues(deploymentValues(screen,params,next));
          setAdvanced({...keep,...params,部署模板:presets.current(e)?.模板名称 ?? e.choice.value});
          message('已带入 '+template.模板名称);
        } catch {
          message('无法解析所选模板的 YAML，未应用参数');
        }
      }else pick(e);
      return true;
    }
    if(e.hints?.toggleFilters){toggleFilters(!filtersOpen);return true;}
    if(typeof e.hints?.filterKey==='string'&&typeof e.hints.filterValue==='string'){
      const {filterKey:key,filterValue:v}=e.hints;
      filter({...filters,[key]:filters[key]===v?'':v});move(0);return true;
    }
    if(screen&&menu.available){
      const index=menu.serviceMenu?0:typeof e.hints?.visibleIndex==='number'?e.hints.visibleIndex:rows.find(r=>r.id===e.parent)?.rowIndex;
      if(e.command==='actions'&&!e.hints?.overlay&&!e.dataKey&&index!==undefined){
        menu.open(index);
        return true;
      }
      if(e.hints?.overlay&&e.target){
        const record=menu.serviceMenu?service:menu.index===undefined?undefined:visibleRows[menu.index];
        if(record){select({table:menu.serviceMenu&&services?services.id:screen.id,row:record});navigate(e.target,record);}
        menu.close();return true;
      }
      if(e.hints?.overlay&&e.command){
        const record=menu.serviceMenu?service:menu.index===undefined?undefined:visibleRows[menu.index];
        if(!record||blocked(e.command,record))return true;
        if(e.command==='actions'){
          if(menu.serviceMenu&&!menu.linkedStatus){
            message('当前 FIG 缺少服务状态菜单');
            menu.close();return true;
          }
          menu.toggleStatus();return true;
        }
        menu.close();
        const picked={table:menu.serviceMenu&&services?services.id:screen.id,row:record};
        if(e.command==='resume'||e.command==='pause'){
          if(record.服务名称&&!record.任务名称){
            if(e.command==='pause'){select(picked);open({kind:'pause',node:e});}
            else update({资源状态:'更新中'},false,picked);
            return true;
          }
          update(e.command==='pause'?{状态:'暂停'}:resumeTask(record,versionFor(record)),false,picked);
          return true;
        }
        select(picked);
        if(e.command==='yaml'&&record.服务名称&&!record.任务名称){
          const page=screens.find(s=>s.elements.some(f=>f.hints?.section==='YamlEditor'));
          const editor=page?.elements.find(f=>f.dataKey==='YAML');
          if(page&&editor){
            navigate(page.id,record);
            showYaml({from:screen.id,editor:editor.id,visible:true});
            return true;
          }
        }
        if(e.command==='duplicate'){
          const dest=taskForm(screens,false);
          if(dest)navigate(dest.id,record,true);
          else transfer('createTest',record);
          return true;
        }
      }else menu.close();
    }
    if (e.target && e.hints?.templateStage === 'previous') {
      go(e.target);
      return true;
    }
    if (e.target && e.hints?.templateStage === 'yaml') {
      try {
        const parsed = config(form.YAML ?? '');
        if (
          !e.hints.editTemplate &&
          e.hints.importTemplate === true &&
          (!parsed.模型名称 || !parsed.编排框架 || !parsed.推理模式)
        ) {
          message('模板 YAML 必须包含 model、stack、mode 字段');
          return true;
        }
        if (e.hints.editTemplate && templateReadonly) {
          message('请先选择可编辑的工作空间模板');
          return true;
        }
        if (e.hints.editTemplate && current?.row) {
          const updates = { ...values };
          for (const n of screens.find((s) => s.id === e.target)?.elements ?? []) {
            if (n.dataKey && current.row[n.dataKey] !== undefined) updates[n.id] ??= current.row[n.dataKey]!;
          }
          setValues(updates);
        }
        setAdvanced({ ...advanced, YAML: form.YAML! });
        go(e.target);
      } catch {
        message('YAML 格式错误');
      }
      return true;
    }
    if (!templateOverview && e.hints?.templateStage === 'metadata') {
      const field = screens.find((s) => s.id === e.hints?.peer)?.elements.find((n) => n.dataKey === 'YAML');
      if (field) form.YAML = value(field);
      if (!form.YAML) {
        message('请先填写 YAML');
        return true;
      }
    }
    if(e.hints?.resetFilters===true){
      const next={...values};
      for(const n of elements)if(n.action==='filter')delete next[n.id];
      setValues(next);filter({});move(0);message('已刷新');return true;
    }
    const selected = typeof e.hints?.visibleIndex==='number'?visibleRows[e.hints.visibleIndex]:e.parent?byParent.get(e.parent):undefined;
    if (templateReadonly && (e.action === 'submit' || e.command === 'upload')) {
      message('请先选择可编辑的工作空间模板');
      return true;
    }
    if (e.caseName) {
      const name = e.caseName;
      choose(choices.includes(name) ? choices.filter((c) => c !== name) : [...choices, name]);
      return true;
    }
    if (e.destination) {
      const template = selected ?? current?.row ?? (screens[0] && getRows(screens[0])[0]);
      transfer(e.destination, e.destination === 'deploy' ? template : e.destination==='testDetail'?selected:undefined);
      return true;
    }
    if (!selected && !current && screens[0] && elements.some((n) => n.command === 'topology')) {
      const first = getRows(screens[0])[0];
      if (first) select({ row: first, table: screens[0].id });
    }
    if (selected && screen && screen !== history) {
      select({ table: screen.id, ...(selected.资源名称&&service?{owner:service}:{}), row: selected.资源名称&&service?.服务名称?{...selected,所属服务:service.服务名称}:selected });
      if(e.action==='navigate'&&selected.资源名称&&e.target){
        go(e.target);return true;
      }
    }
    if (e.command) {
      if(e.command==='report'&&e.hints?.slot==='download'){
        if(!blocked('report'))void pdf();
        return true;
      }
      if (e.command === 'nextPage' || e.command === 'prevPage') {
        const next = offset + (e.command === 'nextPage' ? pageSize : -pageSize);
        if (next >= 0 && next < items.length) move(next);
        else message(next < 0 ? '已经是第一页' : '已经是最后一页');
        return true;
      }
      setConfirm('');
      setSearch('');
      setStatus('');
      const node:FigElement=e.command==='actions'&&row.任务名称&&!e.commands?
        {...e,commands:['pause','resume','retry','duplicate','report','complete','delete']}:e;
      open({ kind: e.command, node });
      return true;
    }
    if (e.operation && e.target) {
      const dest = screens.find((s) => s.id === e.target);
      if (!dest) return true;
      const data = getRows(dest);
      if (deployment) {
        if(importing && form.YAML){
          try{
            const parsed=config(form.YAML);
            const name=e.operation==='update'?current?.row.服务名称:parsed.服务名称 || form.服务名称 || serviceNameFromModel(parsed.模型名称??'');
            if(!name){message('请在 YAML 中提供 serviceName 或模型名称');return true;}
            Object.assign(form,parsed,{服务名称:name});
          }
          catch{message('YAML 格式错误');return true;}
        }
        if (importing && !form.YAML) {
          message('请填写部署 YAML');
          return true;
        }
        if (form.服务名称 && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(form.服务名称)) {
          message('服务名称只能使用小写字母、数字和连字符，首尾不能为连字符');
          return true;
        }
        if ((form.服务名称 ?? '').length > 32) {
          message('服务名称最多 32 个字符');
          return true;
        }
        const issue = validateDeployment(form);
        if (issue) {
          message(issue);
          return true;
        }
      }
      if (deployment && form.部署模板) delete form.模板名称;
      const name = identity(form) || key;
      const editing = e.operation === 'update';
      // An update board can also open directly from the page tree. Its
      // locked service name identifies the original row in that case.
      if (editing && row.来源 === '全局内置' && row.模板名称) {
        message('全局内置模板为只读，请导入工作空间后编辑');
        return true;
      }
      const originalKey = editing && deployment ? form.服务名称 || key : key;
      // Built-in and workspace cards may share a display name. Keep
      // the selected row through both wizard steps. For a direct entry
      // use a name only if there is one unambiguous match.
      const matches=editing?data.filter(r=>identity(r)===originalKey):[];
      const original=editing&&current?.table===dest.id&&data.includes(current.row)
        ?current.row:matches.length===1?matches[0]:undefined;
      if(editing&&!original&&matches.length>1){
        message('存在同名记录，请从列表选择要编辑的记录');
        return true;
      }
      if (editing && deployment && !original) {
        message('请从模型服务列表选择要更新的服务');
        return true;
      }
      if (
        e.operation !== 'export' &&
        name &&
        (!original||identity(original)!==name) && data.some((r) => identity(r) === name)
      ) {
        message('名称已存在');
        return true;
      }
      if (Object.entries(form).some(([k, v]) => k.endsWith('实例数') && !!v && !/^[1-9]\d*$/.test(v))) {
        message('实例数必须为正整数');
        return true;
      }
      let parsed: Row = {};
      if (form.YAML) {
        try {
          parsed = config(form.YAML);
        } catch {
          message('YAML 格式错误');
          return true;
        }
      }
      const next: Row = { ...(editing ? (original ?? row) : {}), ...form, ...parsed };
      if (form.任务名称) {
        if (serviceNotice) {
          message(serviceNotice);
          return true;
        }
        const candidates=directory?.rows.filter(s=>s.状态==='可用');
        const target=candidates && serviceForTask(candidates,
          form.目标服务===advanced.目标服务?form:{目标服务:form.目标服务??''});
        if(candidates&&!target){
          message('请选择当前可用的目标服务');
          return true;
        }
        if(target)Object.assign(next,{集群:target.集群,命名空间:target.命名空间});
        const version=versionFor(next);
        Object.assign(next, {
          状态: '进行中',
          测试结果: '执行中',
          用例: choices.join('|'),
          已通过: '',
          健康检查: '未完成',
          报告生成时间: '',
          服务版本: version,
          当前版本: version,
          测试范围: '功能测试',
        });
      } else if (form.模板名称) Object.assign(next, workspaceTemplate(next));
      else
        Object.assign(next, {
          状态: editing ? (original?.状态 ?? row.状态 ?? '可用') : '部署中',
          资源状态: editing ? '更新中' : '部署中',
          同步状态: 'Synced',
        });
      if (!editing) next.创建时间 = new Date().toLocaleString('zh-CN');
      if (session.visit && e.operation === 'export') {
        delete next.服务名称;
        transfer('templates', {
          ...next,
          模板名称: form.模板名称!,
          来源: '工作空间',
          YAML: form.YAML || row.YAML || stringify(row),
        });
        return true;
      }
      if (session.visit && /Hydra/i.test(screen?.name ?? '')) {
        transfer('services', {
          ...next,
          服务名称:
            form.服务名称 ||
            (form.模型访问名称 ?? 'model')
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '-')
              .slice(0, 32),
          集群: form.集群 ?? form.目标集群!,
          资源状态: '部署中',
        });
        return true;
      }
      if (dest.elements.some((n) => n.rowIndex !== undefined) && e.operation !== 'export') {
        if(original&&dest===services)retainCard(original,next);
        if(original)replaceTask(session.memory,original,next);
        setTables({
          ...tables,
          ...(dest === services && next.服务名称 ? appendVersion(original, next) : {}),
          [dest.id]: original ? data.map((r) => (r === original ? next : r)) : [next, ...data],
        });
        select({ row: next, table: dest.id });
      }
      setAdvanced({});
      setValues({});
      choose(undefined);
      move(0);
      filter({});
      go(dest.id);
      message('已提交 · 模拟操作');
      return true;
    }
    if (e.target && screens.some((s) => s.elements.some((n) => n.rowIndex !== undefined))) {
      const dest = screens.find((s) => s.id === e.target);
      const workspace = dest?.elements.find((n) => n.hints?.workspaceTarget)?.hints?.workspaceTarget;
      if (typeof workspace === 'string') {
        const initial = selected ?? current?.row;
        if (initial?.来源 !== '工作空间') {
          message('全局内置模板为只读，请导入工作空间后编辑');
          return true;
        }
        navigate(workspace, initial);
        return true;
      }
      const editing = dest?.elements.some((n) => n.operation === 'update');
      if (
        editing &&
        (selected ?? current?.row ?? getRows(screens[0]!)[0])?.来源 === '全局内置' &&
        dest?.elements.some((n) => n.dataKey === '模板名称')
      ) {
        message('全局内置模板为只读，请导入工作空间后编辑');
        return true;
      }
      if (editing && row.状态 === '进行中') {
        message('进行中的任务不能编辑');
        return true;
      }
      const initial = selected ?? (editing ? (current?.row ?? getRows(screens[0]!)[0]) : undefined);
      if (editing && !current && initial) select({ row: initial, table: screens[0]!.id });
      if (e.id.endsWith('/create')) select(undefined);
      navigate(e.target, initial);
      return true;
    }
    return false;
  }
  const blocked = (c: FigCommand, record:Row = row) =>
    record.服务名称&&!record.任务名称&&(c==='pause'||c==='delete'||c==='sync')
      ? !serviceActionAllowed(record,c)
      : c === 'delete'
      ? record.来源 === '全局内置'
      : c === 'pause'
        ? record.状态 !== '进行中' && record.资源状态 !== '更新中'
        : c === 'resume'
          ? !!serviceNotice || !['错误', '暂停'].includes(record.状态 ?? '')
          : c === 'sync'
            ? !serviceActionAllowed(record,'sync')
            : c === 'retry'
              ? record.状态 === '进行中'
              : c === 'report'
                ? !!identity(record) && record.状态 !== '已完成'
                : c === 'complete'
                  ? record.状态 !== '进行中' && record.资源状态 !== '更新中' && record.资源状态 !== '部署中'
                  : false;
  const liveVersion=versionFor(row);
  const changed = !!row.服务版本 && row.服务版本 !== liveVersion;
  function complete(failed: string) {
    const passedCases = testNames.filter((n) => n !== failed);
    update({
      状态: '已完成',
      测试结果: failed === '健康检查' ? '不通过' : failed ? '部分通过' : '通过',
      健康检查: failed === '健康检查' ? '不通过' : '通过',
      已通过: passedCases.join('|'),
      报告生成时间: new Date().toLocaleString('zh-CN'),
    });
    open(undefined);
  }
  function execute(c: FigCommand) {
    if (blocked(c) || !modal) return;
    if (c === 'changeStatus' && modal.kind === c && flow && listPage) {
      const changed = transitionRecord(flow, recordRows, current?.row);
      if (changed) {
        setTables({ ...tables, [listPage.id]: changed.records });
        select({ row: changed.updated, table: listPage.id });
        message(flow.transition?.success ?? '状态已更新');
      } else {
        message(flow.transition?.repeat ?? '该记录已变更，请重新选择');
      }
      open(undefined);
      return;
    }
    if (c === 'complete' && row.任务名称) return complete('');
    if (c === 'delete' && modal.kind === 'delete') {
      if(!key||confirm!==key)return;
      if(current?.table===services?.id&&row.服务名称&&!row.任务名称)update({资源状态:'更新中'},false,current,'delete');
      else update({}, true);
      if (current?.table && current.table !== screen?.id) go(current.table);
    } else if (c === 'duplicate') {
      const dest = taskForm(screens,false);
      if (dest) navigate(dest.id, row, true);
      else transfer('createTest',row);
    } else if(c==='pause'&&!row.任务名称&&modal.kind==='pause'){
      update({资源状态:'资源异常',同步状态:'OutofSync'});
    } else if(c==='sync'&&modal.kind==='sync'){
      update({资源状态:'更新中',同步状态:'Synced'},false,current,'sync');
    } else if(c==='resume'||c==='complete'||(c==='pause'&&row.任务名称)){
      update(row.任务名称
        ? c==='pause'?{状态:'暂停'}:resumeTask(row,liveVersion)
        : {状态:c==='complete'?'可用':row.状态!,资源状态:c==='complete'?'运行中':'更新中',同步状态:'Synced'});
    } else {
      setConfirm('');
      open({ ...modal, kind: c });
      return;
    }
    open(undefined);
  }
  async function pdf() {
    const content=sourceScreens.flatMap(item=>item.elements).find(e=>e.hints?.section==='ReportContent');
    if(!content?.nativePreview){message('缺少报告样板，请重新生成设计稿');return;}
    try{
      const { saveResultPdf }=await import('./FigReportPdf');
      const report=row.任务名称?projectResults(content,results,row).element:content;
      await saveResultPdf(report,value);
    }catch{message('报告导出失败，请重试');}
  }
  const kind = modal?.kind;
  const context = {
    service: row.所属服务 || row.服务名称 || service?.服务名称 || '',
    cluster: row.集群 || service?.集群 || '',
    namespace: row.命名空间 || service?.命名空间 || '',
  };
  const grafana = destination(process.env.NEXT_PUBLIC_FIG_GRAFANA_URL, {
    'var-service': context.service,
    'var-cluster': context.cluster,
    'var-namespace': context.namespace,
  });
  const maas = destination(process.env.NEXT_PUBLIC_FIG_MAAS_URL, context);
  const kpanda = destination(process.env.NEXT_PUBLIC_FIG_KPANDA_URL, {
    ...context,
    kind: row.资源类型 || '',
    name: row.资源名称 || '',
  });
  const snapshot = screen === history && modal?.node.parent ? byParent.get(modal.node.parent) : undefined;
  function rollback() {
    if (!services || !service || !snapshot?.配置 || snapshot.状态 === '当前版本') return;
    const restored: Row = {
      ...JSON.parse(snapshot.配置),
      服务名称: service.服务名称,
      状态: service.状态,
      资源状态: '更新中',
      同步状态: 'Synced',
    };
    setTables({
      ...tables,
      ...appendVersion(service, restored),
      [services.id]: serviceRows.map((r) => (r === service ? restored : r)),
    });
    select({ row: restored, table: services.id });
    open(undefined);
    move(0);
    filter({});
    message('已回滚至 ' + snapshot.版本 + '，原版本已保留 · 模拟操作');
  }
  const previewYaml=kind==='yaml' && deployment;
  const interactive=useMemo(()=>{
    // Overlay commands reuse their authored mask and dialog only. Never
    // interpret the first complete deployment frame as an advanced dialog.
    if(kind==='deployment' || !kind) return;
    if (kind === 'changeStatus') return session.states?.find(s => s.scene?.state === 'confirm');
    if(previewYaml){
      const owner=screen?.scene?.deployment?.owner ?? screen?.id;
      const source=session.states?.find(s=>s.scene?.state==='yaml'||(
        s.scene?.deployment?.owner===owner && s.scene?.deployment?.method==='导入 YAML'));
      if(!source)return;
      const parts=source.elements.filter(e=>e.hints?.section==='YamlBackdrop' || e.hints?.section==='YamlDialog');
      if(parts.length===2) return {...source, name:'预览 YAML', elements:parts};
      return;
    }
    if(kind!=='yaml') return session.states?.find(s=>s.scene?.state===kind);
  },[kind,previewYaml,screen,session.states]);

  const beforeSync=kind==='sync'?snapshots(row)[1]?.配置:undefined;
  function retry(index:number){
    if(serviceNotice || blocked('retry') || (changed && index !== 1)) return;
    if(index===2){
      const dest=taskForm(screens,true);
      open(undefined);
      if(dest)navigate(dest.id,row);
      else transfer('editTest',row);
      return;
    }
    update({
      状态:'进行中',测试结果:index===0?'非通过测试项重试':'全部重试',服务版本:liveVersion,当前版本:liveVersion,
      已通过:index===0?(row.已通过??''):'',健康检查:index===0?(row.健康检查??'未完成'):'未完成',报告生成时间:'',
    });
    open(undefined);
  }
  const dialog = interactive&&kind ? <FigInteraction key={interactive.id}
    frame={interactive} record={kind === 'changeStatus' ? focused ?? {} : row} name={key} changed={changed} retryNotice={kind === 'retry' ? serviceNotice : ''}
    yamlText={previewYaml ? (elements.some(e=>e.operation==='update')
      ? '# 当前配置\n'+(row.YAML ?? stringify(row))+'\n---\n# 目标配置\n'+stringify(form)
      : stringify(form)) : undefined}
    confirmation={confirm} setConfirmation={setConfirm}
    previous={beforeSync?JSON.parse(beforeSync) as Row:undefined}
    cancel={()=>open(undefined)} confirm={option=>kind==='retry'?retry(option):execute(kind)}/>
    : modal && kind && (
    <div
      className="fs-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) open(undefined);
      }}
    >
      <section role="dialog" aria-label={labels[kind]} className="fs-command">
        <button style={{ float: 'right' }} onClick={() => open(undefined)}>
          关闭
        </button>
        <h3>
          {labels[kind]} · {key || screen?.name}
        </h3>
        {kind === 'topology' &&
          roles(row.推理模式 ?? 'PD共置', row.编排框架 ?? 'llm-d').map((role) => {
            const attr = (key: string) => row[role + ' ' + key] || row[key];
            const count = attr('实例数') || '1';
            const gpu = !/router|proxy|frontend/.test(role);
            const strategy = ['TP', 'DP', 'PP'].filter((k) => Number(attr(k)) > 1).map((k) => k + attr(k));
            if (attr('EP') === '开启') strategy.push('EP');
            return (
              <section key={role}>
                <h4>
                  {role} · {row.资源状态 ?? '运行中'}
                </h4>
                <p>
                  镜像　{attr('镜像') || '—'}　副本数　{count}
                </p>
                {gpu && (
                  <p>
                    {attr('GPU类型')} {attr('GPU型号')} · 每副本{' '}
                    {Number(attr('单机卡数') || 1) * Number(attr('节点数') || 1)} 卡 · 总计{' '}
                    {Number(count) * Number(attr('单机卡数') || 1) * Number(attr('节点数') || 1)} 卡　
                    {strategy.join(' ')}
                  </p>
                )}
                {modal.node.id.endsWith('/resize') && (
                  <label>
                    目标实例数
                    <input
                      type="number"
                      aria-label={role + ' 目标实例数'}
                      min={1}
                      value={advanced[role + ' 实例数'] ?? count}
                      onChange={(e) => setAdvanced({ ...advanced, [role + ' 实例数']: e.target.value })}
                    />
                  </label>
                )}
              </section>
            );
          })}
        {kind === 'upload' && (
          <input
            aria-label="选择 YAML 文件"
            type="file"
            accept=".yaml,.yml"
            onChange={async (e) => {
              const file = e.currentTarget.files?.[0];
              const field = fields.find((n) => n.dataKey === 'YAML');
              if (!file || !field) return;
              try {
                if (file.size > 1024 * 1024) throw Error();
                const contents = await file.text();
                config(contents);
                setValues({ ...values, [field.id]: contents });
                open(undefined);
              } catch {
                message('请提供不超过 1 MB 的有效 YAML 文件');
                open(undefined);
              }
            }}
          />
        )}
        {kind === 'results' && (
          <>
            <p>
              {row.测试结果} · {row.报告生成时间}
            </p>
            {['健康检查', '基本功能', '高级功能'].map((group) => {
              const items = results.filter((r) => r.group === group);
              return (
                <details key={group} open>
                  <summary>
                    {group} · {items.filter((r) => r.result === '通过').length} 通过 ·{' '}
                    {items.filter((r) => r.result === '不通过').length} 不通过 ·{' '}
                    {items.filter((r) => r.result === '未完成').length} 未完成
                  </summary>
                  {items.map((r) => (
                    <p key={r.name}>
                      {r.name} · {r.state} · {r.result} · {r.description}
                    </p>
                  ))}
                </details>
              );
            })}
          </>
        )}
        {kind === 'actions' && (
          <>
            <dl>
              {Object.entries(row)
                .filter(([k]) => k !== 'YAML')
                .map(([k, v]) => (
                  <div key={k}>
                    {k}　{v}
                  </div>
                ))}
            </dl>
            {row.状态 === '错误' && <pre>失败日志 · 请求超时</pre>}
            {modal.node.commands?.map((c) => (
              <button key={c} disabled={blocked(c)} onClick={() => execute(c)}>
                {labels[c]}
              </button>
            ))}
            {row.任务名称 && row.状态 === '进行中' && (
              <>
                <button onClick={() => complete('健康检查')}>模拟健康检查失败</button>
                {testNames[1] && <button onClick={() => complete(testNames[1]!)}>模拟部分通过</button>}
              </>
            )}
            {screens
              .filter((s) => !row.任务名称 || /编辑测试/.test(s.name))
              .filter((s) => s.elements.some((n) => n.operation === 'update' || n.operation === 'export'))
              .map((s) => (
                <button key={s.id} disabled={row.状态 === '进行中'} onClick={() => navigate(s.id, row)}>
                  {s.name}
                </button>
              ))}
          </>
        )}
        {kind === 'filters' && (
          <>
            {Array.from(new Set(all.flatMap((r) => Object.keys(r))))
              .filter((k) => /GPU类型|编排框架|推理模式|状态|集群|命名空间|测试范围/.test(k))
              .map((k) => (
                <label key={k}>
                  {k}
                  <WorkbenchDropdown
                    ariaLabel={k}
                    value={filters[k] ?? ''}
                    onChange={(v) => {
                      move(0);
                      filter({ ...filters, [k]: v });
                    }}
                    options={[
                      { value: '', label: '全部' },
                      ...Array.from(new Set(all.map((r) => r[k]).filter((v): v is string => !!v))).map(
                        (value) => ({ value, label: value }),
                      ),
                    ]}
                  />
                </label>
              ))}
            <button onClick={() => filter({})}>重置</button>
          </>
        )}
        {kind === 'cases' && (
          <>
            <label>
              <input type="checkbox" disabled checked />
              健康检查
            </label>
            {Object.entries(cases ?? {}).map(([group, list]) => (
              <fieldset key={group}>
                <legend>{group}</legend>
                <button onClick={() => choose([...new Set([...choices, ...list])])}>全选</button>
                <button onClick={() => choose(choices.filter((c) => !list.includes(c)))}>全部取消</button>
                {list.map((c) => (
                  <label key={c}>
                    <input
                      type="checkbox"
                      checked={choices.includes(c)}
                      onChange={(e) =>
                        choose(e.target.checked ? [...choices, c] : choices.filter((v) => v !== c))
                      }
                    />
                    {c}
                  </label>
                ))}
              </fieldset>
            ))}
          </>
        )}
        {['delete','retry','pause','sync'].includes(kind)&&<p>当前 FIG 缺少对应交互画板，请重新生成。</p>}
        {kind === 'report' && (
          <button disabled={blocked(kind)} onClick={() => void pdf()}>
            下载 PDF
          </button>
        )}
        {kind === 'yaml' && !snapshot && row.资源名称 ? (
          <pre>
            {stringify({
              kind: row.资源类型,
              metadata: { name: row.资源名称, namespace: row.命名空间 },
              status: { phase: row.状态 },
            })}
          </pre>
        ) : snapshot && (kind === 'rollback' || kind === 'yaml') ? (
          <>
            <h4>
              {service?.服务名称} · {snapshot.版本}
            </h4>
            <pre>{snapshot.YAML}</pre>
            {kind==='yaml'&&snapshot.状态!=='当前版本'&&<button onClick={()=>open({kind:'rollback',node:modal.node})}>回滚</button>}
            {kind === 'rollback' && (
              <>
                <p>回滚会新增一个版本，并保留现有记录。仅影响当前预览。</p>
                <button disabled={!snapshot.配置 || snapshot.状态 === '当前版本'} onClick={rollback}>
                  确认回滚
                </button>
              </>
            )}
          </>
        ) : (
          kind === 'yaml' && (
            <>
              <h4>当前配置</h4>
              <pre>{row.YAML ?? stringify(row)}</pre>
              <h4>目标配置</h4>
              <pre>
                {form.YAML ??
                  stringify({ ...row, ...form })}
              </pre>
            </>
          )
        )}
        {kind === 'copy' &&
          (modal.node.hints?.copy ? elements.filter(f=>f.hints?.serviceData&&f.name===modal.node.hints?.copy).map(serviceValue) : ['https://inference.example.test/v1/' + encodeURIComponent(key), row.模型访问名称 || key]).map(
            (v) => (
              <p key={v}>
                {v}
                <button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(v);
                      message('已复制');
                    } catch {
                      message('请选择文字复制');
                    }
                  }}
                >
                  复制
                </button>
              </p>
            ),
          )}
        {kind === 'deployment' && (
          <Deployment
            data={form}
            change={(next) => {
              setAdvanced(next);
              setValues({
                ...values,
                ...Object.fromEntries(
                  fields
                    .filter(
                      (f) => !f.readonly && shown(f) && next[slotKeys.get(f.id) ?? f.dataKey!] !== undefined,
                    )
                    .map((f) => [f.id, next[slotKeys.get(f.id) ?? f.dataKey!]!]),
                ),
              });
            }}
            locked={elements.some((n) => n.operation === 'update')}
            storageLocked={fields.some((n) => n.dataKey === 'PVC名称' && n.readonly)}
          />
        )}
        {kind === 'kpanda' && row.资源名称 && <>
          <h4>{row.资源类型} · {row.资源名称}</h4>
          <p>{row.角色}　{row.状态}　{row.所属节点}</p>
          <button onClick={()=>open({kind:'yaml',node:modal.node})}>查看 YAML</button>
          {row.资源类型==='Pod'&&<button onClick={()=>open({kind:'logs',node:modal.node})}>日志</button>}
        </>}
        {kind === 'kpanda' &&
          (kpanda ? (
            <a href={kpanda} target="_blank" rel="noreferrer">
              打开 Kpanda 控制台
            </a>
          ) : (
            <p>未配置 Kpanda 控制台地址</p>
          ))}
        {kind === 'logs' && (
          <pre>
            {row.资源名称} · {row.所属节点} · 模拟日志{'\n'}容器已启动，健康检查通过。
          </pre>
        )}
        {kind === 'monitor' &&
          (grafana ? (
            <iframe
              sandbox="allow-scripts allow-same-origin"
              referrerPolicy="no-referrer"
              title="Grafana"
              width="100%"
              height="420"
              src={grafana}
            />
          ) : (
            <p>未配置 Grafana 仪表盘地址</p>
          ))}
        {kind === 'publish' &&
          (maas ? (
            <a href={maas} target="_blank" rel="noreferrer">
              打开 Hydra-MaaS 模型管理
            </a>
          ) : (
            <p>Hydra-MaaS 模型管理 · 未配置跳转地址</p>
          ))}
        {kind === 'resources' && (
          <>
            <input placeholder="搜索资源名称" value={search} onChange={(e) => setSearch(e.target.value)} />
            <WorkbenchDropdown
              ariaLabel="资源类型"
              value={resource}
              onChange={setResource}
              options={['Pod', 'Service'].map((value) => ({ value, label: value }))}
            />
            <WorkbenchDropdown
              ariaLabel="资源状态"
              value={status}
              onChange={setStatus}
              options={['', '运行中', '暂停'].map((value) => ({ value, label: value || '全部' }))}
            />
            {['router', 'worker', 'frontend']
              .filter((v) => v.includes(search) && (!status || status === '运行中'))
              .map((v) => (
                <details key={v}>
                  <summary>
                    {v} · {resource} · 运行中
                  </summary>
                  <pre>{stringify({ kind: resource, metadata: { name: v } })}</pre>
                  {resource === 'Pod' && <pre>日志 · {v} ready</pre>}
                </details>
              ))}
          </>
        )}
      </section>
    </div>
  );
  return {
    cardFor,
    options:(e:FigElement)=>e.hints?.presetFilter
      ? [...new Set([...(e.options??[]), ...workspace.flatMap(row=>e.name==='GPU 类型'
         ? [row.GPU类型,row.GPU型号] : [row[e.name]]).filter((v):v is string=>!!v && v!=='—')])]
      :e.hints?.availableOnly?
      (directory?directory.rows.flatMap(r=>r.状态==='可用'&&r.服务名称?[r.服务名称]:[]):e.options??[]):all.map(r=>r[e.dataKey!]).filter((v):v is string=>!!v),
    pressed:(e:FigElement)=>e.hints?.healthCheck?true:e.caseName?choices.includes(e.caseName):e.choice?active(e):typeof e.hints?.filterKey==='string'?filters[e.hints.filterKey]===e.hints.filterValue:
       undefined,
    paged,
    page:{data:visibleRows,total:items.length,pageSize,currentPage:Math.floor(offset/pageSize)+1,pageCount,
      ...(emptyBody ? {empty:emptyBody} : {})},
    markerFill,
    recordErrors: (() => {
      if (!validateRecord || !flow || screen?.scene?.records?.view !== 'create') return;
      const result = formRecord(flow, recordRows, fields, value);
      return 'error' in result ? result.errors : undefined;
    })(),
    previewElements,previewHeight,cardStates,top:menu.top,
    menuDisabled:(c?:FigCommand)=> !!c&&(menu.serviceMenu?(!service||blocked(c,service)):menu.index===undefined||!visibleRows[menu.index]||blocked(c,visibleRows[menu.index])),
    resetPage: () => {move(0);menu.close()},
    active,
    pick,
    run,
    text,
    caseChecked: (e: FigElement) => (e.caseName ? choices.includes(e.caseName) : undefined),
    templateReadonly,
    taskFormNotice,
    disabled: (e: FigElement) =>
      (!!taskFormNotice && e.action === 'submit') ||
      (e.command === 'logs' && resourceDetail && row.资源类型 !== 'Pod') ||
      (templateReadonly && (e.action === 'submit' || e.command === 'upload')) ||
      (e.command === 'rollback' && !!e.parent && byParent.get(e.parent)?.状态 === '当前版本'),
    shown,
    slotVisible,
    controlLabel,
    dialog,
    value,
    importing,
    locked: (e: FigElement) =>
      (e.command === 'changeStatus' && !canChange) ||
      (typeof e.hints?.monitorIndex === 'number' && !monitorOptions[e.hints.monitorIndex]) ||
      (!!e.hints?.availableOnly && !!serviceNotice) ||
      (!!e.hints?.availableOnly && elements.some(f=>f.operation==='update')) ||
      (e.dataKey==='任务名称' && elements.some(f=>f.operation==='update')) ||
      (!!row.任务名称&&((e.name==='测试报告'&&!!e.target)||e.command==='report')&&blocked('report')) ||
      (!!row.任务名称&&e.name==='编辑配置'&&row.状态==='进行中') ||
      (e.command === 'logs' && resourceDetail && row.资源类型 !== 'Pod') ||
      templateReadonly || (templateOverview && !!e.dataKey) ||
      e.readonly ||
      (deployment &&
        e.action !== 'filter' && form.部署方式 === '预置模板' &&
        (e.dataKey === '推理模式' ||
          e.dataKey === '编排框架' ||
          ((!!e.hints?.role || (!!e.parent && grouped.has(e.parent))) &&
            !/ (实例数|镜像|网卡数)$/.test(e.dataKey ?? '') &&
            !!e.dataKey))),
  };
}
