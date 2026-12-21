import { diffArrays } from 'diff';
import { useMemo } from 'react';
import type { FigElement } from '@open-design/contracts';

type DiffLine = { number: number; text: string; change: 'remove' | 'add' | 'keep' };
type Pair = { left?: DiffLine; right?: DiffLine };

// Preserve indentation, blank lines and duplicates in YAML. Align insertions
// with gaps so the first changed key doesn't shift every line below it.
export function yamlComparison(current: string, target: string) {
  const before = current.split(/\r?\n/);
  const after = target.split(/\r?\n/);
  const changes = diffArrays(before, after, { maxEditLength: 512 }) ?? [
    { removed: true, added: false, value: before },
    { added: true, removed: false, value: after },
  ];
  let i = 0,
    j = 0,
    firstRemoval = 0;
  const rows: Pair[] = [];
  const combined: DiffLine[] = [];
  for (const change of changes) {
    if (change.removed) firstRemoval = rows.length;
    for (const text of change.value) {
      if (change.removed) {
        const left: DiffLine = { number: ++i, text, change: 'remove' };
        rows.push({ left });
        combined.push(left);
      } else if (change.added) {
        const right: DiffLine = { number: ++j, text, change: 'add' };
        const row = rows[firstRemoval++];
        if (row) row.right = right;
        else rows.push({ right });
        combined.push(right);
      } else {
        const right: DiffLine = { number: ++j, text, change: 'keep' };
        rows.push({ left: { ...right, number: ++i }, right });
        combined.push(right);
        firstRemoval = rows.length;
      }
    }
  }
  return { rows, combined };
}

function line(item: DiffLine | undefined, i: number) {
  const prefix = item?.change === 'remove' ? '−' : item?.change === 'add' ? '+' : ' ';
  return (
    <span key={i} data-change={item?.change ?? 'gap'} data-line={item?.number}>
      <span aria-hidden="true">{prefix}</span>
      {item?.text}
      {'\n'}
    </span>
  );
}

// The content slot is the bitmap occurrence in Diff or Diff2. Its rectangle
// is in instance-local coordinates. The latter retains the original clip.
export function FigYamlComparison({
  rect,
  preview,
  current,
  target,
  inline,
}: {
  rect: FigElement;
  preview: boolean;
  current: string;
  target: string;
  inline: boolean;
}) {
  const { rows, combined } = useMemo(() => yamlComparison(current, target), [current, target]);
  return (
    <div
      className="fs-yaml-comparison"
      aria-hidden={preview || undefined}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    >
      {inline ? (
        <pre aria-label={preview ? undefined : 'YAML 变更'}>{combined.map(line)}</pre>
      ) : (
        <>
          <pre aria-label={preview ? undefined : '当前 YAML'}>{rows.map(({ left }, i) => line(left, i))}</pre>
          <pre aria-label={preview ? undefined : '目标 YAML'}>
            {rows.map(({ right }, i) => line(right, i))}
          </pre>
        </>
      )}
    </div>
  );
}
