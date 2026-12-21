import type { FigElement, FigScreen } from '@open-design/contracts';
import { resourceNames } from './FigServices';

const slot = (f: FigElement) => String(f.hints?.slot);
const part = (e: FigElement) => String(e.hints?.section);
const itemName = (f: FigElement) => String(f.hints?.resourceName);
const itemType = (f: FigElement) => String(f.hints?.resourceType);

// Each operation uses the dynamic service identity. IDs and geometry stay
// with the instances even when two resources have the same short name.
export function syncView(frame: FigScreen, name: string, search: string, id?: number) {
  const fields = frame.elements.flatMap((e) => e.nativePreview?.fields ?? []);
  const options = fields.filter((f) => typeof f.hints?.resource === 'number');
  const headings = fields.filter((f) => slot(f) === 'resource-heading');
  const resolve = resourceNames(
    options.map(itemName),
    headings.map((f) => f.text),
    name,
  );
  const label = (f: FigElement) => itemType(f) + ' ' + resolve(itemName(f));
  const query = search.toLowerCase().trim();
  const visible = options.filter((f) => label(f).toLowerCase().includes(query));
  const original = options.find((o) => o.hints?.initiallySelected);
  const selected =
    visible.find((o) => o.hints?.resource === id) ??
    (original && visible.includes(original) ? original : visible[0]);
  const active = selected?.hints?.resource;
  const headers = new Map<string, FigElement>();
  const remaining = visible.filter((o) => o !== selected);
  const offsets = new Map<string, number>();
  const hidden = new Set<string>();
  const open = frame.elements.find((e) => part(e) === 'SyncOpen');
  const collapsed = frame.elements
    .filter((e) => part(e).startsWith('SyncCollapsed'))
    .sort((a, b) => a.y - b.y);
  if (open && selected) headers.set(open.id, selected);
  for (const header of collapsed) {
    const source = headings.find((h) => h.parent === header.id)?.text;
    const index = remaining.findIndex((f) => resolve(itemName(f)) === source);
    const candidate = remaining.splice(index < 0 ? 0 : index, 1)[0];
    if (candidate) headers.set(header.id, candidate);
  }
  // Diff2 is a clipped preview of a further item in the Sketch scrolling list.
  // Never repeat the active resource, or a resource excluded by the search.
  const continuation = frame.elements.find((e) => part(e) === 'SyncContinuation');
  if (continuation) {
    const next = remaining[0];
    if (next) headers.set(continuation.id, next);
    else hidden.add(continuation.id);
  }
  if (open) {
    const gap = open.y - (collapsed.filter((e) => !headers.has(e.id))[0]?.y ?? open.y);
    for (const e of frame.elements) {
      if (/^Sync(Open|Region|Current|Desired|Sample|Continuation)$/.test(part(e))) {
        if (!selected) hidden.add(e.id);
        else offsets.set(e.id, -gap);
      } else if (collapsed.includes(e) && !headers.has(e.id)) hidden.add(e.id);
    }
  }
  for (const f of options) {
    const index = visible.indexOf(f);
    const key = slot(f);
    if (index === -1) {
      hidden.add(key);
      hidden.add(key + '-name');
    } else {
      const shift = options[index]!.y - f.y;
      offsets.set(key, shift);
      offsets.set(key + '-name', shift);
    }
  }
  // The last partial Sketch row is a scrolling hint with a dummy type.
  // It has no corresponding resource. Keep edited content if it was bound.
  const tail = fields.find((f) => slot(f) === 'resource-continuation-type');
  if (query || !tail?.text || tail.text === 'helptext') {
    hidden.add('resource-tail');
    hidden.add('resource-continuation');
    hidden.add('resource-continuation-type');
  }

  function project(e: FigElement) {
    const preview = e.nativePreview;
    if (!preview?.fields || part(e) !== 'SyncResources') return e;
    return {
      ...e,
      nativePreview: {
        ...preview,
        fields: preview.fields.map((f) =>
          offsets.get(slot(f)) ? { ...f, y: f.y + offsets.get(slot(f))! } : f,
        ),
      },
    };
  }
  function aria(f: FigElement) {
    const header = slot(f) === 'expand' && headers.get(f.parent ?? '');
    return header ? label(header) : typeof f.hints?.resource === 'number' ? label(f) : f.name;
  }
  function heading(f: FigElement) {
    const option = headers.get(f.parent ?? '');
    if (!option) return f.text;
    const text = resolve(itemName(option));
    // A Service and a ConfigMap can have identical Kubernetes names.
    const duplicate = [...headers.values()].some(
      (other) => other !== option && resolve(itemName(other)) === text,
    );
    return duplicate ? label(option) : text;
  }

  // Move the actual Sketch indicator and reuse the original active and
  // normal fills. Filtering moves each complete row and its hit target by
  // the same amount, without re-typesetting the type, icons or dividers.
  function prepareList(root: DocumentFragment, inline: boolean) {
    const node = (key: string) => root.querySelector<SVGElement>('[data-loom-slot="' + key + '"]');
    const background = (o: FigElement | undefined) => o && node(slot(o))?.querySelector(':scope > rect');
    const activeFill = background(original)?.getAttribute('fill');
    const normalFill = background(options.find((o) => o !== original))?.getAttribute('fill');
    const bar = node('resource-selected-bar');
    if (bar && selected && selected !== original) {
      const target = node(slot(selected));
      const parent = original && node(slot(original));
      if (target && parent && parent.contains(bar)) {
        const transforms: string[] = [];
        for (let g: Element | null = bar; g && g !== parent; g = g.parentElement) {
          const transform = g.getAttribute('transform');
          if (transform) transforms.unshift(transform);
        }
        bar.setAttribute('transform', transforms.join(' '));
        target.append(bar);
      }
    }
    for (const o of options) {
      const key = slot(o);
      const row = node(key);
      if (!row) continue;
      if (hidden.has(key)) {
        row.remove();
        continue;
      }
      const shift = offsets.get(key);
      if (shift)
        row.setAttribute('transform', 'translate(0 ' + shift + ') ' + (row.getAttribute('transform') ?? ''));
      const fill = o === selected ? activeFill : normalFill;
      if (fill) background(o)?.setAttribute('fill', fill);
    }
    if (hidden.has('resource-tail')) node('resource-tail')?.remove();
    if (inline) {
      const left = node('split')?.querySelector(':scope > path');
      const right = node('inline')?.querySelector(':scope > path');
      const a = left?.getAttribute('fill'),
        b = right?.getAttribute('fill');
      if (a && b) {
        left!.setAttribute('fill', b);
        right!.setAttribute('fill', a);
      }
    }
  }
  return {
    active,
    options,
    selected,
    original,
    headers,
    offsets,
    visible,
    hidden,
    resolve,
    project,
    aria,
    heading,
    prepareList,
  };
}
