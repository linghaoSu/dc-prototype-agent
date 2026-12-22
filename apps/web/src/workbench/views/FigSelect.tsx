import type { FigElement } from '@open-design/contracts';
import type { CSSProperties } from 'react';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';

// Leave the SVG trigger (including its chevron) in the original instance.
// Only an edited slot supplies new text. The open popup lives above the frame.
export function FigSelect({ field, value, choices, style, disabled, onChange, validation }: {
  field: FigElement;
  value: string;
  choices: string[];
  style: CSSProperties;
  disabled?: boolean;
  validation?: { 'aria-invalid': true; 'aria-describedby': string } | undefined;
  onChange: (value: string) => void;
}) {
  const {top, left, width, height, position, ...text} = style;
  const options = [...new Set([...(!field.hints?.availableOnly && value && !choices.includes(value) ? [value] : []), ...choices])];
  return (
    <div className="fs-select" style={{ top, left, width, height, position }}>
      <WorkbenchDropdown
        align="auto"
        ariaLabel={field.name}
        triggerProps={{ ...validation, 'data-layer': field.id, 'aria-required': field.required, style: text }}
        value={value}
        options={[
          ...(field.hints?.recordField && !value ? [{ value: '', label: field.text, disabled: true }] : []),
          ...options.map(option => ({ value: option, label: option })),
        ]}
        onChange={onChange}
        disabled={disabled}
      />
    </div>
  );
}
