import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { UsageBucket } from '@open-design/contracts';
import { useI18n } from '../../../i18n';
import styles from './UsageTrendChart.module.css';

export interface TrendSeries {
  id: string;
  label: string;
  /** One value per bucket, aligned with `buckets`. */
  values: number[];
}

const HEIGHT = 200;
const PAD = { top: 12, right: 16, bottom: 26, left: 48 };

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exponent = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((m) => m * exponent >= value) ?? 10;
  return step * exponent;
}

/**
 * Token totals per bucket, one 2px line per series (≤ 5: the caller folds the
 * rest into "Other"). Categorical slots come from `--usage-series-N`, validated
 * for the light and dark settings surfaces. The crosshair snaps to the nearest
 * bucket and the readout lists every series there; arrow keys move it too.
 */
export function UsageTrendChart({ buckets, bucket, series, label }: { buckets: number[]; bucket: UsageBucket; series: TrendSeries[]; label: string }) {
  const { locale } = useI18n();
  const wrap = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(640);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    const node = wrap.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setWidth(Math.max(240, Math.round(entry.contentRect.width))); });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const compact = useMemo(() => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }), [locale]);
  const full = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }), [locale]);
  const time = useMemo(() => new Intl.DateTimeFormat(locale, bucket === 'hour'
    ? { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }
    : { month: 'short', day: 'numeric', timeZone: 'UTC' }), [bucket, locale]);
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.values)));
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (buckets.length <= 1 ? plotW / 2 : (i / (buckets.length - 1)) * plotW);
  const y = (v: number) => PAD.top + plotH - (v / max) * plotH;
  const ticks = [0, max / 2, max];
  const xLabels = buckets.length > 2 ? [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1] : buckets.map((_, i) => i);

  const pick = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width)));
    setActive(Math.round(ratio * (buckets.length - 1)));
  };
  const key = (event: KeyboardEvent<SVGRectElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    setActive((current) => {
      const from = current ?? buckets.length - 1;
      return Math.min(buckets.length - 1, Math.max(0, from + (event.key === 'ArrowLeft' ? -1 : 1)));
    });
  };
  const tooltipLeft = active === null ? 0 : Math.min(width - 180, Math.max(0, x(active) + 12));

  return (
    <div className={styles.root} ref={wrap}>
      {series.length > 1 ? (
        <ul className={styles.legend}>
          {series.map((s, i) => <li key={s.id}><span className={styles.key} style={{ background: `var(--usage-series-${i + 1})` }} aria-hidden />{s.label}</li>)}
        </ul>
      ) : null}
      <svg className={styles.svg} width={width} height={HEIGHT} role="img" aria-label={label}>
        {ticks.map((tick) => (
          <g key={tick}>
            <line className={tick === 0 ? styles.baseline : styles.grid} x1={PAD.left} x2={width - PAD.right} y1={y(tick)} y2={y(tick)} />
            <text className={styles.tick} x={PAD.left - 8} y={y(tick)} dy="0.32em" textAnchor="end">{compact.format(tick)}</text>
          </g>
        ))}
        {xLabels.map((i) => (
          <text key={i} className={styles.tick} x={x(i)} y={HEIGHT - 6} textAnchor={i === 0 ? 'start' : i === buckets.length - 1 ? 'end' : 'middle'}>{time.format(buckets[i]!)}</text>
        ))}
        {series.map((s, si) => (
          <g key={s.id} style={{ color: `var(--usage-series-${si + 1})` }}>
            <polyline className={styles.line} points={s.values.map((v, i) => `${x(i)},${y(v)}`).join(' ')} />
            {s.values.length ? <circle className={styles.dot} cx={x(s.values.length - 1)} cy={y(s.values[s.values.length - 1]!)} r={4} /> : null}
          </g>
        ))}
        {active !== null ? (
          <g>
            <line className={styles.crosshair} x1={x(active)} x2={x(active)} y1={PAD.top} y2={PAD.top + plotH} />
            {series.map((s, si) => <circle key={s.id} className={styles.dot} style={{ color: `var(--usage-series-${si + 1})` }} cx={x(active)} cy={y(s.values[active] ?? 0)} r={4} />)}
          </g>
        ) : null}
        <rect
          className={styles.hit}
          x={PAD.left - 8} y={PAD.top} width={plotW + 16} height={plotH}
          tabIndex={0}
          aria-label={label}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => setActive(null)}
          onFocus={() => setActive((current) => current ?? buckets.length - 1)}
          onBlur={() => setActive(null)}
          onKeyDown={key}
        />
      </svg>
      {active !== null ? (
        <div className={styles.tooltip} style={{ left: tooltipLeft }} role="status">
          <div className={styles.tooltipTime}>{time.format(buckets[active]!)}</div>
          {series.map((s, si) => (
            <div key={s.id} className={styles.tooltipRow}>
              <span className={styles.lineKey} style={{ background: `var(--usage-series-${si + 1})` }} aria-hidden />
              <strong>{full.format(s.values[active] ?? 0)}</strong>
              <span>{s.label}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
