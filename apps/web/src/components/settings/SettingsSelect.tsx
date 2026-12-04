import { createContext, useContext, type ReactNode } from 'react';
import { Select } from '@open-design/components';

interface Option {
  value: string;
  label: string;
}

interface OptionGroup {
  group: string;
  options: readonly Option[];
}

interface SelectProps {
  ariaLabel: string;
  value: string;
  disabled?: boolean;
  testId: string;
  onChange: (value: string) => void;
}

type PickerProps = SelectProps & { options: readonly Option[] };

export const SettingsSelectPresentation = createContext<((props: PickerProps) => ReactNode) | null>(null);

export function SettingsSelect({ options, ...props }: SelectProps & {
  options: readonly (Option | OptionGroup)[];
}) {
  const Picker = useContext(SettingsSelectPresentation);
  if (Picker) {
    return <Picker {...props} options={options.flatMap((option) => 'group' in option ? option.options : [option])} />;
  }

  const renderOption = ({ value, label }: Option) => <option key={value} value={value}>{label}</option>;
  return (
    <Select
      aria-label={props.ariaLabel}
      value={props.value}
      disabled={props.disabled}
      data-testid={props.testId}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {options.map((option) => 'group' in option ? (
        <optgroup key={option.group} label={option.group}>{option.options.map(renderOption)}</optgroup>
      ) : renderOption(option))}
    </Select>
  );
}
