import { useState } from 'react';
import type { FigElement, FigMutation } from '@open-design/contracts';

export type ComponentOperation = Omit<Extract<FigMutation, { action: 'component' }>, 'action' | 'id' | 'expected'>;
export function FigComponents({
  node,
  nodes,
  busy,
  save,
}: {
  node: FigElement;
  nodes: FigElement[];
  busy: boolean;
  save: (op: ComponentOperation) => void;
}) {
  const [name, setName] = useState(node.variant ?? '');
  const bases = nodes.filter(
    (n) => n.variant && !n.masterId && n.id !== node.id && n.component === node.component && n.designKey===node.designKey &&
      n.librarySource?.symbolId===node.librarySource?.symbolId &&
      n.librarySource?.groupId===node.librarySource?.groupId,
  );
  const master = bases.find((n) => n.id === node.masterId);
  const children = nodes.filter((n) => n.masterId === node.id);
  return (
    <details className="fs-components">
      <summary>组件管理{node.variant ? ' · ' + node.variant : ''}</summary>
      <div>
      <strong>{node.name}</strong>
      <p>
        {node.masterId
          ? master
            ? '继承 ' + master.variant
            : '母组件已缺失，请重新关联或解除关联'
          : node.variant
            ? '母组件 · ' + children.length + ' 个关联实例'
            : '可从当前实例派生项目组件'}
      </p>
      <p>同一原稿组件可以跨画板复用样式，文案、位置和交互保持独立。</p>
      <input
        aria-label="派生组件名称"
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={64}
      />
      <button disabled={busy || !name.trim()} onClick={() => save({ operation: 'derive', name })}>
        {node.variant && !node.masterId ? '更新名称' : '派生组件'}
      </button>
      {!children.length &&
        bases.map((m) => (
          <button key={m.id} disabled={busy} onClick={() => save({ operation: 'attach', masterId: m.id })}>
            应用 {m.variant}
          </button>
        ))}
      {master && (
        <button disabled={busy} onClick={() => save({ operation: 'reset' })}>
          重置样式覆盖
        </button>
      )}
      {node.variant && !children.length && (
        <button disabled={busy} onClick={() => save({ operation: 'detach' })}>
          解除关联
        </button>
      )}
      </div>
    </details>
  );
}
