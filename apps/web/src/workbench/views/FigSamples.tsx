import { useEffect, useRef, useState } from 'react';
import type { FigSample, FigSamplePage, FigSampleReport, FigToolbarReport } from '@open-design/contracts';

type Props = {
  url: string;
  headers: HeadersInit;
  source: 'draft' | 'feishu' | 'confirmed';
  digest?: string | undefined;
  onClose: () => void;
};

const areas = ['框架', '内容', '操作', '浮层'] as const;
function SampleParts({ sample }: { sample: FigSample }) {
  const nav = sample.navigation;
  return (
    <div className="fs-sample-parts">
      {!!sample.unavailable && <p className="fs-sample-gap">{sample.unavailable}</p>}
      {nav && (
        <p>
          {nav.depth === 'product' ? '产品级导航' : '对象级导航'} ·{' '}
          {{ selector: '可切换工作空间', context: '当前工作空间', none: '无工作空间' }[nav.workspace]}
          {nav.bottom.actions.length ? ' · 含底部入口' : ''}
        </p>
      )}
      {areas.map((area) => {
        const nodes = sample.parts.filter((item) => item.area === area);
        if (!nodes.length) return null;
        const counts = new Map<string, number>();
        for (const item of nodes) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
        return (
          <p key={area}>
            <span>{area}</span>
            {[...counts].map(([key, n]) => key + (n > 1 ? ' × ' + n : '')).join(' · ')}
          </p>
        );
      })}
      {sample.grid && (
        <p>
          <span>表格</span>
          {sample.grid.columns} 列 · {sample.grid.rows} 个示例行 · {sample.grid.filters} 个筛选位
        </p>
      )}
      {sample.toolbar && (
        <p>
          <span>工具栏</span>
          {sample.toolbar.compact ? '紧凑' : '标准'} · 高 {sample.toolbar.height} px
          {' · 下拉框 ' + sample.toolbar.selectWidth + ' px（标签另计）'}
          {sample.toolbar.search &&
            ' · 搜索框 ' + sample.toolbar.searchMin + '–' + sample.toolbar.searchMax + ' px'}
        </p>
      )}
      {sample.parts.length > 0 && (
        <details>
          <summary>查看原始位置与组件</summary>
          {sample.parts.map((p, i) => (
            <p key={i}>
              {p.label} · {p.rect.map((n) => Math.round(n * 100) / 100).join(' / ')}
              <br />
              <code>
                {p.symbolId ? 'Symbol' : '原始组'} {p.symbolId ?? p.groupId}
              </code>
            </p>
          ))}
        </details>
      )}
    </div>
  );
}

export function SampleDecision({ page, names }: { page: FigSamplePage; names: Map<string, string> }) {
  return (
    <>
      <p>{page.needs.join(' · ') || '需求中未找到可匹配的结构信息'}</p>
      {page.selections.map((s) => (
        <p key={s.area}>
          <strong>{s.area}</strong>　{s.parts.join('、')}
          <br />
          <small>取自 {names.get(s.board) ?? s.board}</small>
        </p>
      ))}
      {page.blockers.length > 0 ? (
        <p className="fs-sample-gap">待补充 · {page.blockers.join('、')}</p>
      ) : (
        !page.selections.length && <p>只供参考，尚未绑定具体实例。请核对页面标题、列表样例行、字段与操作规则。</p>
      )}
    </>
  );
}

export function FigSamples({ url, headers, source, digest, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<FigSampleReport>();
  const [attempt, retry] = useState(0);
  const [error, fail] = useState('');
  const [index, select] = useState(0);
  const [query, search] = useState('');
  const [all, setAll] = useState(false);
  const [bars, showBars] = useState(false);
  const options = useRef(headers);
  options.current = headers;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    setReport(undefined);
    select(0);
    fail('');
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
      fail('样板核对超时。可以重新读取，现有设计将保留。');
    }, 90_000);
    void (async () => {
      try {
        const r = await fetch(url + '/samples?source=' + source, {
          signal,
          headers: options.current,
          cache: 'no-store',
        });
        const data = await r.json();
        if (!r.ok) throw Error(data.error?.message || '无法读取样板');
        if (!data.pages?.length) throw Error('未识别到业务页面，请检查需求标题和页面内容。');
        if (!signal.aborted) setReport(data);
      } catch (err) {
        if (!signal.aborted) fail(err instanceof Error ? err.message : '读取样板失败');
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      clearTimeout(timer);
      controller.abort();
      node.close();
    };
  }, [url, source, digest, attempt]);
  const page = report?.pages[index];
  const names = new Map(report?.samples.map((s) => [s.board, s.sourceName]));
  const items = all
    ? report?.samples
    : page?.candidates.flatMap((c) => report?.samples.filter((s) => s.board === c.board) ?? []);
  const matches = items?.filter((s) =>
    [...s.patterns, ...s.parts.map((p) => p.label), s.sourceName]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <dialog
      className="fs-samples"
      data-toolbar={bars}
      ref={dialog}
      aria-label="按结构匹配样板"
      onCancel={onClose}
    >
      <div className="fs-sample-heading">
        <div>
          <strong>按结构匹配样板</strong>　{source === 'confirmed' ? '已锁定需求' : source === 'draft' ? '需求草稿' : '飞书正文'}
        </div>
        <div className="fs-sample-tools">
          <button type="button" aria-pressed={!bars} onClick={() => showBars(false)}>
            页面样板
          </button>
          <button type="button" aria-pressed={bars} onClick={() => showBars(true)}>
            工具栏样板
          </button>
          <button type="button" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
      {bars ? (
        <ToolbarSamples url={url} headers={headers} sourceDigest={report?.sourceDigest} />
      ) : error ? (
        <p role="alert">{error} <button type="button" onClick={() => retry(n => n + 1)}>重新核对</button></p>
      ) : !page || !report ? (
        <p role="status">正在核对原始 Sketch 画板和组件…</p>
      ) : (
        <>
          {digest && digest !== report.digest && <p role="alert">需求已变化，请刷新后再核对。</p>}
          <div className="fs-sample-tabs">
            {report.pages.map((p, i) => (
              <button
                type="button"
                key={i}
                aria-pressed={index === i}
                onClick={() => {
                  select(i);
                  search('');
                  setAll(false);
                }}
              >
                {p.name}
              </button>
            ))}
          </div>
          <div className="fs-sample-grid">
            <div>
              <strong>需要的结构</strong>
              <SampleDecision page={page} names={names} />
              <small>
                依据 Sketch · {report.sourceDigest.slice(0, 12)}
                <br />
                业务名只标明来源。生成时会重新核验原稿。
              </small>
            </div>
            <div>
              <div className="fs-sample-tools">
                <button type="button" aria-pressed={!all} onClick={() => setAll(false)}>
                  相似样板 {page.candidates.length}
                </button>
                <button type="button" aria-pressed={all} onClick={() => setAll(true)}>
                  全部 {report.samples.length}
                </button>
                <input
                  type="search"
                  aria-label="按组成查找样板"
                  placeholder="表格、步骤、导航…"
                  value={query}
                  onChange={(ev) => search(ev.target.value)}
                />
              </div>
              {!matches?.length && <p>没有匹配项，可在全部样板中按组件查找。</p>}
              {matches?.map((s, i) => {
                const fit = page.candidates.find((m) => m.board === s.board);
                const used = page.selections.filter((l) => l.board === s.board);
                const title = s.grid
                  ? '分页表格 · ' + s.grid.columns + ' 列'
                  : (s.parts.find((p) => p.area === '内容')?.label ?? s.patterns.at(-1) ?? s.sourceName);
                return (
                  <details className="fs-sample-card" key={[index, all, s.board].join('/')} open={i === 0}>
                    <summary>
                      <strong>{title}</strong>　{s.width} × {s.height}
                      {!!used.length && (
                        <span className="fs-sample-role">{used.map((l) => l.area).join('、')}</span>
                      )}
                    </summary>
                    <small>原稿 · {s.sourceName}</small>
                    {fit?.matched.length ? <p>符合 · {fit.matched.join('、')}</p> : null}
                    {fit?.adjustments.length ? <p>调整 · {fit.adjustments.join('，')}</p> : null}
                    {fit?.missing.length ? (
                      <p className="fs-sample-gap">缺少 · {fit.missing.join('、')}</p>
                    ) : null}
                    <SampleParts sample={s} />
                  </details>
                );
              })}
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}

function ToolbarSamples({
  url,
  headers,
  sourceDigest,
}: Pick<Props, 'url' | 'headers'> & { sourceDigest?: string }) {
  const [report, setReport] = useState<FigToolbarReport>();
  const [error, fail] = useState('');
  const [version, choose] = useState<'frontend' | 'original'>('frontend');
  const [query, search] = useState('');
  const options = useRef(headers);
  options.current = headers;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const r = await fetch(url + '/samples/toolbars?include=fig', {
          cache: 'no-store',
          headers: options.current,
          signal,
        });
        const body = await r.json();
        if (!r.ok) throw Error(body.error?.message || '无法读取工具栏样板');
        if (!signal.aborted) setReport(body);
      } catch (e) {
        if (!signal.aborted) fail(e instanceof Error ? e.message : '读取工具栏样板失败');
      }
    })();
    return () => controller.abort();
  }, [url]);
  if (error) return <p role="alert">{error}</p>;
  if (!report) return <p role="status">正在核对工具栏的原始组件和使用位置…</p>;
  if (sourceDigest && report.sourceDigest !== sourceDigest)
    return <p role="alert">原始设计已变化，请重新打开样板。</p>;
  const list = report.templates.filter((t) =>
    [
      t.title,
      t.sourceName,
      t.frontend.select.length ? '下拉筛选 select' : '条件搜索 筛选标签 清除',
      ...t.precedents.map((e) => e.name),
    ]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <div className="fs-sample-tools fs-toolbar-modes">
        <button type="button" aria-pressed={version === 'frontend'} onClick={() => choose('frontend')}>
          前端规格
        </button>
        <button type="button" aria-pressed={version === 'original'} onClick={() => choose('original')}>
          原始尺寸
        </button>
        <input
          type="search"
          aria-label="查找工具栏"
          placeholder="复杂搜索、紧凑、筛选…"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {report.fileBase64 && (
          <a href={'data:application/octet-stream;base64,' + report.fileBase64} download="DCE6-Toolbar.fig">
            下载样板 FIG
          </a>
        )}
      </div>
      {!list.length && <p>没有匹配的工具栏样板。</p>}
      {list.map((t) => {
        const current = t[version];
        const linked = t.precedents.some((e) => e.type === 'instance');
        return (
          <div role="group" aria-label={t.title} className="fs-sample-card fs-toolbar-card" key={t.symbolId}>
            <div className="fs-sample-tools">
              <strong>{t.title}</strong>
              <small>
                {t.width} × {t.height}
              </small>
              <span className="fs-sample-role">
                {linked ? '有实例先例' : t.precedents.length ? '有同类布局' : '仅组件参考'}
              </span>
            </div>
            <div className="fs-toolbar-scroll">
              <img
                width={t.width}
                height={t.height}
                alt={t.title + ' · ' + (version === 'frontend' ? '前端规格' : '原始尺寸')}
                src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(current.svg)}
              />
            </div>
            <div>
              {current.select.length > 0
                ? '下拉框 ' + current.select.join(' / ') + ' px，标签另计'
                : '条件标签可逐个移除，也可清除全部'}
              　·　搜索框 {current.search} px
            </div>
            <details>
              <summary>查看组件、使用位置与验收结果</summary>
              <p>
                DaoToolbar · {t.rules.compact ? 'compact 开启' : '标准密度'} · 搜索框 {t.rules.searchMin}–
                {t.rules.searchMax} px
              </p>
              <pre aria-label="前端组件属性">{JSON.stringify(t.handoff, null, 2)}</pre>
              <p>
                {t.sourceName}
                <br />
                <code>{t.symbolId}</code>
              </p>
              {t.precedents.map((e) => (
                <p key={e.layer}>
                  {e.type === 'instance' ? '原始实例' : '同类图层组'} · {e.name} · {e.rect.join(' / ')}
                  <br />
                  <code>{e.layer}</code>
                </p>
              ))}
              {!t.precedents.length && <p>未核对到业务画板上的使用位置，不能自动套用。</p>}
              <p>
                OpenPencil 与交互预览最大通道差 {current.maxDelta}。原始尺寸与 Sketch 对比，有{' '}
                {t.original.sketchOver16} 个像素超过 16。
              </p>
            </details>
          </div>
        );
      })}
    </>
  );
}
