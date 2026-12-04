import { useEffect, useState } from 'react';
import type { EffectiveRunPreferencesResponse } from '@open-design/contracts';

import { getEffectiveRunPreferences } from '../../providers/run-preferences';

/**
 * The daemon's effective run preferences for a project (`GET
 * /api/run-preferences/effective?projectId=`): which runner, model and
 * reasoning a run that names none of them gets, and where each comes from.
 * `refreshKey` re-reads it (the user's own defaults changed). Null while
 * unknown, when `projectId` is null, or when the daemon could not answer.
 */
export function useEffectiveRunPreferences(projectId: string | null, refreshKey: string): EffectiveRunPreferencesResponse | null {
  const [state, setState] = useState<{ key: string; data: EffectiveRunPreferencesResponse | null }>({ key: '', data: null });
  const key = projectId ? `${projectId}\u0000${refreshKey}` : '';
  useEffect(() => {
    if (!projectId) return undefined;
    let cancelled = false;
    const load = () => {
      getEffectiveRunPreferences({ projectId }).then(
        (data) => { if (!cancelled) setState({ key, data }); },
        () => { if (!cancelled) setState((prev) => (prev.key === key ? prev : { key, data: null })); },
      );
    };
    load();
    // A team layer edited elsewhere (Settings, another member, `od prefs`) shows up on return.
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    return () => { cancelled = true; window.removeEventListener('focus', onFocus); };
  }, [key, projectId]);
  // A previous project's answer never stands in for this one.
  return state.key === key ? state.data : null;
}
