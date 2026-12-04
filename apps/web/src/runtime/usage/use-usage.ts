import { useCallback, useEffect, useRef, useState } from 'react';
import type { UsagePriceQuoteInput, UsageResponse } from '@open-design/contracts';
import { fetchUsage, saveUsageBudget, saveUsagePrice, UsageApiError } from '../../providers/usage';
import { authSessionAuthorityGeneration } from '../auth/use-auth-session';

export type UsageFailure = 'forbidden' | 'unavailable' | 'failed';

function failure(cause: unknown): UsageFailure {
  return cause instanceof UsageApiError && [401, 403, 404].includes(cause.status)
    ? 'forbidden' : cause instanceof UsageApiError && cause.status === 503 ? 'unavailable' : 'failed';
}

/** Personal and project reads use daemon authority; no browser totals or account cache. */
export function useUsage(authorityEpoch: number, projectId: string | null) {
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UsageFailure | null>(null);
  const alive = useRef(true);
  const requestSequence = useRef(0);
  const pendingRead = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const current = useCallback(() => alive.current && authorityEpoch === authSessionAuthorityGeneration(), [authorityEpoch]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; pendingRead.current?.abort(); };
  }, []);

  const reload = useCallback(async () => {
    if (!current()) return;
    pendingRead.current?.abort();
    const controller = new AbortController();
    pendingRead.current = controller;
    const sequence = ++requestSequence.current;
    setLoading(true); setData(null); setError(null);
    try {
      const next = await fetchUsage(projectId ? { scope: 'project', projectId } : { scope: 'personal' }, controller.signal);
      if (current() && sequence === requestSequence.current) setData(next);
    } catch (cause) {
      if (current() && sequence === requestSequence.current && !controller.signal.aborted) setError(failure(cause));
    } finally {
      if (current() && sequence === requestSequence.current) setLoading(false);
    }
  }, [current, projectId]);
  useEffect(() => { void reload(); }, [reload]);

  const mutate = async (action: () => Promise<unknown>) => {
    if (!current() || projectId || saving.current) return;
    saving.current = true; setBusy(true); setError(null);
    try {
      await action();
      if (current()) await reload();
    } catch (cause) {
      if (current()) { setData(null); setError(failure(cause)); }
    } finally {
      if (current()) { saving.current = false; setBusy(false); }
    }
  };

  const visibleData = data?.scope === (projectId ? 'project' : 'personal') ? data : null;
  return { data: visibleData, loading, busy, error, reload,
    saveBudget: (limit: number | null) => mutate(() => saveUsageBudget(limit)),
    savePrice: (input: UsagePriceQuoteInput) => mutate(() => saveUsagePrice(input)),
  };
}
