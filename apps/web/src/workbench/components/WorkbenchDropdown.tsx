import React, { useEffect, useId, useMemo, useRef, useState } from 'react';

export interface WorkbenchDropdownOption {
  value: string;
  label: string;
  badge?: string;
  disabled?: boolean;
}

export interface WorkbenchDropdownProps {
  value: string;
  options: readonly WorkbenchDropdownOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  testId?: string;
  placeholder?: string;
  className?: string;
  size?: 'sm' | 'md';
  align?: 'left' | 'right' | 'auto';
  triggerProps?: Pick<React.ButtonHTMLAttributes<HTMLButtonElement>, 'style' | 'aria-required' | 'aria-invalid' | 'aria-describedby'> & {
    'data-layer'?: string;
  };
  disabled?: boolean;
}

/**
 * Custom token-styled accessible dropdown (`listbox`) replacing OS-native `<select>` controls
 * across the Design Loom workbench so borders, focus rings, chevrons, and menus stay cohesive.
 */
export const WorkbenchDropdown: React.FC<WorkbenchDropdownProps> = ({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  placeholder = '',
  className,
  size = 'md',
  align = 'left',
  triggerProps,
  disabled = false,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();
  const valueId = `${listboxId}-value`;

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? options[0] ?? null,
    [options, value],
  );

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) optionRefs.current[highlightedIndex]?.focus();
  }, [highlightedIndex, open]);

  // The preview may be scaled, with controls against either edge of the frame.
  // Measure the open list in viewport coordinates, including ancestor transforms.
  React.useLayoutEffect(() => {
    if (!open || align !== 'auto') return;
    const anchor = triggerRef.current;
    const menu = rootRef.current?.querySelector<HTMLElement>('[role="listbox"]');
    if (!anchor || !menu) return;
    const frame = anchor.closest('[data-dropdown-boundary]');
    const adjust = () => {
      const rect = anchor.getBoundingClientRect();
      const size = menu.getBoundingClientRect();
      const box = frame?.getBoundingClientRect();
      const below = Math.min(window.innerHeight, box?.bottom ?? Infinity) - rect.bottom;
      const before = rect.top - Math.max(0, box?.top ?? 0);
      const left = rect.right - Math.max(0, box?.left ?? 0);
      const after = Math.min(window.innerWidth, box?.right ?? Infinity) - rect.left;
      const above = below < size.height && before > below;
      const right = after < size.width && left > after;
      menu.style.top = above ? 'auto' : '100%';
      menu.style.bottom = above ? '100%' : 'auto';
      menu.style.left = right ? 'auto' : '0';
      menu.style.right = right ? '0' : 'auto';
    };
    adjust();
    window.addEventListener('resize', adjust);
    window.addEventListener('scroll', adjust, true);
    return () => {
      window.removeEventListener('resize', adjust);
      window.removeEventListener('scroll', adjust, true);
    };
  }, [align, open]);

  const openMenu = () => {
    if (disabled || options.length === 0) return;
    const currentIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    const fallbackIdx = options.findIndex((opt) => !opt.disabled);
    setHighlightedIndex(currentIdx >= 0 ? currentIdx : fallbackIdx);
    setOpen(true);
  };

  const commitOption = (opt: WorkbenchDropdownOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const moveHighlight = (delta: 1 | -1) => {
    if (options.length === 0) return;
    let idx = highlightedIndex >= 0 ? highlightedIndex : options.findIndex((opt) => opt.value === value);
    for (let step = 0; step < options.length; step += 1) {
      idx = (idx + delta + options.length) % options.length;
      if (!options[idx]?.disabled) {
        setHighlightedIndex(idx);
        return;
      }
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else {
        moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (open) {
        event.preventDefault();
        const highlighted = options[highlightedIndex];
        if (highlighted && !highlighted.disabled) {
          commitOption(highlighted);
        } else {
          setOpen(false);
        }
      }
    }
  };

  return (
    <div
      ref={rootRef}
      className={`wb-dropdown ${className ?? ''}`.trim()}
      onKeyDown={handleKeyDown}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        {...triggerProps}
        type="button"
        className={`wb-dropdown-trigger ${size === 'sm' ? 'wb-dropdown-trigger--sm' : ''} ${
          open ? 'is-open' : ''
        }`.trim()}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        aria-describedby={ariaLabel ? valueId : undefined}
        data-testid={testId}
        disabled={disabled}
        onClick={() => {
          if (open) {
            setOpen(false);
          } else {
            openMenu();
          }
        }}
      >
        <span id={valueId} className="wb-dropdown-label">{selectedOption?.label ?? placeholder}</span>
        <svg
          className="wb-dropdown-chevron"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3 4.5L6 7.5L9 4.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className={`wb-dropdown-menu ${align === 'right' ? 'wb-dropdown-menu--right' : ''}`.trim()}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === highlightedIndex;
            return (
              <button
                key={opt.value}
                ref={(element) => { optionRefs.current[idx] = element; }}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                disabled={opt.disabled}
                className={`wb-dropdown-option ${isSelected ? 'is-selected' : ''} ${
                  isHighlighted ? 'is-highlighted' : ''
                }`.trim()}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onClick={() => commitOption(opt)}
              >
                <span className="wb-dropdown-check" aria-hidden="true">
                  {isSelected ? (
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                      <path
                        d="M2.5 6.2L4.9 8.6L9.5 3.6"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : null}
                </span>
                <span className="wb-dropdown-option-label">{opt.label}</span>
                {opt.badge ? <span className="wb-dropdown-option-badge">{opt.badge}</span> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
