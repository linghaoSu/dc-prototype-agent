import { useState, type FormEvent } from 'react';
import { UsageBudgetUpdateSchema, UsagePriceQuoteInputSchema, type UsageAmount, type UsageAttempt, type UsageBudget, type UsagePriceQuote, type UsagePriceQuoteInput } from '@open-design/contracts';
import { Button } from '@open-design/components';
import { useI18n } from '../../../i18n';
import { authSessionAuthorityGeneration, useAuthSession } from '../../../runtime/auth/use-auth-session';
import { useUsage } from '../../../runtime/usage/use-usage';
import { StatusPill } from '../StatusPill';
import { UsageAttribution } from './UsageAttribution';
import styles from './UsageSection.module.css';

export function UsageSection({ projectId = null, projectName = null, onOpenCredential }: { projectId?: string | null; projectName?: string | null; onOpenCredential?: (credentialId: string) => void }) {
  const session = useAuthSession();
  const { t } = useI18n();
  const principal = session.me?.principal;
  if (session.status !== 'ready' || session.fetchedAt === 0) return <p role="status">{t('usage.loading')}</p>;
  if (principal?.kind !== 'user' && principal?.kind !== 'local-implicit') return <p>{t('usage.signIn')}</p>;
  const epoch = authSessionAuthorityGeneration();
  // A new session mounts fresh data, drafts and callbacks. Old async work is
  // independently fenced in the hook before dispatch and after every await.
  return <>
    <UsageAttribution key={`attr:${epoch}:${projectId ?? ''}`} authorityEpoch={epoch} projectId={projectId} projectName={projectName} {...(onOpenCredential ? { onOpenCredential } : {})} />
    <UsageSession key={`${epoch}:${projectId ?? ''}`} authorityEpoch={epoch} projectId={projectId} projectName={projectName} />
  </>;
}

function UsageSession({ authorityEpoch, projectId, projectName }: { authorityEpoch: number; projectId: string | null; projectName: string | null }) {
  const [projectScope, setProjectScope] = useState(false);
  return <UsageScope key={projectScope ? projectId : 'personal'} authorityEpoch={authorityEpoch} projectId={projectId} projectName={projectName} projectScope={projectScope} setProjectScope={setProjectScope} />;
}

function UsageScope({ authorityEpoch, projectId, projectName, projectScope, setProjectScope }: { authorityEpoch: number; projectId: string | null; projectName: string | null; projectScope: boolean; setProjectScope: (value: boolean) => void }) {
  const { t, locale } = useI18n();
  const usage = useUsage(authorityEpoch, projectScope ? projectId : null);
  const date = (value: number) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(value);
  return <section className={styles.section} data-testid="usage-section" aria-busy={usage.loading || usage.busy}>
    <h3 className={styles.sectionTitle}>{t('usage.attr.costTitle')}</h3>
    <div className={styles.toolbar}>
      <div className={styles.scopes} aria-label={t('usage.scope')}>
        <button type="button" aria-pressed={!projectScope} onClick={() => setProjectScope(false)}>{t('usage.personal')}</button>
        {projectId ? <button type="button" aria-pressed={projectScope} onClick={() => setProjectScope(true)}>{projectName ?? t('usage.currentProject')}</button> : null}
      </div>
      <Button variant="ghost" disabled={usage.loading || usage.busy} onClick={() => void usage.reload()}>{t('usage.refresh')}</Button>
    </div>
    {usage.loading ? <p role="status">{t('usage.loading')}</p> : null}
    {usage.error ? <p className={styles.notice} role="alert">{t(`usage.error.${usage.error}`)}</p> : null}
    {usage.data ? <>
      <p className={styles.period}>{date(usage.data.periodStart)} — {date(usage.data.periodEnd - 1)} · UTC</p>
      <div className={styles.summary}>
        <Metric label={t('usage.totalTokens')} amount={usage.data.totals.tokens.total} />
        <Metric label={t('usage.reportedCost')} amount={usage.data.totals.cost} />
        <Metric label={t('usage.estimatedCost')} amount={usage.data.totals.estimatedCost} />
      </div>
      <p className={styles.hint}>{t('usage.coverageHint')}</p>
      <AttemptTable attempts={usage.data.attempts} />
      {!projectScope && usage.data.budget ? <BudgetForm key={`${usage.data.budget.periodStart}:${usage.data.budget.monthlyLimitUsd}`} budget={usage.data.budget} busy={usage.busy} save={usage.saveBudget} /> : null}
      {!projectScope ? <PriceQuotes prices={usage.data.prices} busy={usage.busy} save={usage.savePrice} /> : null}
    </> : null}
  </section>;
}

function Metric({ label, amount, compact = false }: { label: string; amount: UsageAmount; compact?: boolean }) {
  const { t, locale } = useI18n();
  const value = amount.availability !== 'unknown' && amount.value !== null && Number.isFinite(amount.value)
    ? new Intl.NumberFormat(locale, amount.unit === 'USD' ? { style: 'currency', currency: 'USD', maximumSignificantDigits: 8 } : { maximumFractionDigits: 0 }).format(amount.value)
    : t('usage.unknown');
  const source = {
    provider_reported: 'usage.providerReported', agent_reported: 'usage.agentReported', operator_quote: 'usage.operatorQuote', unknown: 'usage.unknownSource',
  } as const;
  const confidence = { reported: 'usage.reported', estimated: 'usage.estimated', unknown: 'usage.unknownConfidence' } as const;
  return <div className={compact ? styles.compactMetric : styles.metric} data-testid={`usage-amount-${amount.unit}`}>
    {!compact ? <span className={styles.label}>{label}</span> : null}
    <strong>{value}</strong>
    <small>{amount.availability === 'partial' ? `${t('usage.partial')} · ` : ''}{t(source[amount.source])} · {t(confidence[amount.confidence])}</small>
  </div>;
}

function AttemptTable({ attempts }: { attempts: UsageAttempt[] }) {
  const { t, locale } = useI18n();
  if (!attempts.length) return <div className={styles.empty}><h3>{t('usage.emptyTitle')}</h3><p>{t('usage.emptyBody')}</p></div>;
  const time = (value: number) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(value);
  return <div className={styles.tableWrap}><table className={styles.table}>
    <caption>{t('usage.attempts')}</caption>
    <thead><tr><th>{t('usage.started')}</th><th>{t('usage.model')}</th><th>{t('usage.totalTokens')}</th><th>{t('usage.reportedCost')}</th><th>{t('usage.estimatedCost')}</th></tr></thead>
    <tbody>{attempts.map((attempt) => <tr key={`${attempt.runId}:${attempt.attempt}`}>
      <td><span>{time(attempt.startedAt)}</span><details><summary>{t('usage.attemptLabel', { run: attempt.runId.slice(0, 8), attempt: attempt.attempt + 1 })}</summary>
        <div className={styles.detail}>
          <StatusPill>{t(`usage.status.${attempt.status}`)}</StatusPill>
          <dl>{(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map((kind) => <div key={kind}><dt>{t(`usage.tokens.${kind}`)}</dt><dd><Metric compact label={t(`usage.tokens.${kind}`)} amount={attempt.tokens[kind]} /></dd></div>)}</dl>
          {attempt.priceQuote ? <p>{t('usage.quoteUsed', { source: attempt.priceQuote.sourceLabel, date: time(attempt.priceQuote.recordedAt) })}<br />{t('usage.quoteRates', { input: attempt.priceQuote.inputUsdPerMillion, output: attempt.priceQuote.outputUsdPerMillion })}<br />{t('usage.quoteCacheRates', { read: attempt.priceQuote.cacheReadUsdPerMillion ?? t('usage.unknown'), write: attempt.priceQuote.cacheWriteUsdPerMillion ?? t('usage.unknown') })}</p> : null}
          {attempt.limitations.length ? <p>{t('usage.incompleteAttempt')}</p> : null}
        </div>
      </details></td>
      <td><span>{attempt.model ?? t('usage.unknownModel')}</span><small className={styles.sub}>{attempt.agentId ?? t('usage.unknownAgent')}</small></td>
      <td><Metric compact label={t('usage.totalTokens')} amount={attempt.tokens.total} /></td>
      <td><Metric compact label={t('usage.reportedCost')} amount={attempt.cost} /></td>
      <td><Metric compact label={t('usage.estimatedCost')} amount={attempt.estimatedCost} /></td>
    </tr>)}</tbody>
  </table></div>;
}

function BudgetForm({ budget, busy, save }: { budget: UsageBudget; busy: boolean; save: (limit: number | null) => Promise<void> }) {
  const { t, locale } = useI18n();
  const [limit, setLimit] = useState(budget.monthlyLimitUsd?.toString() ?? '');
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = UsageBudgetUpdateSchema.safeParse({ monthlyLimitUsd: limit.trim() ? Number(limit) : null });
    setInvalid(!parsed.success);
    if (parsed.success) void save(parsed.data.monthlyLimitUsd);
  };
  const spend = budget.knownSpendUsd === null ? t('usage.unknown') : new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumSignificantDigits: 8 }).format(budget.knownSpendUsd);
  return <form className={styles.block} onSubmit={submit} data-testid="usage-budget">
    <div className={styles.head}><h3>{t('usage.budget')}</h3><StatusPill>{t('usage.advisory')}</StatusPill></div>
    <p className={styles.hint}>{t('usage.budgetHint')}</p>
    <p>{t('usage.knownSpend', { amount: spend })} <StatusPill>{t(`usage.budgetStatus.${budget.status}`)}</StatusPill></p>
    {budget.unknownCostAttempts > 0 ? <p className={styles.hint}>{t('usage.unknownCostAttempts', { count: budget.unknownCostAttempts })}</p> : null}
    <div className={styles.formRow}><label>{t('usage.monthlyLimit')}<input type="number" min="0" step="any" value={limit} onChange={(event) => setLimit(event.target.value)} disabled={busy} /></label><Button type="submit" disabled={busy}>{t('usage.saveBudget')}</Button></div>
    {invalid ? <p role="alert">{t('usage.invalidBudget')}</p> : null}
  </form>;
}

function PriceQuotes({ prices, busy, save }: { prices: UsagePriceQuote[]; busy: boolean; save: (input: UsagePriceQuoteInput) => Promise<void> }) {
  const { t, locale } = useI18n();
  const [draft, setDraft] = useState({ agentId: 'byok-opencode', model: '', sourceLabel: '', inputUsdPerMillion: '', outputUsdPerMillion: '', cacheReadUsdPerMillion: '', cacheWriteUsdPerMillion: '' });
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const rate = (value: string) => value.trim() ? Number(value) : null;
    const parsed = UsagePriceQuoteInputSchema.safeParse({ ...draft, inputUsdPerMillion: rate(draft.inputUsdPerMillion), outputUsdPerMillion: rate(draft.outputUsdPerMillion), cacheReadUsdPerMillion: rate(draft.cacheReadUsdPerMillion), cacheWriteUsdPerMillion: rate(draft.cacheWriteUsdPerMillion) });
    setInvalid(!parsed.success);
    if (parsed.success) void save(parsed.data);
  };
  return <section className={styles.block}>
    <h3>{t('usage.priceQuotes')}</h3><p className={styles.hint}>{t('usage.priceHint')}</p>
    {prices.length ? <ul className={styles.prices}>{prices.map((quote) => <li key={`${quote.agentId}:${quote.model}`}><strong>{quote.model}</strong><span>{quote.agentId}</span><span>{t('usage.quoteRates', { input: quote.inputUsdPerMillion, output: quote.outputUsdPerMillion })}</span><span>{t('usage.quoteCacheRates', { read: quote.cacheReadUsdPerMillion ?? t('usage.unknown'), write: quote.cacheWriteUsdPerMillion ?? t('usage.unknown') })}</span><small>{quote.sourceLabel} · {new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(quote.recordedAt)}</small></li>)}</ul> : <p className={styles.hint}>{t('usage.noQuotes')}</p>}
    <details><summary>{t('usage.addQuote')}</summary><form onSubmit={submit} className={styles.quoteForm}>
      {(['agentId', 'model', 'sourceLabel', 'inputUsdPerMillion', 'outputUsdPerMillion', 'cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion'] as const).map((key) => <label key={key}>{t(`usage.quoteField.${key}`)}<input required={!key.startsWith('cache')} type={key.endsWith('Million') ? 'number' : 'text'} min={key.endsWith('Million') ? '0' : undefined} step={key.endsWith('Million') ? 'any' : undefined} value={draft[key]} onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} disabled={busy} /></label>)}
      <Button type="submit" disabled={busy}>{t('usage.saveQuote')}</Button>
      {invalid ? <p role="alert">{t('usage.invalidQuote')}</p> : null}
    </form></details>
  </section>;
}
