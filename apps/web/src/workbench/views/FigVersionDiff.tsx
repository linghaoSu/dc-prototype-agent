import { useState } from 'react';
import { ChevronDown, History, Undo2, X } from 'lucide-react';
import type { FigPrototype, FigNodeDiff, FigMutation } from '@open-design/contracts';
import type { FigPane } from './useWorkbenchFig';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';

const attributes: Record<string, string> = {
  anchors: '文档关联',
  text: '文案',
  color: '文字色',
  fontSize: '字号',
  fontWeight: '字重',
  fill: '背景',
  radius: '圆角',
  border: '边框',
  borderWidth: '边框宽度',
  artwork: '实例图层变化',
  width: '宽度',
  height: '高度',
  component: '组件',
  props: '属性',
  handoff: '交付属性',
  action: '交互',
  command: '动作',
  target: '目标画板',
  links: '跳转',
  masterId: '主组件',
  variant: '派生组件',
  libraryRevision: '组件库版本',
};
function changeLabel(key: string, zh: boolean) {
  if (!zh) return key;
  return key
    .split('.')
    .map((k, i, segments) => {
      if (i > 0 && segments[i - 1] === 'children') return String(Number(k) + 1);
      return (
        (
          {
            children: '子组件',
            slots: '插槽',
            default: '默认',
            nativeEvents: '点击事件',
            events: '事件',
          } as Record<string, string>
        )[k] ??
        attributes[k] ??
        k
      );
    })
    .join(' / ');
}
const actions: Record<string, string> = {
  generate: '需求生成',
  link: '文档关联',
  edit: '节点编辑',
  native: 'OpenPencil 保存',
  component: '项目组件',
  restore: '恢复',
  upgrade: '组件库升级',
};

export function FigVersionDiff({
  pane,
  doc,
  busy,
  save,
  jump,
}: {
  pane: FigPane;
  doc: FigPrototype;
  busy: boolean;
  save: (mutation: FigMutation) => void;
  jump: (row: FigNodeDiff) => void;
}) {
  const { revisions, from, diff, error, select } = pane.comparison;
  const [collapsed, collapse] = useState(false);
  const info = doc.revisionInfo;
  const zh = pane.zh;
  return (
    <section className="fs-diff" aria-label={zh ? 'FIG 版本差异' : 'FIG differences'}>
      <div className="fs-diff-head">
        <button type="button" onClick={() => collapse(!collapsed)} aria-expanded={!collapsed}>
          <History size={14} />
          FIG v{doc.revision}
          {diff ? ' · ' + diff.changes.length + (zh ? ' 项变化' : ' changes') : ''}
          <ChevronDown size={12} />
        </button>
        <button type="button" aria-label={zh ? '关闭差异' : 'Close diff'} onClick={pane.onDiff}>
          <X size={14} />
        </button>
      </div>
      {!collapsed && (
        <>
          <small>
            {info &&
              [
                info.assistant ? 'AI' : undefined,
                zh ? (actions[info.action] ?? info.action) : info.action,
                info.author,
              ]
                .filter(Boolean)
                .join(' · ')}{' '}
            {new Date(doc.createdAt).toLocaleString(zh ? 'zh-CN' : 'en')}
          </small>
          {!from ? (
            <p>{zh ? '初稿，暂无更早的 FIG 版本。' : 'First revision. No earlier FIG available.'}</p>
          ) : (
            <>
              <div className="fs-diff-versions">
                <WorkbenchDropdown
                  ariaLabel={zh ? '对照版本' : 'Compare version'}
                  value={String(from)}
                  onChange={(v) => select(Number(v))}
                  options={revisions.map((v) => ({ value: String(v), label: 'FIG v' + v }))}
                />
                <span>→ v{doc.revision}</span>
                {!pane.readonly && (
                  <button
                    type="button"
                    disabled={busy || !diff}
                    onClick={() => {
                      if (
                        confirm(
                          zh
                            ? '恢复 FIG v' + from + '？将保留全部历史，不会改写需求正文。'
                            : 'Restore FIG v' + from + ' as a new revision?',
                        )
                      )
                        save({ action: 'restore', expected: doc.revision, revision: from });
                    }}
                  >
                    <Undo2 size={14} />
                    {zh ? '恢复' : 'Restore'}
                  </button>
                )}
              </div>
              {error ? (
                <p role="alert">{error}</p>
              ) : !diff ? (
                <p role="status">{zh ? '正在读取变更…' : 'Reading changes…'}</p>
              ) : (
                <>
                  <p>
                    {diff.beforeDigest === diff.afterDigest
                      ? zh
                        ? '生成依据相同'
                        : 'Same requirement'
                      : zh
                        ? '生成依据已更新'
                        : 'Requirement changed'}
                  </p>
                  {diff.changes.length === 0 && (
                    <p>{zh ? '画板、组件及关联没有变化。' : 'No board, component or link changes.'}</p>
                  )}
                  {diff.changes.map((row, i) => (
                    <div key={i} className="fs-change">
                      <button
                        type="button"
                        disabled={row.kind === 'removed'}
                        onClick={() => {
                          jump(row);
                          collapse(true);
                        }}
                      >
                        {row.kind === 'added' ? '+ ' : row.kind === 'removed' ? '− ' : ''}
                        {row.page}
                        {row.node ? ' / ' + row.name : ''}
                      </button>
                      {row.properties.map((p) => (
                        <div key={p.property}>
                          <span>{changeLabel(p.property, zh)}</span>
                          {p.before !== undefined && <del>{p.before}</del>}
                          {p.after !== undefined && <ins>{p.after}</ins>}
                        </div>
                      ))}
                    </div>
                  ))}
                </>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
