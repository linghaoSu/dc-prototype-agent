import { FigPrecedents, navigationLabel } from './FigPrecedents';
import { useState } from 'react';
import { SampleDecision } from './FigSamples';
import type { FigPrototype, FigSamplePage } from '@open-design/contracts';

export function FigScenes({
  library,
  composition,
  screen,
  save,
}: {
  library: NonNullable<FigPrototype['sceneLibrary']>;
  screen: string;
  composition?: FigSamplePage | undefined;
  save: () => void;
}) {
  const [references, setReferences] = useState(false);
  const [search, setSearch] = useState('');
  const matches = library.recommendations.filter((r) => r.screen === screen);
  const origin = library.origins?.find(o=>o.screen===screen);
  const evidence=origin?.evidence;
  const nav=evidence?.navigation;
  const query = search.trim().toLowerCase();
  const items = query
    ? library.templates.filter((t) =>
        [t.scene, t.name, ...t.terms, ...t.designKeys, ...t.components.map((c) => c.name)].some((term) =>
          term.toLowerCase().includes(query),
        ),
      )
    : matches.flatMap((m) => library.templates.filter((t) => t.board === m.board));
  return (
    <details key={screen}>
      <summary>
        场景样板 · {matches.some((m) => m.applied) ? '已复用 · ' : ''}
        {matches.length} 条推荐
      </summary>
      {composition && <div className="fs-sample-parts"><SampleDecision page={composition}
        names={new Map(library.templates.map(t=>[t.board,t.name]))}/></div>}
      {origin && evidence && <details>
        <summary>当前画板的 Sketch 依据 · {evidence.width} × {evidence.height}</summary>
        {nav&&<p>{navigationLabel(nav)}</p>}
        <p>画板 {origin.board}</p>
        {evidence.placements.map(p=><details key={p.role}>
          <summary>{{bar:'全局顶栏',sidebar:'左侧导航',title:'页标题',footer:'底部操作',steps:'步骤组',pagination:'分页'}[p.role]??p.role} · {p.rect.slice(2).join(' × ')}</summary>
          <p>{p.symbolId?'Symbol':'原始组'} {p.symbolId??p.groupId}</p>
          <p>原始路径 {p.path.join(' / ')}</p>
          <p>母版 CanvasKit 与 SVG 最大色差 {p.maximumChannelDifference}。Sketch 对照中 {p.sketchPixelsOver16} 个像素色差超过 16。</p>
        </details>)}
      </details>}
      {library.precedents && <div role="group" aria-label="场景检索范围" className="fs-scopes">
        <button type="button" aria-pressed={!references} onClick={()=>setReferences(false)}>可用样板</button>
        <button type="button" aria-pressed={references} onClick={()=>setReferences(true)}>原稿先例 {library.precedents.examples.length}</button>
      </div>}
      <input
        type="search"
        aria-label="检索场景样板"
        placeholder={references?"搜索产品、入口或 Symbol":"搜索场景、组件或设计键"}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {references && library.precedents ? <FigPrecedents examples={library.precedents.examples} origin={origin} query={query}/> : <>
      {!items.length && <p>{query ? '未找到匹配样板' : '暂无匹配，可搜索其他场景'}</p>}
      {items.map((item) => {
        const match = matches.find((m) => m.board === item.board);
        return (
          <details key={item.board}>
            <summary>
              {item.scene} / {item.name}
            </summary>
            {match?.applied && (
              <p>
                已复用布局 · {item.width} × {item.height}
              </p>
            )}
            {match && <p>匹配意图 · {match.terms.join('、')}</p>}
            {item.components.map((c) => (
              <p key={c.symbolID}>
                {c.name}
                {match?.applied?.includes(c.symbolID) && ' · 已应用'}
              </p>
            ))}
            {!!item.designKeys.length && <small>{item.designKeys.join(' · ')}</small>}
          </details>
        );
      })}
      </>}
      <button onClick={save}>下载场景索引</button>
    </details>
  );
}
