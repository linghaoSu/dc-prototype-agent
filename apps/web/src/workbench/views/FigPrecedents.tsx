import type { FigNavigationPattern, FigPrecedent, FigSceneOrigin } from '@open-design/contracts';
import { useState } from 'react';

const scopes = { selector: '工作空间选择器', context: '所属工作空间', none: '无工作空间' };

export function navigationLabel(n: FigNavigationPattern) {
  return [
    n.depth === 'detail' ? '对象详情' : '产品导航',
    scopes[n.workspace],
    n.bottom.heading,
    n.bottom.actions.join('、') || '无底部切换',
  ]
    .filter(Boolean)
    .join(' · ');
}

type Filter = keyof typeof scopes | 'all' | 'independent' | 'bottom';
const filters: [Filter, string][] = [
  ['all', '全部'],
  ['selector', '有选择器'],
  ['context', '所属空间'],
  ['none', '无工作空间'],
  ['bottom', '底部切换'],
  ['independent', '未匹配左栏'],
];
type Origin = { board: string; evidence: FigSceneOrigin };

export function referenceMatches(
  examples: FigPrecedent[],
  origin: Origin | undefined,
  query: string,
  filter: Filter,
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const current = origin?.evidence.navigation;
  return examples
    .flatMap((example) => {
      const nav = example.navigation;
      if (
        filter !== 'all' &&
        !(filter === 'bottom'
          ? nav?.bottom.actions.length
          : filter === 'independent'
            ? !nav
            : nav?.workspace === filter)
      )
        return [];
      const text = [
        example.product,
        example.label,
        example.section,
        example.focus,
        example.note,
        nav && navigationLabel(nav),
        nav?.bottom.actions.length && '底部切换',
        example.board,
        ...example.parts.flatMap((p) => [p.role, p.label, p.symbolId, ...p.path]),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!terms.every((term) => text.includes(term))) return [];
      const sameBoard = origin?.board === example.board;
      const sameNavigation =
        !!current &&
        !!nav &&
        current.depth === nav.depth &&
        current.workspace === nav.workspace &&
        current.bottom.actions.join('\n') === nav.bottom.actions.join('\n');
      const samePattern = !!origin?.evidence.patterns.includes(example.focus);
      const score = Number(sameBoard) * 4 + Number(samePattern) * 2 + Number(sameNavigation);
      return [{ example, score, sameNavigation, samePattern, sameBoard }];
    })
    .sort((a, b) => b.score - a.score);
}

export function FigPrecedents({
  examples,
  origin,
  query,
}: {
  examples: FigPrecedent[];
  origin?: Origin;
  query: string;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const matches = referenceMatches(examples, origin, query, filter);
  return (
    <div className="fs-precedents">
      <div className="fs-scopes" aria-label="原稿先例筛选" role="group">
        {filters.map(([key, text]) => (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {text}
          </button>
        ))}
      </div>
      <p>{matches.length} 张原稿先例 · 用于核对组合和位置</p>
      {matches.map(({ example, sameBoard, sameNavigation, samePattern }) => (
        <details key={example.board}>
          <summary>{example.label}</summary>
          <small>
            {[
              example.product,
              sameBoard ? '同一画板' : samePattern ? '相同布局' : sameNavigation ? '相同导航结构' : '参考',
            ].join(' · ')}
          </small>
          <p>{example.note}</p>
          {example.navigation && <p>{navigationLabel(example.navigation)}</p>}
          <details>
            <summary>原稿位置 · {example.parts.length} 处</summary>
            <p>画板 {example.board}</p>
            {example.parts.map((part) => (
              <div key={part.path.join('/')}>
                <strong>{part.label}</strong>
                <p>
                  {part.symbolId ? 'Symbol' : '原始组'} · {part.rect.slice(0, 2).join(', ')}　
                  {part.rect.slice(2).join(' × ')}
                </p>
                {part.symbolId && <code>{part.symbolId}</code>}
                <p>原始路径 {part.path.join(' / ')}</p>
              </div>
            ))}
          </details>
        </details>
      ))}
    </div>
  );
}
