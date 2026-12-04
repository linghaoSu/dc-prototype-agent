import { useEffect, useMemo, useState } from 'react';
import { USAGE_PERSONAL_CREDENTIAL_ID, type UsageBucket, type UsageCounts, type UsageGroup, type UsageSummaryGroupRow } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useI18n } from '../../../i18n';
import { useUsageSummary } from '../../../runtime/usage/use-usage-summary';
import { UsageTrendChart, type TrendSeries } from './UsageTrendChart';
import styles from './UsageAttribution.module.css';

const RANGES = [
  { id: '24h', bucket: 'hour' },
  { id: '7d', bucket: 'day' },
  { id: '30d', bucket: 'day' },
  { id: '90d', bucket: 'day' },
] as const satisfies ReadonlyArray<{ id: string; bucket: UsageBucket }>;
type RangeId = (typeof RANGES)[number]['id'];
const GROUPS: UsageGroup[] = ['credential', 'user', 'project', 'workspace', 'agent'];
type Scope = 'mine' | 'project' | 'all';
/** Lines drawn directly; the rest fold into one "Other" line (palette slot 5). */
const DIRECT_SERIES = 4;

/**
 * P4 attribution: tokens and Run / request counts by credential, user,
 * project, workspace or agent. Filters sit in one row and scope every figure
 * below them; the table is the chart's table view.
 */
export function UsageAttribution({ authorityEpoch, projectId, projectName, onOpenCredential }: {
  authorityEpoch: number;
  projectId: string | null;
  projectName: string | null;
  onOpenCredential?: (credentialId: string) => void;
}) {
  const { t, locale } = useI18n();
  const [range, setRange] = useState<RangeId>('7d');
  const [group, setGroup] = useState<UsageGroup>('credential');
  const [scope, setScope] = useState<Scope>('mine');
  const bucket = RANGES.find((r) => r.id === range)!.bucket;
  const summary = useUsageSummary(authorityEpoch, {
    group, bucket, from: range,
    ...(scope === 'all' ? { scope: 'all' as const } : {}),
    ...(scope === 'project' && projectId ? { projectId } : {}),
  });
  // Learned from the first answer; the daemon re-checks on every `scope=all` read.
  const [canReadAll, setCanReadAll] = useState(false);
  useEffect(() => { if (summary.data?.canReadAll) setCanReadAll(true); }, [summary.data]);
  const number = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }), [locale]);

  const groupLabel = (row: UsageSummaryGroupRow) => row.key === null ? t('usage.attr.notRecorded')
    : group === 'credential' && row.key === USAGE_PERSONAL_CREDENTIAL_ID ? t('usage.attr.personalKeys') : row.key;
  const data = summary.data;
  const series: TrendSeries[] = (() => {
    if (!data) return [];
    const rows = data.groups;
    const direct = rows.length <= DIRECT_SERIES + 1 ? rows : rows.slice(0, DIRECT_SERIES);
    const lines: TrendSeries[] = direct.map((row) => ({ id: String(row.key), label: groupLabel(row), values: row.series.map((p) => p.totalTokens) }));
    if (rows.length > direct.length) {
      const rest = rows.slice(direct.length);
      lines.push({ id: '__other', label: t('usage.attr.other'), values: data.series.map((_, i) => rest.reduce((sum, row) => sum + (row.series[i]?.totalTokens ?? 0), 0)) });
    }
    return lines;
  })();

  const scopes: Scope[] = ['mine', ...(projectId ? ['project' as const] : []), ...(canReadAll ? ['all' as const] : [])];
  return (
    <section className={styles.root} data-testid="usage-attribution" aria-busy={summary.loading}>
      <div className={styles.head}>
        <h3>{t('usage.attr.title')}</h3>
        <Button variant="ghost" disabled={summary.loading} onClick={() => void summary.reload()}>{t('usage.refresh')}</Button>
      </div>
      <p className={styles.hint}>{t('usage.attr.hint')}</p>
      <div className={styles.filters}>
        <Segmented label={t('usage.attr.range')} value={range} options={RANGES.map((r) => ({ id: r.id, label: t(`usage.attr.range.${r.id}`) }))} onChange={setRange} />
        <Segmented label={t('usage.attr.groupBy')} value={group} options={GROUPS.map((g) => ({ id: g, label: t(`usage.attr.group.${g}`) }))} onChange={setGroup} />
        {scopes.length > 1 ? (
          <Segmented label={t('usage.scope')} value={scope} options={scopes.map((s) => ({ id: s, label: s === 'project' ? t('usage.attr.scope.project', { name: projectName ?? t('usage.currentProject') }) : t(`usage.attr.scope.${s}`) }))} onChange={setScope} />
        ) : null}
      </div>
      {summary.error ? <p className={styles.notice} role="alert">{t(`usage.error.${summary.error}`)}</p> : null}
      {!data && summary.loading ? <p role="status">{t('usage.loading')}</p> : null}
      {data ? (
        <div className={summary.loading ? styles.stale : undefined}>
          <dl className={styles.tiles}>
            <Tile label={t('usage.attr.totalTokens')} value={number.format(data.totals.totalTokens)} />
            <Tile label={t('usage.attr.runs')} value={number.format(data.totals.runs)} />
            <Tile label={t('usage.attr.requests')} value={number.format(data.totals.requests)} />
          </dl>
          {data.totals.unknownAttempts > 0 ? <p className={styles.hint}>{t('usage.attr.unknownAttempts', { count: data.totals.unknownAttempts })}</p> : null}
          {data.groups.length ? (
            <>
              <h4 className={styles.chartTitle}>{t('usage.attr.chartTitle')}</h4>
              <UsageTrendChart
                buckets={data.series.map((p) => p.bucketStart)}
                bucket={data.bucket}
                series={series}
                label={t('usage.attr.chartLabel', { group: t(`usage.attr.group.${group}`) })}
              />
              <SummaryTable rows={data.groups} totals={data.totals} label={groupLabel} group={group} format={(v) => number.format(v)} onOpenCredential={onOpenCredential} />
            </>
          ) : <p className={styles.empty}>{t('usage.attr.empty')}</p>}
        </div>
      ) : null}
    </section>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ id: T; label: string }>; onChange: (value: T) => void }) {
  return (
    <div className={styles.segmented} role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={option.id === value} onClick={() => onChange(option.id)}>{option.label}</button>
      ))}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return <div className={styles.tile}><dt>{label}</dt><dd>{value}</dd></div>;
}

function SummaryTable({ rows, totals, label, group, format, onOpenCredential }: {
  rows: UsageSummaryGroupRow[];
  totals: UsageCounts;
  label: (row: UsageSummaryGroupRow) => string;
  group: UsageGroup;
  format: (value: number) => string;
  onOpenCredential: ((credentialId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const columns = ['runs', 'requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens'] as const;
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <caption>{t('usage.attr.tableCaption', { group: t(`usage.attr.group.${group}`) })}</caption>
        <thead>
          <tr>
            <th scope="col">{t(`usage.attr.group.${group}`)}</th>
            {columns.map((c) => <th key={c} scope="col" className={styles.num}>{t(`usage.attr.col.${c}`)}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={String(row.key)}>
              <th scope="row">
                <span className={styles.rowKey}>{label(row)}</span>
                {group === 'credential' && row.key && row.key !== USAGE_PERSONAL_CREDENTIAL_ID && onOpenCredential ? (
                  <button type="button" className={styles.link} onClick={() => onOpenCredential(row.key!)}>{t('usage.attr.openCredential')}</button>
                ) : null}
                {row.totals.unknownAttempts > 0 ? <small>{t('usage.attr.unknownAttempts', { count: row.totals.unknownAttempts })}</small> : null}
              </th>
              {columns.map((c) => <td key={c} className={styles.num}>{format(row.totals[c])}</td>)}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">{t('usage.attr.total')}</th>
            {columns.map((c) => <td key={c} className={styles.num}>{format(totals[c])}</td>)}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
