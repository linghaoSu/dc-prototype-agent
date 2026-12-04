import { useEffect, useMemo, useState } from 'react';
import { Button, Input, Select } from '@open-design/components';
import { formatCredentialScope, isCredentialRunner, type AgentInfo, type EffectiveRunPreferencesResponse, type RunPreferenceSource, type RunPreferencesResponse } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import { getEffectiveRunPreferences, getRunPreferences, putRunPreferences } from '../../../providers/run-preferences';
import { useCredentialRoute } from '../../../runtime/credentials/use-credentials';
import { providerModelLock } from '../../../runtime/credentials/route-view';
import {
  RUN_PREFERENCE_SOURCE_KEYS,
  draftFromPreferences,
  draftsEqual,
  preferencesFromDraft,
  type CredentialManageTarget,
  type RunPreferencesDraft,
} from '../../../runtime/run-preferences/view';
import { RunnerCredentialLine } from './RunnerCredentialLine';
import styles from './RunPreferences.module.css';

export type RunPreferencesScopeKind = 'personal' | 'project' | 'workspace' | 'system';

const SOURCE_KEYS = RUN_PREFERENCE_SOURCE_KEYS;

export interface RunPreferencesScopeBarProps {
  value: RunPreferencesScopeKind;
  onChange: (next: RunPreferencesScopeKind) => void;
  projectAvailable: boolean;
  workspaceAvailable: boolean;
  /** Single-user: system is the same app-config as personal, so it is not offered. */
  systemAvailable: boolean;
}

/** Top of Settings → Runners & models: which layer of the run-preference chain is being edited. */
export function RunPreferencesScopeBar({ value, onChange, projectAvailable, workspaceAvailable, systemAvailable }: RunPreferencesScopeBarProps) {
  const { t } = useI18n();
  const options: Array<{ id: RunPreferencesScopeKind; label: keyof Dict; available: boolean }> = [
    { id: 'personal', label: 'runPrefs.scope.personal', available: true },
    { id: 'project', label: 'runPrefs.scope.project', available: projectAvailable },
    { id: 'workspace', label: 'runPrefs.scope.workspace', available: workspaceAvailable },
    { id: 'system', label: 'runPrefs.scope.system', available: systemAvailable },
  ];
  return (
    <div className={styles.scopeBar} role="radiogroup" aria-label={t('runPrefs.scope.aria')} data-testid="run-prefs-scope-bar">
      {options.filter((o) => o.id !== 'system' || o.available).map((option) => (
        <Button
          key={option.id}
          type="button"
          size="sm"
          variant={value === option.id ? 'primary' : 'ghost'}
          role="radio"
          aria-checked={value === option.id}
          disabled={!option.available}
          title={option.available ? undefined : t('runPrefs.scope.unavailable')}
          onClick={() => onChange(option.id)}
          data-testid={`run-prefs-scope-${option.id}`}
        >
          {t(option.label)}
        </Button>
      ))}
    </div>
  );
}

export interface TeamRunPreferencesPanelProps {
  scope: Exclude<RunPreferencesScopeKind, 'personal'>;
  projectId: string | null;
  workspaceId: string | null;
  agents: readonly AgentInfo[];
  credentialRouting: boolean;
  onManageCredentials: (target: CredentialManageTarget) => void;
}

/**
 * One team layer (project / workspace / system) of the run-preference chain:
 * runner plus per-runner model and reasoning, every field optional ("inherit").
 * Reads and writes `GET|PUT /api/run-preferences`; the effective answer shows
 * what an empty field inherits and when a provider mapping decides the model.
 */
export function TeamRunPreferencesPanel({ scope, projectId, workspaceId, agents, credentialRouting, onManageCredentials }: TeamRunPreferencesPanelProps) {
  const { t } = useI18n();
  const scopeId = scope === 'system'
    ? 'system'
    : formatCredentialScope(scope === 'project' ? { kind: 'project', ref: projectId ?? '' } : { kind: 'workspace', ref: workspaceId ?? '' });
  const [layer, setLayer] = useState<RunPreferencesResponse | null>(null);
  const [draft, setDraft] = useState<RunPreferencesDraft>({ runner: '', agents: {} });
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'saving' | 'saved'>('loading');
  const [effective, setEffective] = useState<Record<string, EffectiveRunPreferencesResponse>>({});
  const [nonce, setNonce] = useState(0);

  const installed = useMemo(() => agents.filter((a) => a.available), [agents]);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    getRunPreferences(scopeId).then(
      (response) => {
        if (cancelled) return;
        setLayer(response);
        setDraft(draftFromPreferences(response.preferences));
        setStatus('ready');
      },
      () => { if (!cancelled) setStatus('error'); },
    );
    return () => { cancelled = true; };
  }, [scopeId, nonce]);

  // What each runner resolves to for the current project (inherited values + provider lock).
  useEffect(() => {
    if (scope !== 'project' || !projectId) { setEffective({}); return undefined; }
    let cancelled = false;
    Promise.all(installed.map((a) => getEffectiveRunPreferences({ projectId, agent: a.id }).then((e) => [a.id, e] as const).catch(() => null)))
      .then((rows) => {
        if (cancelled) return;
        setEffective(Object.fromEntries(rows.filter((r): r is readonly [string, EffectiveRunPreferencesResponse] => r !== null)));
      });
    return () => { cancelled = true; };
  }, [scope, projectId, installed, layer]);

  if (status === 'loading' && !layer) return <p className="hint">{t('common.loading')}</p>;
  if (status === 'error' && !layer) {
    return (
      <div className={styles.panelError} role="alert">
        <span>{t('runPrefs.loadFailed')}</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setNonce((n) => n + 1)}>{t('runPrefs.retry')}</Button>
      </div>
    );
  }
  const canEdit = layer?.canEdit === true;
  const dirty = layer ? !draftsEqual(draft, draftFromPreferences(layer.preferences)) : false;
  const inherited = (source: RunPreferenceSource, value: string | null) =>
    value ? t('runPrefs.inheritFrom', { value, layer: t(SOURCE_KEYS[source]) }) : t('runPrefs.inherit');
  const setAgentField = (agent: string, field: 'model' | 'reasoningEffort', value: string) =>
    setDraft((d) => ({ ...d, agents: { ...d.agents, [agent]: { model: '', reasoningEffort: '', ...d.agents[agent], [field]: value } } }));

  const save = async () => {
    setStatus('saving');
    try {
      const saved = await putRunPreferences(scopeId, preferencesFromDraft(draft));
      setLayer(saved);
      setDraft(draftFromPreferences(saved.preferences));
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  };

  const runnerEffective = Object.values(effective)[0]?.runner;
  return (
    <div className={styles.panel} data-testid={`run-prefs-panel-${scope}`}>
      <p className="hint">{t(`runPrefs.scope.hint.${scope}` as keyof Dict)}</p>
      {!canEdit ? <p className={styles.readOnly} data-testid="run-prefs-read-only">{t('runPrefs.readOnly')}</p> : null}
      <label className={styles.field}>
        <span className={styles.label}>{t('runPrefs.runner')}</span>
        <Select
          value={draft.runner}
          disabled={!canEdit}
          onChange={(e) => setDraft((d) => ({ ...d, runner: e.target.value }))}
          data-testid="run-prefs-runner"
        >
          <option value="">{runnerEffective && runnerEffective.source !== scope ? inherited(runnerEffective.source, runnerEffective.value) : t('runPrefs.inherit')}</option>
          {installed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </Select>
      </label>
      <div className={styles.rows}>
        {installed.map((agent) => (
          <TeamRunnerRow
            key={agent.id}
            agent={agent}
            entry={draft.agents[agent.id] ?? { model: '', reasoningEffort: '' }}
            effective={effective[agent.id] ?? null}
            scope={scope}
            projectId={projectId}
            workspaceId={scope === 'system' ? null : workspaceId}
            canEdit={canEdit}
            credentialRouting={credentialRouting}
            inheritedLabel={inherited}
            onChange={(field, value) => setAgentField(agent.id, field, value)}
            onManageCredentials={onManageCredentials}
          />
        ))}
      </div>
      {canEdit ? (
        <div className={styles.actions}>
          {status === 'saved' && !dirty ? <span className={styles.muted} role="status">{t('runPrefs.saved')}</span> : null}
          {status === 'error' && layer ? <span className={styles.danger} role="alert">{t('runPrefs.saveFailed')}</span> : null}
          <Button type="button" variant="primary" size="sm" disabled={!dirty || status === 'saving'} onClick={() => void save()} data-testid="run-prefs-save">
            {t('common.save')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function TeamRunnerRow({
  agent, entry, effective, scope, projectId, workspaceId, canEdit, credentialRouting, inheritedLabel, onChange, onManageCredentials,
}: {
  agent: AgentInfo;
  entry: { model: string; reasoningEffort: string };
  effective: EffectiveRunPreferencesResponse | null;
  scope: Exclude<RunPreferencesScopeKind, 'personal'>;
  projectId: string | null;
  workspaceId: string | null;
  canEdit: boolean;
  credentialRouting: boolean;
  inheritedLabel: (source: RunPreferenceSource, value: string | null) => string;
  onChange: (field: 'model' | 'reasoningEffort', value: string) => void;
  onManageCredentials: (target: CredentialManageTarget) => void;
}) {
  const { t } = useI18n();
  const routeProjectId = scope === 'project' ? projectId : null;
  const route = useCredentialRoute(credentialRouting && isCredentialRunner(agent.id) ? { agent: agent.id, projectId: routeProjectId, workspaceId: scope === 'workspace' ? workspaceId : null } : null);
  const lock = providerModelLock(route.data);
  const listId = `run-prefs-models-${scope}-${agent.id}`;
  const reasoningOptions = agent.models?.find((m) => m.id === (entry.model || effective?.model.value))?.reasoningOptions ?? agent.reasoningOptions ?? [];
  const placeholder = (field: 'model' | 'reasoningEffort') => {
    const value = effective?.[field];
    return value && value.source !== scope ? inheritedLabel(value.source, value.value) : t('runPrefs.inherit');
  };
  return (
    <div className={styles.row} data-testid={`run-prefs-row-${agent.id}`}>
      <div className={styles.rowHead}>
        <strong>{agent.name}</strong>
        <RunnerCredentialLine
          agent={agent.id}
          projectId={routeProjectId}
          workspaceId={scope === 'workspace' ? workspaceId : null}
          enabled={credentialRouting}
          onManage={onManageCredentials}
          route={route}
        />
      </div>
      <div className={styles.rowFields}>
        <label className={styles.field}>
          <span className={styles.label}>{t('settings.modelPicker')}</span>
          {lock ? (
            <span className={styles.locked} data-testid={`run-prefs-model-locked-${agent.id}`}>{t('runPrefs.modelLocked', { name: lock.credentialName })}</span>
          ) : (
            <>
              <Input
                value={entry.model}
                disabled={!canEdit}
                placeholder={placeholder('model')}
                list={listId}
                onChange={(e) => onChange('model', e.target.value)}
                data-testid={`run-prefs-model-${agent.id}`}
              />
              <datalist id={listId}>
                {(agent.models ?? []).filter((m) => m.id !== 'default').map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
              </datalist>
            </>
          )}
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('settings.reasoningPicker')}</span>
          <Select value={entry.reasoningEffort} disabled={!canEdit} onChange={(e) => onChange('reasoningEffort', e.target.value)} data-testid={`run-prefs-reasoning-${agent.id}`}>
            <option value="">{placeholder('reasoningEffort')}</option>
            {reasoningOptions.filter((r) => r.id !== 'default').map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            {entry.reasoningEffort && !reasoningOptions.some((r) => r.id === entry.reasoningEffort) ? <option value={entry.reasoningEffort}>{entry.reasoningEffort}</option> : null}
          </Select>
        </label>
      </div>
    </div>
  );
}
