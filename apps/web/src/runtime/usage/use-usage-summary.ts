import { useCallback, useEffect, useRef, useState } from 'react';
import type { UsageSummaryResponse } from '@open-design/contracts';
import { fetchUsageSummary, UsageApiError, type UsageSummaryRequest } from '../../providers/usage';
import { authSessionAuthorityGeneration } from '../auth/use-auth-session';
import type { UsageFailure } from './use-usage';

/**
 * P4 attribution summary. A refetch keeps the previous result on screen
 * (the panel dims it) so switching range or dimension never flashes empty;
 * a result from an older session or an older query is dropped.
 */
export function useUsageSummary(authorityEpoch: number, query: UsageSummaryRequest) {
  const [data, setData] = useState<UsageSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<UsageFailure | null>(null);
  const sequence = useRef(0);
  const pending = useRef<AbortController | null>(null);
  const key = JSON.stringify(query);
  const current = useCallback(() => authorityEpoch === authSessionAuthorityGeneration(), [authorityEpoch]);

  const reload = useCallback(async () => {
    if (!current()) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const mine = ++sequence.current;
    setLoading(true); setError(null);
    try {
      const next = await fetchUsageSummary(JSON.parse(key) as UsageSummaryRequest, controller.signal);
      if (!current() || mine !== sequence.current) return;
      // A body that is not a summary (an older daemon, a proxy page) is a failure, not an empty chart.
      if (!Array.isArray(next?.groups) || !Array.isArray(next?.series) || !next.totals) { setData(null); setError('failed'); return; }
      setData(next);
    } catch (cause) {
      if (!current() || mine !== sequence.current || controller.signal.aborted) return;
      setData(null);
      setError(cause instanceof UsageApiError && [401, 403, 404].includes(cause.status) ? 'forbidden'
        : cause instanceof UsageApiError && cause.status === 503 ? 'unavailable' : 'failed');
    } finally {
      if (current() && mine === sequence.current) setLoading(false);
    }
  }, [current, key]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => () => { sequence.current++; pending.current?.abort(); }, []);
  return { data, loading, error, reload };
}
