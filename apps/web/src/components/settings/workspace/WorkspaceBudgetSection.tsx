import { useEffect, useState } from 'react';
import { Button, Input } from '@open-design/components';
import type { UsageWorkspaceBudget } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { fetchWorkspaceBudget, saveWorkspaceBudget } from '../../../providers/usage';
import { StatusPill, type StatusPillVariant } from '../StatusPill';
import styles from './WorkspaceSection.module.css';

const STATUS_VARIANT: Record<UsageWorkspaceBudget['status'], StatusPillVariant> = {
  not_configured: 'neutral',
  within: 'success',
  exceeded: 'danger',
};

/** A whole, non-negative token count; null for an empty field; 'invalid' otherwise. */
function parseLimit(raw: string): number | null | 'invalid' {
  const value = raw.trim().replace(/[,_\s]/g, '');
  if (!value) return null;
  if (!/^\d+$/.test(value)) return 'invalid';
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : 'invalid';
}

/**
 * P4 · Settings → Workspace → daily token budget. Members read today's usage
 * against the limit; `canEdit` (the daemon's answer: `OD_ADMIN_USERS`) shows
 * the field. A run in a workspace past its limit is refused with
 * `USAGE_BUDGET_EXCEEDED`; the failure card links here.
 */
export function WorkspaceBudgetSection({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const { t, locale } = useI18n();
  const [budget, setBudget] = useState<UsageWorkspaceBudget | null>(null);
  const [draft, setDraft] = useState('');
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');

  useEffect(() => {
    const controller = new AbortController();
    setBudget(null);
    fetchWorkspaceBudget(workspaceId, controller.signal).then(
      (next) => {
        setBudget(next);
        setDraft(next.dailyTokenLimit === null ? '' : String(next.dailyTokenLimit));
      },
      () => { /* not a member / daemon without budgets: the section stays hidden */ },
    );
    return () => controller.abort();
  }, [workspaceId]);

  if (!budget) return null;
  const number = (n: number) => n.toLocaleString(locale);
  const parsed = parseLimit(draft);
  const dirty = parsed !== 'invalid' && parsed !== budget.dailyTokenLimit;
  const save = async (limit: number | null) => {
    setState('saving');
    try {
      const next = await saveWorkspaceBudget(workspaceId, limit);
      setBudget(next);
      setDraft(next.dailyTokenLimit === null ? '' : String(next.dailyTokenLimit));
      setState('saved');
    } catch {
      setState('failed');
    }
  };
  const statusLabel = budget.status === 'exceeded'
    ? t('settings.workspaceBudgetStatusExceeded')
    : budget.status === 'within' ? t('settings.workspaceBudgetStatusWithin') : t('settings.workspaceBudgetStatusNone');

  return (
    <section className="settings-section" data-testid="workspace-budget">
      <div className={styles.block}>
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('settings.workspaceBudgetTitle', { workspace: workspaceName })}</h3>
            <p className={styles.hint}>{t('settings.workspaceBudgetHint')}</p>
          </div>
          <StatusPill variant={STATUS_VARIANT[budget.status]} dot data-testid="workspace-budget-status" data-status={budget.status}>{statusLabel}</StatusPill>
        </div>
        <div className={styles.card}>
          <p className={styles.note} data-testid="workspace-budget-usage">
            {budget.dailyTokenLimit === null
              ? t('settings.workspaceBudgetUsageNoLimit', { used: number(budget.usedTokens) })
              : t('settings.workspaceBudgetUsage', { used: number(budget.usedTokens), limit: number(budget.dailyTokenLimit) })}
          </p>
          {budget.canEdit ? (
            <>
              <label className={styles.option}>
                <span>{t('settings.workspaceBudgetLimitLabel')}</span>
                <Input
                  inputMode="numeric"
                  value={draft}
                  onChange={(e) => { setDraft(e.target.value); setState('idle'); }}
                  aria-invalid={parsed === 'invalid'}
                  data-testid="workspace-budget-input"
                />
              </label>
              {parsed === 'invalid' ? <p className={styles.note} role="alert">{t('settings.workspaceBudgetInvalid')}</p> : null}
              <div className={styles.footer}>
                {state === 'saved' && !dirty ? (
                  <p className={styles.saved} role="status">{t('settings.workspaceBudgetSaved')}</p>
                ) : state === 'failed' ? (
                  <p className={styles.note} role="alert">{t('settings.workspaceBudgetFailed')}</p>
                ) : <span />}
                <div>
                  {budget.dailyTokenLimit !== null ? (
                    <Button size="sm" variant="secondary" disabled={state === 'saving'} onClick={() => void save(null)} data-testid="workspace-budget-clear">
                      {t('settings.workspaceBudgetClear')}
                    </Button>
                  ) : null}{' '}
                  <Button size="sm" variant="primary" disabled={state === 'saving' || !dirty} onClick={() => void save(parsed as number | null)} data-testid="workspace-budget-save">
                    {t('settings.workspaceBudgetSave')}
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <p className={styles.note} data-testid="workspace-budget-readonly">
              {budget.adminContact ? t('settings.workspaceBudgetReadOnlyContact', { contact: budget.adminContact }) : t('settings.workspaceBudgetReadOnly')}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
