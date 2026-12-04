import { useState } from 'react';
import { Button, Select } from '@open-design/components';
import {
  CREDENTIAL_RUNNERS,
  type CredentialBindingView,
  type CredentialOwnerView,
  type CredentialRouteLayer,
  type CredentialScope,
  type CredentialSummary,
  type ProviderAgent,
} from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { Dict } from '../../../i18n/types';
import { deleteCredentialBinding, putCredentialBinding } from '../../../providers/credentials';
import {
  announceCredentialsChanged,
  isProviderKind,
  mappingSummary,
  runnerLabel,
  runnerOptions,
  topBinding,
} from '../../../runtime/credentials/credential-view';
import { describeRoute } from '../../../runtime/credentials/route-view';
import { useCredentialBindings, useCredentialRoute, useMyCredentials } from '../../../runtime/credentials/use-credentials';
import { Icon } from '../../Icon';
import shared from '../account/AccountSection.module.css';
import styles from './Credentials.module.css';
import { ModelMappingDialog } from './ModelMappingDialog';

export const ROUTE_LAYER_KEYS: Record<CredentialRouteLayer, keyof Dict> = {
  explicit: 'credentials.layer.explicit',
  project: 'credentials.layer.project',
  workspace: 'credentials.layer.workspace',
  system: 'credentials.layer.system',
};

export interface RunnerCredentialsPanelProps {
  scope: CredentialScope;
  /** Where the effective route is resolved from (project → its workspace → system). */
  routeContext: { projectId?: string | null; workspaceId?: string | null };
  myHubUserId: string | null;
  title?: string;
  hint?: string;
  /** Opens Account & keys → My credentials (no bindable credential yet). */
  onOpenMyCredentials?: () => void;
  'data-testid'?: string;
}

/**
 * P3 · "Runner credentials" at one scope (project / workspace / system). One
 * row per runner: a dropdown of what is bound here plus the caller's own
 * bindable credentials (choosing one binds it first in line), the route a run
 * would take right now, and — for Copilot / custom providers — the model
 * mapping summary with its editor. Every write goes through
 * `PUT /api/credential-bindings`; the daemon remains the authority.
 */
export function RunnerCredentialsPanel({ scope, routeContext, myHubUserId, title, hint, onOpenMyCredentials, ...rest }: RunnerCredentialsPanelProps) {
  const { t } = useI18n();
  const bindings = useCredentialBindings(scope);
  const mine = useMyCredentials(true);
  const [mapping, setMapping] = useState<{ binding: CredentialBindingView; runner: ProviderAgent } | null>(null);

  const denied = bindings.status === 'error' && (bindings.error.status === 403 || bindings.error.status === 404);
  return (
    <div className={shared.block} data-testid={rest['data-testid'] ?? 'runner-credentials'} data-scope={scope}>
      <div className={shared.blockHead}>
        <div>
          <h3 className={shared.title}>{title ?? t('credentials.runner.title')}</h3>
          <p className={shared.hint}>{hint ?? t('credentials.runner.hint')}</p>
        </div>
      </div>
      {bindings.status === 'error' && !bindings.data ? (
        <p className={shared.note} role="alert" data-testid="runner-credentials-error">
          {denied ? t('credentials.runner.forbidden') : t('credentials.loadFailed')}{' '}
          {!denied ? <Button size="sm" variant="ghost" onClick={bindings.reload}>{t('settings.accountRetry')}</Button> : null}
        </p>
      ) : !bindings.data ? (
        <div className={shared.card} aria-hidden>
          <div className={shared.skeleton}><span className={shared.skeletonRow} /><span className={shared.skeletonRow} /></div>
        </div>
      ) : (
        <>
          {!bindings.data.canBind ? <p className={shared.note} data-testid="runner-credentials-readonly">{t('credentials.runner.readOnly')}</p> : null}
          <div className={shared.card}>
            {CREDENTIAL_RUNNERS.map((runner) => (
              <RunnerRow
                key={runner}
                runner={runner}
                scope={scope}
                bindings={bindings.data!.bindings}
                canBind={bindings.data!.canBind}
                mine={mine.data ?? []}
                myHubUserId={myHubUserId}
                routeContext={routeContext}
                onOpenMapping={(binding) => setMapping({ binding, runner: runner as ProviderAgent })}
                onOpenMyCredentials={onOpenMyCredentials}
              />
            ))}
          </div>
        </>
      )}
      {mapping ? (
        <ModelMappingDialog
          bindingId={mapping.binding.id}
          runner={mapping.runner}
          credentialId={mapping.binding.credentialId}
          credentialName={mapping.binding.credential?.name ?? mapping.binding.credentialId}
          onClose={() => setMapping(null)}
        />
      ) : null}
    </div>
  );
}

interface RunnerRowProps {
  runner: string;
  scope: CredentialScope;
  bindings: CredentialBindingView[];
  canBind: boolean;
  mine: CredentialSummary[];
  myHubUserId: string | null;
  routeContext: { projectId?: string | null; workspaceId?: string | null };
  onOpenMapping: (binding: CredentialBindingView) => void;
  onOpenMyCredentials?: () => void;
}

function RunnerRow({ runner, scope, bindings, canBind, mine, myHubUserId, routeContext, onOpenMapping, onOpenMyCredentials }: RunnerRowProps) {
  const { t } = useI18n();
  const route = useCredentialRoute({ agent: runner, projectId: routeContext.projectId ?? null, workspaceId: routeContext.workspaceId ?? null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const options = runnerOptions(runner, bindings, mine, myHubUserId);
  const top = topBinding(runner, bindings);
  const selected = top ? `binding:${top.id}` : '';

  const choose = async (value: string) => {
    const option = options.find((o) => o.value === value);
    if (!option || value === selected) return;
    setBusy(true);
    setError(null);
    try {
      // Re-selecting an existing binding moves it first; only one's own credential can be (re)bound.
      await putCredentialBinding({ scope, runner, credentialId: option.credentialId });
      announceCredentialsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const unbind = async () => {
    if (!top) return;
    setBusy(true);
    setError(null);
    try {
      await deleteCredentialBinding(top.id);
      announceCredentialsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // The hub names the owner; the bare user id is the last resort for a gone user row.
  const ownerLabel = (ownerHubUserId: string, owner: CredentialOwnerView | null | undefined) =>
    ownerHubUserId === myHubUserId ? t('credentials.owner.you') : owner?.name ?? t('credentials.owner.user', { id: ownerHubUserId });

  let effective: { state: string; text: string } | null = null;
  if (route.data) {
    const view = describeRoute(route.data);
    if (view.state === 'routed') {
      effective = { state: 'routed', text: t('credentials.route.effective', { layer: t(ROUTE_LAYER_KEYS[view.layer]), name: view.credentialName, owner: ownerLabel(view.ownerHubUserId, view.owner) }) };
    } else if (view.state === 'personal') {
      effective = { state: 'personal', text: view.mode === 'off' ? t('credentials.route.off') : t('credentials.route.personal') };
    } else {
      effective = { state: 'blocked', text: `${t('credentials.route.blocked')} ${t(view.hintKey as keyof Dict)}` };
    }
  } else if (route.status === 'error') {
    effective = { state: 'blocked', text: t('credentialRoute.hint.routeUnavailable') };
  }

  const providerTop = top && top.credential && isProviderKind(top.credential.kind) && (runner === 'codex' || runner === 'claude');
  // #89: a bound sign-in login rotates its token on refresh, so the daemon admits one run at a time across members.
  const sharedLoginTop = top?.credential?.kind === 'native-login-json' && (runner === 'codex' || runner === 'claude');
  // The stored slots, else — when this binding is the one routing — the models the run injects (suggestions included).
  const routedHere = route.data?.route.ok === true && route.data.route.bindingId === top?.id;
  const mappingText = top ? mappingSummary(top.modelMapping) ?? (routedHere ? mappingSummary(route.data!.effectiveModelMapping ?? null) : null) : null;
  const noOptions = options.length === 0;
  return (
    <div className={styles.runnerRow} data-testid="runner-credential-row" data-runner={runner}>
      <span className={styles.runnerName}>{runnerLabel(runner)}</span>
      <Select
        className={styles.runnerSelect}
        value={selected}
        disabled={!canBind || busy || noOptions}
        onChange={(e) => void choose(e.target.value)}
        aria-label={t('credentials.runner.selectLabel', { runner: runnerLabel(runner) })}
        data-testid="runner-credential-select"
      >
        {!top ? <option value="">{noOptions ? t('credentials.runner.noneAvailable') : t('credentials.runner.notBound')}</option> : null}
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled || (!o.mine && o.value !== selected)}>
            {o.name}
            {o.binding ? ` · ${ownerLabel(o.binding.credential?.ownerHubUserId ?? o.binding.owner?.hubUserId ?? '?', o.binding.owner)}` : ` · ${t('credentials.runner.bindMine')}`}
            {o.disabled ? ` (${t('credentials.status.disabled')})` : ''}
          </option>
        ))}
      </Select>
      <div className={styles.runnerActions}>
        {busy ? <Icon name="spinner" size={13} /> : null}
        {top && top.canUnbind ? (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void unbind()} data-testid="runner-credential-unbind">{t('credentials.runner.unbind')}</Button>
        ) : null}
        {noOptions && onOpenMyCredentials ? (
          <Button size="sm" variant="secondary" onClick={onOpenMyCredentials} data-testid="runner-credential-open-mine">{t('credentials.runner.openMine')}</Button>
        ) : null}
      </div>
      {effective ? (
        <span className={styles.effective} data-state={effective.state} data-testid="runner-credential-effective">{effective.text}</span>
      ) : (
        <span className={styles.effective}><Icon name="spinner" size={11} /> {t('credentials.loading')}</span>
      )}
      {sharedLoginTop ? (
        <span className={styles.effective} data-testid="runner-credential-shared-login">{t('credentials.runner.sharedLoginWarning')}</span>
      ) : null}
      {providerTop ? (
        <span className={styles.mapping} data-testid="runner-credential-mapping">
          {t('credentials.mapping.summary')}{' '}
          {mappingText ? <code>{mappingText}</code> : <span>{t('credentials.mapping.unset')}</span>}
          <Button size="sm" variant="ghost" onClick={() => onOpenMapping(top!)} data-testid="runner-credential-mapping-open">{t('credentials.mapping.open')}</Button>
        </span>
      ) : null}
      {error ? <span className={styles.effective} data-state="blocked" role="alert">{t('credentials.saveFailed', { message: error })}</span> : null}
    </div>
  );
}
