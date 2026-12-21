import type { FigElement } from '@open-design/contracts';

// Buttons on this artboard have different intrinsic widths. Keep the
// authored text, transforms and clips in place. Only borrow the paint
// attributes of the corresponding selected or idle nested instance.
export function applyChoiceState(
  fragment: DocumentFragment,
  fields: FigElement[],
  pressed: (field: FigElement) => boolean | undefined,
) {
  const groups = new Map<string, Element>();
  for (const group of fragment.querySelectorAll('[data-loom-slot]')) {
    groups.set(group.getAttribute('data-loom-slot')!, group);
  }
  const choices = fields
    .filter((f) => f.choice && f.hints?.nativeRadio)
    .map((field) => {
      const key = String(field.hints?.slot);
      const label = groups.get(key)?.querySelector('[fill]');
      const border = groups.get(key + '-surface')?.querySelector('[stroke]');
      return {
        field,
        label,
        border,
        color: label?.getAttribute('fill'),
        stroke: border?.getAttribute('stroke'),
      };
    });
  for (const { field, label, border } of choices) {
    const selected = pressed(field);
    if (selected === undefined || selected === field.choice?.selected) continue;
    const donor = choices.find(
      (c) => c.field.choice?.key === field.choice?.key && c.field.choice?.selected === selected,
    );
    if (donor?.color) label?.setAttribute('fill', donor.color);
    if (donor?.stroke) border?.setAttribute('stroke', donor.stroke);
  }
}
