import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';

import styles from './StatusPill.module.css';

export type StatusPillVariant = 'neutral' | 'success' | 'warning' | 'danger';

interface BaseProps {
  variant?: StatusPillVariant;
  /** Leading dot, e.g. the "default profile" marker. */
  dot?: boolean;
  children: ReactNode;
  className?: string;
}

type SpanProps = BaseProps & { as?: 'span' } & Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'className'>;
type ButtonProps = BaseProps & { as: 'button' } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

export type StatusPillProps = SpanProps | ButtonProps;

function classes(variant: StatusPillVariant, interactive: boolean, className?: string): string {
  return [
    styles.pill,
    variant !== 'neutral' ? styles[variant] : null,
    interactive ? styles.interactive : null,
    className,
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * F12b · one pill for every "state word" the multi-user UI shows (Local /
 * Multi-user / Container / This device / From hub / Missing …). Renders a
 * `<button>` when `as="button"` so a clickable badge keeps native semantics.
 */
export function StatusPill(props: StatusPillProps) {
  const { variant = 'neutral', dot = false, children, className } = props;
  if (props.as === 'button') {
    const { as: _as, variant: _v, dot: _d, children: _c, className: _cn, ...rest } = props;
    return (
      <button type="button" className={classes(variant, true, className)} {...rest}>
        {dot ? <span className={styles.dot} aria-hidden /> : null}
        {children}
      </button>
    );
  }
  const { as: _as, variant: _v, dot: _d, children: _c, className: _cn, ...rest } = props;
  return (
    <span className={classes(variant, false, className)} {...rest}>
      {dot ? <span className={styles.dot} aria-hidden /> : null}
      {children}
    </span>
  );
}
