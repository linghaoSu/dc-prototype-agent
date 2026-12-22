import type { FigElement } from '@open-design/contracts';
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph';
import type { slotProjection } from './native-table.js';

type Projection = ReturnType<typeof slotProjection>;
type Location = Parameters<Projection['add']>[1];
type Options = {
  options?: string[];
  required?: boolean;
  readonly?: boolean;
  numeric?: boolean;
  empty?: boolean;
  role?: string;
  control?: string;
  component?: string;
};

// These paths are relative to the verified placed group, including hidden
// siblings. They identify controls, not absolute positions, styles or values.
// Moving a control in OpenPencil moves its hit target. Editing the text
// changes its initial value. Refuse a missing slot rather than painting one.
export function formProjection(
  graph: SceneGraph,
  root: SceneNode,
  element: FigElement,
  kind: string,
  projection: Projection,
) {
  const { add, fields } = projection;
  function at(path: string): Location {
    let node = root,
      x = 0,
      y = 0;
    for (const index of path.split('.')) {
      const child = graph.getChildren(node.id)[Number(index)];
      if (!child) throw Error('表单组件缺少原始控件 · ' + kind + '/' + path);
      node = child;
      x += node.x;
      y += node.y;
    }
    return { node, x, y };
  }
  function slot(path: string) {
    const target = at(path);
    if (target.node.type !== 'TEXT') throw Error('表单组件的文本槽位已改变 · ' + kind + '/' + path);
    return target;
  }
  const updating = element.hints?.updating === true;
  const hydraLaunch = element.hints?.hydraLaunch === true;
  const fixedEnvironment = hydraLaunch || updating;
  const key = (path: string) => kind + '-' + path.replaceAll('.', '-');
  function input(path: string, name: string, opts: Options = {}) {
    const text = slot(path);
    const initialValue = opts.empty ? '' : text.node.text.trim();
    const options = opts.options ? [...new Set([initialValue, ...opts.options])] : undefined;
    const position = opts.control ? at(opts.control) : text;
    const role = opts.role;
    return add(
      key(path),
      position,
      {
        kind: options ? 'select' : 'input',
        name,
        dataKey: role ? role + ' ' + name : name,
        initialValue,
        ...(options ? { options } : {}),
        designKey: opts.component ?? (options ? 'core/select' : 'core/input'),
        required: !!opts.required,
        readonly: !!opts.readonly,
        hints: {
          disabled: !!opts.readonly,
          ...(role ? { role } : {}),
          ...(opts.numeric ? { type: 'number' } : {}),
          inset: text.x - position.x,
        },
      },
      text,
    );
  }
  // All editable or interactive values are nested slots in the same placed
  // FIG instance. Keep untouched labels (including clipping) in vector form.
  // Link controls to the actual expanded groups. There are no independent
  // click rectangles in the player: the edited FIG owns the geometry.
  const action = (path: string, name: string, key: string) =>
    add(key,at(path),{kind:'button',name,designKey:'core/button'});
  const dynamic = (path: string, key: string) => {
    const text=slot(path);
    return add(key,text,{kind:'text',name:text.node.text});
  };
  if(kind==='OutOfSyncTag'||kind==='UnhealthyTag'){
    projection.mark('status-tag',at('0'));
    return fields;
  }
  if(kind==='DeleteDialog'){
    dynamic('0.2.2','dialog-heading');
    dynamic('2.1','delete-warning');
    dynamic('1.1','delete-label');
    input('1.2.1.0','确认名称',{control:'1.2',empty:true,required:true});
    if(at('0.2.3').node.visible)action('0.2.3','关闭','cancel-icon');
    action('1.3','确认删除','confirm');
    action('1.4','取消','cancel');
    return fields;
  }
  if(kind==='RetryDialog'||kind==='RetryOption'||kind==='ConfirmDialog'){
    const choice = (path:string,index:number,name:string)=>{
      const key='retry-'+index;
      add(key,at(path),{kind:'button',name,designKey:'core/card',hints:{option:index}});
      projection.mark(key+'-surface',at(path+'.0'));
      projection.mark(key+'-radio',at(path+'.1'));
    };
    if(kind==='RetryOption'){
      choice('0',2,'重新配置测试项');
      return fields;
    }
    const retry=kind==='RetryDialog';
    dynamic('0.2.1','dialog-heading');
    if(retry) {
      dynamic('0.3','retry-instruction');
      choice('1',0,'非通过测试项重试');
      choice('2',1,'全部重试');
    }
    if(at('0.2.4').node.visible)action('0.2.4','关闭','cancel-icon');
    if (element.hints?.recordRole === 'confirm') {
      const body = slot('0.3');
      const example = element.hints.recordExample;
      add('record-prompt', body, {
        kind: 'text', name: body.node.text,
        ...(typeof example === 'string' ? { hints: { recordExample: example } } : {}),
      });
      for (const [index, key, type] of [[0, 'cancel', 'ghost'], [1, 'confirm', 'primary']] as const) {
        const path = '0.1.2.' + index;
        const caption = slot(path + '.0');
        add(key, at(path), {
          kind: 'button', name: caption.node.text, designKey: 'core/button',
          ...(key === 'confirm' ? { command: 'confirmStatus' } : {}),
          hints: { type },
        }, caption);
      }
      return fields;
    }
    action('0.1.2.0','取消','cancel');
    action('0.1.2.1',retry?'确认重新执行':'确认暂停更新','confirm');
    return fields;
  }
  if(kind==='SyncDialog'){
    dynamic('0.1.2','dialog-heading');
    if(at('0.1.3').node.visible)action('0.1.3','关闭','cancel-icon');
    action('0.3.2.0','取消','cancel');
    action('0.3.2.1','确认同步','confirm');
    return fields;
  }
  if(kind==='SyncResources'){
    action('12.0.0','并排','split');
    action('12.0.1','内联','inline');
    dynamic('12.1.0','viewed');
    projection.mark('resource-tail', at('0'));
    dynamic('0.0.0.0.1','resource-continuation');
    dynamic('0.0.0.0.0.0','resource-continuation-type');
    input('11.3.3','输入资源名称搜索',{empty:true,control:'11.3'});
    // The last group is a cropped continuation of the scrolling list.
    // Keep it intact. Only fully visible rows are actionable.
    for(let i=10;i>=1;i--){
      const key='resource-'+i;
      const row = at(String(i));
      const descendants = projection.all(row);
      const children=descendants.filter(n=>n.node.type==='TEXT');
      const label=children.find(n=>n.node.name==='Value');
      const type=children.find(n=>n.node.name==='Label');
      if(!label||!type)throw Error('同步列表缺少资源名称或类型 · '+i);
      const selection = descendants.find((n) => n.node.name === 'selected bar');
      if (selection) projection.mark('resource-selected-bar', selection);
      add(key,row,{
        kind:'button',
        name:type.node.text+' '+label.node.text,
        designKey:'core/card',
        hints:{
          resource:i,
          resourceType:type.node.text,
          resourceName:label.node.text,
          initiallySelected:!!selection,
        },
      });
      add(key+'-name',label,{kind:'text',name:label.node.text});
    }
    return fields;
  }
  if(kind==='SyncSample'||kind==='SyncContinuation'){
    // These are the two editor samples in the original Diff and Diff2.
    // Only the bitmap's data varies in playback. Its owning group keeps
    // its own clip, typography and sibling instances from the master.
    const sample=at(kind==='SyncSample'?'0':'0.2');
    if(!sample.node.fills.some(f=>f.type==='IMAGE'&&f.imageHash))throw Error('找不到原稿中的 YAML 对照内容');
    add('yaml-comparison',sample,{kind:'panel',name:'YAML 对照',designKey:'extend/code-editor',hints:{language:'yaml',readonly:true}});
    if(kind==='SyncSample')return fields;
    dynamic('0.3.0','current-heading');
    dynamic('0.4.0','target-heading');
  }
  if(kind==='SyncOpen'||kind==='SyncCollapsed4'||kind==='SyncCollapsed5'||kind==='SyncContinuation'){
    const head=kind==='SyncContinuation'?'0.0':'0';
    const label=dynamic(head+'.2.0','resource-heading');
    const header = at(head);
    // Text stays at its native origin. Live resource names can consume
    // the remaining header up to the opposite inset of the chevron.
    const icon = at(head+'.3');
    const trailing = at(head+'.1');
    projection.mark('resource-arrow', icon);
    const inset = Math.max(0, icon.x - header.x);
    const end = trailing.node.visible ? trailing.x : header.x + header.node.width;
    label.width = Math.max(label.width, end - label.x - inset);
    add('expand',header,{kind:'button',name:label.text,designKey:'core/expansion'});
    return fields;
  }
  if(kind==='SyncCurrent'||kind==='SyncDesired') {
    dynamic('0.0',kind==='SyncCurrent'?'current-heading':'target-heading');
    return fields;
  }
  if(kind==='SyncInfo'){
    dynamic('0.1','sync-instruction');
    return fields;
  }
  if (/^(ServiceSummary|ServiceTopology|Configuration|Monitoring)/.test(kind)) {
    const data = (path: string, name: string, more: FigElement['hints'] = {}) =>
      add(key(path), slot(path), { kind: 'text', name, hints: { serviceData: true, ...more } });
    const button = (path: string, name: string, more: Partial<FigElement> = {}) =>
      add(key(path), at(path), { kind: 'button', name, ...more });
    if (kind === 'ServiceSummary' || kind === 'ConfigurationSummary') {
      for (const [path, name] of Object.entries({
        '11.1': '服务名称',
        '6.1': '别名',
        '5.1': '模型访问名称',
        '10.2': '状态',
        '8.1': '集群',
        '7.1': '命名空间',
        '4.1.0': '推理模式',
        '3.1.0': '编排框架',
        '2.2': '资源状态',
        '1.2': '同步状态',
        '9.1': '创建时间',
      }))
        data(path, name);
      for(const [path,token] of Object.entries({'10.0':'state-icon','2.0':'resource-icon','1.0':'sync-icon','4.1':'mode-tag','3.1':'framework-tag'}))projection.mark(token,at(path));
    }
    if (kind === 'ServiceTopology' || kind === 'ConfigurationTabs') {
      const path = kind === 'ServiceTopology' ? '3.0.1' : '0.0';
      const tab = element.links?.[0];
      if (tab?.target) button(path, slot(path + '.0').node.text, { target: tab.target, action: 'navigate' });
    }
    if (kind === 'ServiceTopology') {
      add('capability',at('2.3'),{kind:'panel',name:'增强能力',hints:{optionalCapability:true}});
      for (const [i, group] of ['1', '2', '0'].entries()) {
        const hints = { topologyIndex: i };
        add(key(group), at(group), { name: '角色 ' + (i + 1), kind: 'panel', hints });
        data(group + '.' + [3, 5, 4][i] + '.0', '角色', hints);
        data(group + '.' + (i === 0 ? 1 : 2) + '.1', '镜像', hints);
        data(group + '.' + [2, 4, 3][i] + '.1', '资源健康', hints);
        if (i !== 0) data(group + '.1.1', '资源配置', hints);
        if (i === 1) data('2.3.1', '增强能力', hints);
      }
    }
    if (kind === 'ConfigurationSettings') {
      for (const [path, name] of Object.entries({
        '0.1.1': '服务地址',
        '0.2.1': '访问路径',
        '0.3.1': '模型 ID',
        '1.1.1': '模型来源',
        '1.2.1': 'PVC名称',
        '1.3.1': '模型子路径',
        '1.4.1': '挂载路径',
      })) {
        data(path, name);
        if (path.startsWith('0.'))
          button(path.slice(0, -2), '复制' + name, { command: 'copy', hints: { copy: name } });
      }
    }
    if (kind === 'MonitoringCharts') {
      data('2.2.0.1.1', '监控服务');
      button('2.2.0.1', '选择模型服务', { hints: { monitorToggle: true } });
      input('2.1.0.2', '时间范围', {
        options: [
          '最近 5 分钟',
          '最近 15 分钟',
          '最近 30 分钟',
          '最近 1 小时',
          '最近 6 小时',
          '最近 24 小时',
        ],
        control: '2.1.0',
      });
      button('2.1.1', '刷新仪表盘', { hints: { monitorRefresh: true }, designKey: 'core/action-icon' });
      button('1', '打开 Grafana', { command: 'monitor' });
    }
    if (kind === 'MonitoringSearch') {
      const search = input('0.2.3', '搜索模型服务', { empty: true });
      search.action = 'filter';
      for (let i = 0; i < 6; i++) {
        const group = '0.1.' + (5 - i);
        const monitorIndex = { monitorIndex: i };
        const title = data(group + '.1.0', '服务名称', monitorIndex);
        const model = data(group + '.2.0', '模型访问名称', monitorIndex);
        const option = button(group, title.text, { hints: monitorIndex });
        // The master has a partially visible continuation row. SVG clips
        // at the instance edge. Give its HTML controls the same viewport.
        for (const field of [title, model, option]) {
          field.height = Math.max(0, Math.min(field.height, root.height - field.y));
        }
      }
    }
    return fields;
  }
  if(kind==='ScaleSimple'){
    const back=element.links?.find(l=>l.label==='取消');
    if(!element.target||!back?.target||!element.operation)throw Error('缺少扩缩容操作');
    add('scale-title',slot('0.1.2'),{kind:'text',name:'扩缩容标题'});
    add('dismiss',at('0.1.3'),{kind:'button',name:'关闭',action:'navigate',target:back.target});
    add('close',at('0.3.2.0'),{kind:'button',name:'取消',action:'navigate',target:back.target});
    add('confirm',at('0.3.2.1'),{kind:'button',name:'确定',action:'submit',operation:element.operation,target:element.target});
    projection.mark('dialog-back',at('0.0'));
    projection.mark('dialog-footer',at('0.3'));
    add('scale-row',at('1'),{kind:'panel',name:'实例数',hints:{scaleRow:true}});
    add('scale-role',slot('1.1.0'),{kind:'text',name:'角色'});
    add('scale-current',slot('1.2.1.0.3'),{kind:'text',name:'当前实例数'});
    input('1.3.1.0.3','目标实例数',{required:true,empty:true,numeric:true});
    for(const [i,label] of ['增加','减少'].entries()){
      add('scale-step-'+i,at('1.3.1.0.'+(i+1)),{kind:'button',name:label,hints:{increment:i===0?1:-1}});
    }
    return fields;
  }
  if(kind==='YamlInfo'){
    if(element.hints?.deployMethod) {
      deploymentSelectors('2','导入 YAML');
      return fields;
    }
    for(const [path,label] of [['1.1.2','集群'],['0.1.2','命名空间']] as const){
      add(key(path),slot(path),{kind:'text',name:label,hints:{serviceData:true}});
    }
    return fields;
  }
  if(kind==='YamlEditor'){
    const code=slot('0.4');
    add('yaml',code,{kind:'input',name:element.hints?.deployMethod ? '部署 YAML' : 'YAML',dataKey:'YAML',initialValue:code.node.text,
      required:true,designKey:'extend/code-editor'});
    return fields;
  }
  if(kind==='YamlDialog'||kind==='ReportDialog'){
    const report=kind==='ReportDialog';
    const back=element.links?.find(l=>l.label==='关闭');
    if(report && !back?.target)throw Error('原稿弹窗缺少关闭路径');
    const close=report?{action:'navigate' as const,target:back!.target!}:{hints:{closeYaml:true}};
    add('dismiss',at('0.1.3'),{kind:'button',name:'关闭弹窗',...close});
    add('close',at('0.3.2.0'),{kind:'button',name:'关闭',...close});
    if(report){
      add('download',at('0.3.2.1'),{kind:'button',name:'下载',command:'report'});
      projection.mark('dialog-back',at('0.0'));
      projection.mark('dialog-footer',at('0.3'));
    }else{
      // Only the editor viewport is an image fill in this particular
      // Sketch instance. The toolbar, mask and dialog are separate slots.
      add('yaml-body',at('1.2.0'),{kind:'text',name:'配置内容',hints:{yamlPreview:true}});
    }
    return fields;
  }
  if (kind === 'ReportContent') {
    // The report has its own four-column tables. Neither their cell
    // order nor their row order matches the six-column task view.
    for (const [path,name,width] of [
      ['7.0','标题',310],['7.1','生成时间',480],['7.3.0','测试结果',54],
      ['6.1.1','模型',220],['6.2.1','canonical_model_id',220],
      ['6.3.1','请求模型名',220],['6.4.1','任务 ID',232],
      ['5.2.0','健康检查',48],['5.1','健康说明',277],
      ['2.0.1.0.0','健康检查',48],['2.0.2.0','健康说明',740],
    ] as const) {
      add(key(path),slot(path),{name,width,kind:'text',hints:{reportValue:true}});
    }
    projection.mark('skip-badge',at('3.5'));
    projection.mark('skip-count',at('3.4'));
    for(const [idx,group] of ['基本功能','高级功能'].entries()){
      const i=idx+1, path=String(5-i), grid=String(2-i);
      add('total-'+i,slot(path+'.1'),{kind:'text',name:group,hints:{resultTotal:true}});
      add('passed-'+i,slot(path+'.3'),{kind:'text',name:group,width:190,hints:{reportPassed:true}});
      const hints={resultList:group};
      const list=graph.getChildren(at(grid).node.id);
      const countPath=grid+'.'+(list.length-1);
      const count=slot(countPath+'.1.0');
      add('grid-'+i,at(grid),{kind:'panel',name:group,hints:{...hints,repeat:'table'}});
      add('grid-count-'+i,count,{kind:'text',name:group,hints:{...hints,repeat:'count'},width:at(countPath+'.2').x-count.x});
      for(let index=list.length-3;index>=0;index--){
        const row=grid+'.'+index;
        add(key(row),at(row),{kind:'panel',name:group+' '+index,hints:{...hints,repeat:'row'}});
        if(index!==list.length-3)continue;
        for(const [name,part,textPath] of [
          ['code',i===1?'1':'2','0'],
          ['content',i===1?'2':'3',i===1?'1':'0'],
          ['result',i===1?'3':'1','0.0'],
          ['description','4','1'],
        ] as const){
          const loc=at(row+'.'+part), text=slot(row+'.'+part+'.'+textPath);
          const id=key(row)+'-'+name;
          const cell=add(id,loc,{name,kind:'text',hints:{...hints,repeat:'cell'}},text);
          projection.mark(id,loc);
          cell.x=text.x;
          cell.width=loc.x+loc.node.width-text.x-6;
        }
      }
    }
    return fields;
  }
  if (kind.startsWith('NewTest') || kind==='TestDetails'){
    if(kind==='NewTestName'){
      const name=input('0.1.1','测试名称',{empty:element.hints?.editing!==true,required:true,control:'0.1'});
      name.dataKey='任务名称';
    }
    if(kind==='NewTestService'){
      const service=input('0.1.2','目标服务',{options:element.options??[],required:true,control:'0.1'});
      service.hints={...service.hints,availableOnly:true};
    }
    if(kind==='NewTestScope'){
      for(let i=0;i<3;i++){
        const path='0.1.0.'+i;
        const text=slot(path+'.0');
        add(key(path),at(path),{kind:'button',name:text.node.text,dataKey:'测试范围',designKey:'core/radio',
          choice:{key:'测试范围',value:text.node.text,selected:i===0},readonly:i!==0,hints:{disabled:i!==0}},text);
      }
    }
    if(kind==='NewTestCases'){
      const name=slot('0.2.0.1.1');
      add('health',at('0.2.0'),{kind:'button',name:name.node.text,readonly:true,designKey:'core/checkbox',hints:{disabled:true,healthCheck:true}},name);
    }
    if(kind==='NewTestBasic'||kind==='NewTestAdvanced'){
      const section=slot('1.2.0').node.text;
      const heading=slot('2.0');
      add('count',heading,{name:section,kind:'text',hints:{countGroup:section}});
      add('cases',at('1'),{name:section+' · 批量选择',kind:'button',command:'cases',hints:{caseSection:section}});
      const nodes=graph.getChildren(root.id);
      for(const [i,card] of nodes.entries()){
        if(!card.visible||!card.name.startsWith('Card View / 16_module test'))continue;
        const title=slot(i+'.3.0');
        const text=title.node.text.trim();
        const checkbox=at(i+'.4');
        let variant=checkbox.node;
        for(let d=0;d<12&&variant.type==='INSTANCE';d++){
          const master=graph.getNode(variant.componentId??'');
          if(!master)throw Error('无效的用例复选框引用');
          variant=master;
        }
        if(!/checkboxes@(selected|normal)/.test(variant.name))throw Error('用例复选框状态不支持');
        const on=variant.name.endsWith('@selected');
        const field=add('case-'+i,at(String(i)),{name:text,kind:'button',caseName:text,designKey:'core/checkbox',
          hints:{caseGroup:section,checked:on,caseDescription:slot(i+'.2').node.text.trim()}},title);
        projection.mark('check-'+i,checkbox);
        projection.mark('outline-'+i,at(i+'.0'));
        field.hints={...field.hints,caseIndex:i};
      }
    }
    if(kind==='TestDetails'){
      for(const [path,name] of Object.entries({'7.1.1':'任务名称','7.2.1':'目标服务','7.3.1':'请求模型名','7.4.1':'服务端点','7.5.1':'测试范围','7.6.1':'创建时间',
        '6.1.2':'状态','6.2.2':'测试结果','6.3.1':'报告生成时间'})){
        add(key(path),slot(path),{name,kind:'text',hints:{testValue:true}});
      }
      // The detail view owns three actual Sketch tables. Use their row
      // instances (including the row line, title, cells and nested icons)
      // as repeaters when a different task is selected in the prototype.
      projection.mark('task-state-icon',at('6.1.0'));
      projection.mark('task-result-icon',at('6.2.0'));
      for(const [i,group] of ['健康检查','基本功能','高级功能'].entries()){
        const path=String(5-i);
        add('show-'+i,at(path),{kind:'button',name:group+' · 查看全部结果',command:'results'});
        const badge=slot(path+'.2.1');
        const result=add('result-'+i,badge,{kind:'text',name:group,resultGroup:group});
        result.width=at(path).node.width-(badge.x-at(path).x)-16;
        projection.mark('result-icon-'+i,at(path+'.2.0'));
        if(i>0)add('total-'+i,slot(path+'.1'),{kind:'text',name:group,hints:{resultTotal:true},width:at(path).node.width-32});
        if(i===2){
          projection.mark('warning-badge',at(path+'.3'));
          projection.mark('skip-badge',at(path+'.4'));
        }
        const grid=String(2-i);
        const list=graph.getChildren(at(grid).node.id);
        const hints={resultList:group};
        add('grid-'+i,at(grid),{name:group,kind:'panel',hints:{...hints,repeat:'table',surfaceHeight:at(grid+'.0').node.height}});
        projection.mark('grid-bg-'+i,at(grid+'.0'));
        const countPath=grid+'.'+(list.length-1);
        const count=slot(countPath+'.1.0');
        add('grid-count-'+i,count,{kind:'text',name:group,hints:{...hints,repeat:'count'},width:at(countPath+'.2').x-count.x});
        for(const [index] of list.entries()){
          if(index===0||index>=list.length-2)continue;
          const row=grid+'.'+index;
          const marker=add(key(row),at(row),{kind:'panel',name:group+' '+index,hints:{...hints,repeat:'row',resultIndex:index}});
          const title=slot(row+'.3.1');
          const id=slot(row+'.3.0');
          marker.hints={...marker.hints,caseTitle:title.node.text,caseCode:id.node.text};
          if(index!==1)continue;
          const bind=(name:string,part:string,style:string)=>{
            const loc=at(row+'.'+part), text=slot(row+'.'+style);
            const field=add(key(row)+'-'+name,loc,{name,kind:'text',hints:{...hints,repeat:'cell'}},text);
            if(part!==style)projection.mark(key(row)+'-'+name,loc);
            field.x=text.x;
            field.width=loc.x+loc.node.width-text.x;
            return field;
          };
          for(const [name,part] of [['name','3.1'],['code','3.0']] as const){
            const field=bind(name,part,part);
            const cell=at(row+'.3');
            field.width=cell.x+cell.node.width-field.x-4;
          }
          bind('content','4',i===0?'4.0':'4.1');
          bind('state','1','1.0.0');
          bind('result','2','2.0');
          bind('description','5',i===0?'5.0':'5.1');
        }
      }
      for(const [path,label] of [['7','编辑配置'],['6','测试报告']] as const){
        const link=element.links?.find(l=>l.label===label);
        if(link?.target)add('open-'+path,at(path),{kind:'button',name:label,action:'navigate',target:link.target});
      }
    }
    return fields;
  }
  if (!kind.startsWith('Deploy') && !kind.startsWith('Hydra')) return;
  function choice(
    path: string,
    group: string,
    value: string,
    selected: boolean,
    component = 'core/radio',
    locked = false,
  ) {
    const text = slot(path);
    const controlPath = path.slice(0, path.lastIndexOf('.'));
    const radio = kind === 'HydraMode' || kind === 'DeployMode';
    if (radio) projection.mark(key(path) + '-surface', at(controlPath + '.1'));
    return add(
      key(path),
      at(controlPath),
      {
        kind: 'button',
        name: text.node.text,
        designKey: component,
        dataKey: group,
        choice: { key: group, value, selected },
        readonly: locked,
        hints: { disabled: locked, ...(radio ? { nativeRadio: true } : {}) },
      },
      text,
    );
  }
  function settings(path: string, label?: string) {
    const text = slot(path);
    return add(
      key(path),
      at(path.slice(0, path.lastIndexOf('.'))),
      {
        kind: 'button',
        name: label ?? text.node.text,
        command: 'deployment',
        designKey: 'core/text-button',
      },
      text,
    );
  }
  function deploymentSelectors(group: string, method: string) {
    choice(group + '.3.0', '部署方式', '预置模板', method === '预置模板', 'core/tabs', updating);
    choice(group + '.1.0', '部署方式', '通用模板', method === '通用模板', 'core/tabs', updating);
    choice(group + '.2.0', '部署方式', '导入 YAML', method === '导入 YAML', 'core/tabs', fixedEnvironment);
    input('1.1.2', '集群', {
      control: '1.1', options: ['prod-gpu-cluster', 'dev-ascend-cluster'], readonly: fixedEnvironment, required: true,
    });
    input('0.1.2', '命名空间', {
      control: '0.1', options: ['inference','default'], readonly: fixedEnvironment, required: true,
    });
  }
  const role = 'Prefill';
  switch (kind) {
    case 'DeployBase':
      deploymentSelectors('2','通用模板');
      break;
    case 'DeployModel':
    case 'HydraModel':
      input('6.1.1', '服务名称', { required: true, readonly: updating, control: '6.1' });
      input('7.1.1', '别名', { control: '7.1' });
      input('5.1.1', '模型访问名称', { required: true, control: '5.1' });
      input('3.1.2', 'PVC名称', { control: '3.1', readonly: hydraLaunch, required: true, options: ['model-weights', 'models'] });
      input('1.1.1', kind === 'HydraModel' ? '模型子路径' : '存储目录', { control: '1.1', readonly: hydraLaunch });
      input('0.1.1', '挂载路径', { readonly: true, control: '0.1' });
      break;
    case 'HydraBase': {
      deploymentSelectors('3','预置模板');
      const search = input('2.8.1.3.3', '搜索模型名称', { empty: true, control: '2.8.1.3' });
      search.action = 'filter';
      for (const [i, label] of ['GPU 类型', '编排框架', '推理模式'].entries()) {
        const path = '2.8.1.' + i + '.1';
        const filter = input(path + '.1', label, { control: path, options: [] });
        filter.action = 'filter';
        filter.hints = { ...filter.hints, presetFilter: true };
      }
      const cards: FigElement[] = [];
      for (const i of [6, 5, 4, 1, 2, 3]) {
        const path = '2.' + i;
        const key = 'hydra-card-' + i;
        // The selected variant has a different layer order. Expose the
        // embedded text slots and nested variants, never a substitute card.
        const selected = i === 6;
        const tags = path + (selected ? '.2' : '.6');
        const status = path + (selected ? '.5' : '.9');
        const text = (part: string, name: string, location: string) =>
          add(key + '-' + part, slot(location), {
            name, kind: 'text', hints: { templateSlot: key },
          }).text;
        const model = text('model', '模型名称', path + (selected ? '.3' : '.7'));
        const name = text('title', '模板名称', path + (selected ? '.7' : '.3'));
        const config = text('summary', '资源配置', path + (selected ? '.9' : '.5'));
        const framework = text('framework', '编排框架', tags + '.0.0');
        const mode = text('mode', '推理模式', tags + '.1.0');
        const engine = text('engine', '推理引擎', tags + '.2.0');
        const state = text('state', '状态', status + '.0');
        const created = text('time', '创建时间', path + '.1');
        projection.mark(key + '-badge', at(status));
        projection.mark(key + '-logo', at(path + (selected ? '.4' : '.8')));
        projection.mark(key + '-bg', at(path + '.0'));
        projection.mark(key + '-tags', at(tags));
        const card = add(key, at(path), {
          name: model,
          kind: 'button',
          designKey: 'core/card',
          choice: { key: '部署模板', value: key, selected },
          readonly: updating,
          hints: {
            hydraTemplate: true,
            model,
            templateName: name,
            config,
            framework, mode, engine, state, created,
            gpu: config.match(/(?:[A-Z][0-9]{2,3}[A-Z]?|[0-9]{3}[A-Z])\b/i)?.[0] ?? '',
          },
        });
        cards.push(card);
      }
      // The source board was saved while one card was hovered. Its popover
      // belongs to that particular card. Find it by the original placement.
      const tip = at('5');
      const center = tip.x + tip.node.width / 2;
      const owner = cards.find(card => center >= card.x && center < card.x + card.width &&
        card.y + card.height <= tip.y && tip.y - card.y - card.height < card.height / 2);
      if (!owner?.choice) throw Error('模板提示未对应原稿中的卡片');
      owner.hints = { ...owner.hints, previewHover: true };
      add('template-tip', tip, { kind: 'panel', name: '模板说明', hints: { templateTip: owner.choice.value } });
      for (const [i, key] of ['gpu', 'framework', 'mode'].entries()) {
        const f = fields.find(
          (v) => v.action === 'filter' && v.name === ['GPU 类型', '编排框架', '推理模式'][i],
        )!;
        f.options = [
          ...new Set([
            ...(f.options ?? []),
            ...cards.map((v) => String(v.hints?.[key] ?? '')).filter(Boolean),
          ]),
        ];
      }
      const copy = settings('2.0.0', '复制当前模板参数至通用模板');
      copy.readonly = updating;
      break;
    }
    case 'HydraMode':
    case 'DeployMode':
      choice('2.1.0.0.0', '编排框架', 'llm-d', true, 'core/radio', updating);
      choice('2.1.0.1.0', '编排框架', 'Dynamo', false, 'core/radio', updating);
      choice('1.1.0.0.0', '推理模式', 'PD共置', true, 'core/radio', updating);
      choice('1.1.0.1.0', '推理模式', 'PD分离', false, 'core/radio', updating);
      break;
    case 'DeployTabs':
      settings('0.0.0');
      settings('0.1.0');
      break;
    case 'DeploySectionTitle':
      settings('0.0', '模型与资源配置');
      break;
    case 'DeployImage':
      input('0.1', '镜像', { role, required: true, control: '0' });
      break;
    case 'HydraResources':
      settings('2.0.0.0');
      settings('2.0.1.0');
      input('1.10.0.0.0.0.0.3', '实例数', { role, numeric: true, required: true });
      input('1.9.0.1', '镜像', { role, required: true });
      input('1.9.1.1.2', '推理引擎', { role, options: ['vLLM', 'SGLang'], control: '1.9.1.1' });
      input('1.8.1.0.2', 'GPU类型', { role, options: ['NVIDIA', 'AMD'], control: '1.8.1.0' });
      input('1.8.1.1.2', 'GPU型号', { role, options: ['H800', 'H100', 'A100'], control: '1.8.1.1' });
      input('1.7.0.0.1', '分布式', {
        role,
        options: ['开启', '关闭'],
        component: 'core/switch',
        control: '1.7.0.0',
      });
      input('1.6.0.0.0.0.0.3', '单机卡数', { role, numeric: true, required: true });
      input('1.5.0.0.0.0.0.3', 'SHM 大小', { role, numeric: true });
      input('1.4.0.0.1', 'RDMA 网络', {
        role,
        options: ['未启用'],
        component: 'core/switch',
        control: '1.4.0.0',
      });
      input('1.3.4.2', '资源名称', { role, options: ['spidernet.io/rdma'], control: '1.3.4' });
      input('1.3.3.0.3', '网卡数', { role, numeric: true });
      settings('1.3.1.1', '添加网络资源');
      for (const [i, name] of ['CPU', 'CPU 限制', '内存', '内存限制'].entries())
        input('1.2.' + [4, 7, 5, 6][i] + '.1.0.3', name, { role, numeric: true });
      choice('1.1.1.0.0.0', '配置方式', '引导式配置', true);
      choice('1.1.1.0.1.0', '配置方式', '启动命令', false);
      for (const [i, name] of ['TP', 'DP', 'PP'].entries())
        input('1.0.' + (3 + i) + '.3', name, { role, numeric: true });
      for (const i of [3, 2, 1, 0]) settings('0.' + i + '.0.2.0.0');
      break;
    case 'DeployResources':
      input('10.0.0.0.0.0.3', '实例数', { role, numeric: true, required: true });
      input('9.0.2', '推理引擎', { role, options: ['vLLM', 'SGLang'], control: '9.0' });
      input('8.1.0.2', 'GPU类型', { role, options: ['NVIDIA', 'AMD'], control: '8.1.0' });
      input('8.1.1.2', 'GPU型号', { role, options: ['H800', 'H100', 'A100'], control: '8.1.1' });
      input('7.0.0.1', '分布式', {
        role,
        options: ['开启', '关闭'],
        component: 'core/switch',
        control: '7.0.0',
      });
      input('6.0.0.0.0.0.3', '单机卡数', { role, numeric: true, required: true });
      input('5.0.0.0.0.0.3', 'SHM 大小', { role, numeric: true });
      input('4.0.0.1', 'RDMA 网络', {
        role,
        options: ['未启用'],
        component: 'core/switch',
        control: '4.0.0',
      });
      input('3.4.2', '资源名称', { role, options: ['spidernet.io/rdma'], control: '3.4' });
      input('3.3.0.3', '网卡数', { role, numeric: true });
      settings('3.1.1', '添加网络资源');
      // In the source the two labels are inverted. Bind by the actual
      // control and unit (Core, Mi/Gi) and preserve the authored drawing.
      for (const [i, name] of ['CPU', 'CPU 限制', '内存', '内存限制'].entries())
        input('2.' + (i < 2 ? i : i + 1) + '.0.3', name, { role, numeric: true });
      choice('1.0.1.0.0.0', '配置方式', '引导式配置', true);
      choice('1.0.1.0.1.0', '配置方式', '启动命令', false);
      for (const [i, name] of ['TP', 'DP', 'PP'].entries())
        input('0.' + (3 + i) + '.3', name, { role, numeric: true });
      break;
    case 'DeployAdvancedResources':
      input('3.1.1.1', 'Redis 实例', { role });
      input('2.2.1.1.1', '运行参数', { role, empty: true });
      settings('2.2.0.1', '添加运行参数');
      input('1.2.6.3.2', '环境变量类型', { role, control: '1.2.6.3', options: ['ConfigMap', 'Secret'] });
      input('1.2.6.2.1', '变量名', { role });
      input('1.2.6.1.1', '变量值', { role });
      settings('1.2.5.1', '添加环境变量');
      settings('1.2.4.0', '查看系统内置环境变量');
      for (const [i, name] of ['存活', '就绪', '启动'].entries()) {
        const prefix = '0.' + (i + 3) + '.';
        input(prefix + '3.0.0.1', name + '检查', {
          role,
          options: ['未启用'],
          component: 'core/switch',
          control: prefix + '3.0.0',
        });
        for (const [j, k] of ['HTTP 请求检查', 'TCP 端口检查', '执行命令检查'].entries()) {
          choice(prefix + '2.0.1.0.' + (2 - j) + '.1', name + '检查方式', k, i === j);
        }
        if (i !== 2) {
          input(prefix + '2.' + (i === 0 ? 5 : 2) + '.0.0.3', name + '检查端口', { role, numeric: true });
          input(prefix + '2.' + (i === 0 ? 4 : 1) + '.1.1', name + '检查地址', { role, empty: true });
        } else input(prefix + '2.1.1.1', name + '检查命令', { role, empty: true });
        for (const [j, k] of ['延时时间', '超时时间', '检查周期', '成功阈值', '失败阈值'].entries())
          input(prefix + '1.' + (j + 1) + (j < 3 ? '.0.0.0.0.0.3' : '.0.0.3'), name + '检查' + k, {
            role,
            numeric: true,
          });
      }
      input('0.3.2.3.1.1', '存活检查路径', { role });
      choice('0.3.2.1.1.0.1.1', '存活检查协议', 'HTTP', true);
      choice('0.3.2.1.1.0.0.1', '存活检查协议', 'HTTPS', false);
      settings('0.3.2.2.1.0.1', '添加请求头');
      break;
    default:
      return;
  }
  return fields;
}
