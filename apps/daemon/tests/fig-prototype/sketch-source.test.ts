import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { designFingerprint, navigationPattern, openSketchSource, visiblePlacements, type SketchLayer } from '../../src/services/fig-prototype/sketch-source.js';
import { inspectBoard, isReferenceBoard, sketchMasters } from '../../src/services/fig-prototype/sketch-patterns.js';

function layer(name: string, props: Partial<SketchLayer> = {}): SketchLayer {
  return {
    name, _class: 'group', do_objectID: name,
    frame: { x: 0, y: 0, width: 300, height: 40 }, ...props,
  };
}
const master = (name: string, layers: SketchLayer[] = []) =>
  ({ ...layer(name, { _class: 'symbolMaster', layers }), symbolID: name });
const instance = (id: string, m: ReturnType<typeof master>, x = 0, y = 0) =>
  layer(id, { _class: 'symbolInstance', symbolID: m.symbolID, frame: { ...m.frame, x, y } });
const sheet = (layers: SketchLayer[]) => layer('sheet', {
  frame: { x: 1000, y: 1200, width: 1280, height: 800 }, layers,
});
const endpoint = 'https://example.invalid/api/raw/sketch/design.sketch';

it('reads an operator-provided Sketch anew, resolves the embedded icon face and only authenticates to its origin', async () => {
  const zip = new JSZip();
  const page = layer('p', {layers:[sheet([]),layer('archived',{isVisible:false})]});
  zip.file('meta.json', JSON.stringify({pagesAndArtboards:{p:{name:'p',artboards:{sheet:{},archived:{}}}}}));
  zip.file('document.json', JSON.stringify({fontReferences:[
    {fontFamilyName:'Other',fontData:{_ref:'fonts/other'}},
    {fontFamilyName:'DaoCloudIconFont',fontData:{_ref:'fonts/icon'}},
  ]}));
  const face = Buffer.from([0,1,0,0,0,1,0,0,0,0,0,0]);
  zip.file('fonts/icon',face);
  const request = vi.fn(async (target: Parameters<typeof fetch>[0], options?: RequestInit) => {
    expect(options?.redirect).toBe('error');
    if (String(target) === 'https://example.invalid/api/login') {
      expect(options?.method).toBe('POST');
      expect(options?.body).toBe('{}');
      return new Response('session-for-tests');
    }
    expect(String(target)).toBe(endpoint);
    if(!options?.headers)return new Response(null,{status:401});
    expect(options.headers).toEqual({'X-Auth':'session-for-tests'});
    zip.file('pages/p.json', JSON.stringify(page));
    return new Response(await zip.generateAsync({type:'arraybuffer'}));
  });
  const first=await openSketchSource('',endpoint,request);
  expect((await first.board('sheet')).layer.name).toEqual('sheet');
  await expect(first.board('archived')).rejects.toThrow('可见画板');
  expect(() => first.page('__proto__')).toThrow('指定页面');
  expect(await first.iconFont()).toEqual(face);
  page.layers![0]!.name='changed';
  const second=await openSketchSource('',endpoint,request);
  expect((await second.board('sheet')).layer.name).toEqual('changed');
  expect(first.sha256).not.toBe(second.sha256);
  expect(request).toHaveBeenCalledTimes(6);
});

it('stops before generation if there is no readable and valid design input', async () => {
  const request=vi.fn(async()=>new Response('not a Sketch archive'));
  await expect(openSketchSource('', '', request)).rejects.toThrow('未配置');
  await expect(openSketchSource('relative.sketch', '', request)).rejects.toThrow('绝对路径');
  await expect(openSketchSource('', 'file:///invalid', request)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  await expect(openSketchSource('', endpoint, request)).rejects.toThrow('有效的设计文件');
});

it('distinguishes a workspace selector, the detail context and a hidden selector with role switches', () => {
  const ws=master('Nav / Workspace@Nav2');
  const detail=master('Nav / Header / 2_Nav3_WS-context');
  const footer=layer('Nav-admin',{layers:[
    layer('Title',{_class:'text',attributedString:{string:'运维管理'}}),
    layer('Title',{_class:'text',do_objectID:'role2',attributedString:{string:'工作台管理'}}),
  ]});
  const rail=master('Navigation / sample',[instance('head',ws),footer]);
  const all=sketchMasters(sheet([ws,detail,rail]));
  const placed=instance('placed',rail);
  expect(navigationPattern(placed,all)).toMatchObject({workspace:'selector',depth:'product',bottom:{actions:['运维管理','工作台管理']}});
  placed.overrideValues=[{overrideName:'head_symbolID',value:detail.symbolID},{overrideName:'Nav-admin_isVisible',value:0}];
  expect(navigationPattern(placed,all)).toMatchObject({workspace:'context',depth:'detail',bottom:{actions:[]}});
  placed.overrideValues=[{overrideName:'head_isVisible',value:0},{overrideName:'Nav-admin/Title_stringValue',value:'管理员视图'},{overrideName:'Nav-admin/role2_isVisible',value:0}];
  expect(navigationPattern(placed,all)).toMatchObject({workspace:'none',depth:'product',bottom:{actions:['管理员视图']}});
  expect(()=>navigationPattern(instance('fake',ws),all)).toThrow('整栏');
});

it('tracks authored geometry and dependencies, ignoring unrelated edits and board canvas positions', () => {
  const leaf=master('first'), swapped=master('swapped'), parent=master('parent',[instance('text',leaf)]);
  const root=instance('rail',parent);
  root.overrideValues=[{overrideName:'text_symbolID',value:swapped.symbolID}];
  const board=sheet([root]);
  const masters=sketchMasters(sheet([leaf,swapped,parent]));
  const fingerprint=()=>designFingerprint(board,masters);
  const initial=fingerprint();
  board.frame.x+=5;
  masters.set('extra',master('extra'));
  expect(fingerprint()).toBe(initial);
  swapped.frame.width+=1;
  expect(fingerprint()).not.toBe(initial);
  const changed=fingerprint();
  root.frame.x+=1;
  expect(fingerprint()).not.toBe(changed);
});

it('keeps the complete step group, excludes hidden siblings and refuses lone, overlapping or out-of-order steps', () => {
  const current=master('Steps / 01_Horizontal / Processing'),todo=master('Steps / 01_Horizontal / Todo');
  const masters=sketchMasters(sheet([current,todo]));
  const first=instance('first',current);
  const next=instance('second',todo,300);
  const panel=layer('Steps',{layers:[layer('row',{layers:[first,next]})]});
  const board=sheet([panel,layer('hidden',{isVisible:false,layers:[instance('extra',todo)]})]);
  expect(visiblePlacements(board).map(p=>p.layer.name)).not.toContain('extra');
  const inspect=()=>inspectBoard(board,masters).steps;
  expect(inspect()[0]?.group.layer).toBe(panel);
  next.isVisible=false;
  expect(inspect()).toHaveLength(0);
  next.isVisible=true;
  next.frame.x=0;
  expect(inspect()).toHaveLength(0);
  next.frame.x=300;
  first.frame.x=-43;
  expect(inspect()).toHaveLength(0);
  first.frame.x=600;
  expect(inspect()).toHaveLength(0);
});

it('distinguishes database backup flows from retired copies of an artboard', () => {
  expect(isReferenceBoard(layer('数据库 / 备份数据 / 恢复 Step2'))).toBe(true);
  expect(isReferenceBoard(layer('数据库 / 备份数据 / 恢复 Step2 备份'))).toBe(false);
  expect(isReferenceBoard(layer('备份管理 / 创建备份'))).toBe(true);
  expect(isReferenceBoard(layer('❌ 旧版 · 创建备份'))).toBe(false);
  expect(isReferenceBoard(layer('部署', {isVisible:false}))).toBe(false);
});

it('requires a verified FIG and isolates the cached original from callers', async () => {
  const { loadFigLibrary, digest } = await import('../../src/services/fig-prototype/sketch-source.js');
  const hash = digest('verified');
  const fetchFile = vi.fn(async () => new Response('verified'));
  const url = 'https://example.org/components.fig';
  await expect(loadFigLibrary(hash, '', '', fetchFile)).rejects.toThrow('未配置');
  await expect(loadFigLibrary(hash, 'relative.fig', url, fetchFile)).rejects.toThrow('绝对路径');
  await expect(loadFigLibrary(hash, '', url, async () => new Response('different'))).rejects.toThrow('摘要');
  const bytes = await loadFigLibrary(hash, '', url, fetchFile);
  new Uint8Array(bytes).fill(0);
  expect(Buffer.from(await loadFigLibrary(hash, '', url, fetchFile)).toString()).toBe('verified');
  expect(fetchFile).toHaveBeenCalledTimes(1);
  await expect(loadFigLibrary(hash, '', 'https://secret@example.org/key.fig', fetchFile)).rejects.toThrow('无法下载');
});
