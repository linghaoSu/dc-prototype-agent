import { isDeepStrictEqual } from 'node:util';
import type { FigDiff, FigNodeDiff, FigElement, FigPrototype, FigScreen } from '@open-design/contracts';

const display = (value: unknown) => {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 280 ? text.slice(0, 280) + '…' : text;
};

function describeChange(
  properties: FigNodeDiff['properties'],
  property: string,
  prev: unknown,
  next: unknown,
) {
  if (isDeepStrictEqual(prev, next)) return;
  // A changed slot must stay legible even when it follows many unchanged
  // children beyond the display length of the serialized component.
  if (
    (property === 'handoff' ||
      property.startsWith('handoff.') ||
      property === 'props' ||
      property.startsWith('props.')) &&
    prev &&
    next &&
    typeof prev === 'object' &&
    typeof next === 'object' &&
    Array.isArray(prev) === Array.isArray(next)
  ) {
    const a = prev as Record<string, unknown>,
      b = next as Record<string, unknown>;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      describeChange(properties, property + '.' + key, a[key], b[key]);
    }
    return;
  }
  properties.push({
    property,
    ...(prev !== undefined ? { before: display(prev) } : {}),
    ...(next !== undefined ? { after: display(next) } : {}),
  });
}

function nodeValues(doc: FigPrototype) {
  const byNode = new Map<string, { screen: FigScreen; node?: FigElement; values: Record<string, unknown> }>();
  const anchors = new Map<string, string[]>();
  for (const l of doc.requirement?.links ?? []) {
    const id = JSON.stringify([l.screen, l.node]);
    const list = anchors.get(id) ?? [];
    list.push([l.section, l.block?.granularity, l.block?.id, l.origin].filter(Boolean).join(' / '));
    anchors.set(id, list);
  }
  for (const screen of [...doc.screens, ...(doc.states ?? [])]) {
    const { id, name, width, height, background, libraryRevision } = screen;
    byNode.set(JSON.stringify([id]), {
      screen,
      values: { name, width, height, background, libraryRevision },
    });
    for (const root of screen.elements) {
      for (const node of [root, ...(root.nativePreview?.fields ?? [])]) {
        const key = JSON.stringify([id, node.id]);
        const { nativePreview, iconPng, ...attributes } = node;
        const index = doc.handoffIndex?.[node.id];
        const values: Record<string, unknown> = {
          ...attributes,
          instance: node !== root ? root.id : undefined,
          controls: nativePreview?.controls,
          steps: nativePreview?.steps,
          columns: nativePreview?.columns,
          handoff: index === undefined ? undefined : doc.handoff?.[index],
          anchors: anchors.get(key)?.sort(),
        };
        byNode.set(key, { screen, node, values });
      }
    }
  }
  return byNode;
}

// Compare two projections of the persisted archives. Link-only revisions have
// identical FIG bytes; nested controls retain the same identity on both sides.
export function diffFig(before: FigPrototype, after: FigPrototype): FigDiff {
  const changes: FigNodeDiff[] = [];
  const left = nodeValues(before),
    right = nodeValues(after);
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(id),
      b = right.get(id);
    const { screen, node } = b ?? a!;
    const properties: FigNodeDiff['properties'] = [];
    if (a && b) {
      for (const property of new Set([...Object.keys(a.values), ...Object.keys(b.values)])) {
        const prev = a.values[property],
          next = b.values[property];
        describeChange(properties, property, prev, next);
      }
      // Native artwork may include internal layers which are not editable
      // slots. Flag a visual difference without exposing embedded assets.
      if (a.node?.nativePreview?.svg !== b.node?.nativePreview?.svg || a.node?.iconPng !== b.node?.iconPng)
        properties.push({ property: 'artwork' });
      if (!properties.length) continue;
    }
    changes.push({
      screen: screen.id,
      page: screen.name,
      ...(node ? { node: node.id } : {}),
      name: node?.name ?? screen.name,
      kind: !a ? 'added' : !b ? 'removed' : 'changed',
      properties,
    });
  }
  return {
    from: before.revision,
    to: after.revision,
    ...(before.requirement ? { beforeDigest: before.requirement.digest } : {}),
    ...(after.requirement ? { afterDigest: after.requirement.digest } : {}),
    ...(before.requirement && before.requirement.digest !== after.requirement?.digest
      ? { beforeMarkdown: before.requirement.markdown }
      : {}),
    changes,
  };
}
