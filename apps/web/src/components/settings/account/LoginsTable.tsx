import { Button } from '@open-design/components';
import type { HubCredentialFileMeta } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import type { LoginHealth } from '../../../runtime/account/use-user-account';
import { relativeTimeLong } from '../../../utils/chatTime';
import { Icon } from '../../Icon';
import shared from './AccountSection.module.css';
import styles from './LoginsTable.module.css';

export interface LoginsTableProps {
  files: HubCredentialFileMeta[];
  loginHealth: LoginHealth;
  pending: ReadonlySet<string>;
  disabled?: boolean;
  onAdd?: () => void;
  onRecheck: () => void;
  onRemove: (file: HubCredentialFileMeta) => void;
}

/** Display names for the three phase-1 agents; unknown ids fall back to the id. */
export const LOGIN_AGENT_LABELS: Record<string, string> = {
  codex: 'Codex — ChatGPT login',
  claude: 'Claude Code',
  'cursor-agent': 'Cursor',
  antigravity: 'Antigravity (agy)',
  opencode: 'OpenCode',
};

export function loginAgentLabel(agent: string): string {
  return LOGIN_AGENT_LABELS[agent] ?? agent;
}

export function formatLoginBytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/**
 * F15 / F15b · Account & keys → Logins. Rows grouped by agent, metadata only
 * (the DOM never holds a login value). Add opens LoginFileSheet — the only
 * way in from the browser; no local binary is assumed. Re-check is an honest client-side refetch (D8).
 */
export function LoginsTable({ files, loginHealth, pending, disabled, onAdd, onRecheck, onRemove }: LoginsTableProps) {
  const { t } = useI18n();

  if (files.length === 0) {
    return (
      <div className={shared.card} data-testid="account-logins-empty">
        <div className={shared.empty}>
          <Icon name="key" size={24} />
          <span className={shared.emptyTitle}>{t('settings.loginsEmptyTitle')}</span>
          {onAdd ? (
            <Button size="sm" variant="primary" disabled={disabled} onClick={onAdd} data-testid="account-logins-empty-add">
              <Icon name="plus" size={13} /> {t('settings.loginAdd')}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const agents = [...new Set(files.map((f) => f.agent))].sort();
  return (
    <div className={`${shared.card}${disabled ? ` ${shared.degraded}` : ''}`} data-testid="account-logins-table">
      {agents.map((agent) => {
        const rows = files.filter((f) => f.agent === agent).sort((a, b) => a.fileKey.localeCompare(b.fileKey));
        const health = loginHealth[agent];
        return (
          <div key={agent} className={styles.group} data-testid="account-login-group" data-agent={agent}>
            <div className={styles.groupHead}>
              {health ? <span className={shared.healthDot} data-health={health === 'missing' ? 'missing' : 'invalid'} aria-hidden /> : null}
              {loginAgentLabel(agent)}
            </div>
            {rows.map((file) => {
              const key = `${file.agent}/${file.fileKey}`;
              const busy = pending.has(key);
              const when = Date.parse(file.updatedAt);
              const invalid = health === 'invalid' || health === 'disabled' || health === 'conflict' || file.disabledReason !== null;
              return (
                <div
                  key={key}
                  className={`${shared.row}${invalid ? ` ${shared.rowInvalid}` : ''}`}
                  data-testid="account-login-row"
                  data-agent={file.agent}
                  data-file-key={file.fileKey}
                  data-updated-by={file.updatedBy}
                >
                  <div className={shared.rowMain}>
                    <span className={shared.rowLabel}>{file.fileKey}</span>
                    <span className={styles.method}>{t(file.method === 'config' ? 'settings.loginMethod.config' : 'settings.loginMethod.oauth_file')}</span>
                    <span className={shared.rowTail} data-testid="account-login-tail">••••{file.fingerprintTail}</span>
                    <span className={shared.rowEnv}>{formatLoginBytes(file.bytes)}</span>
                    {Number.isFinite(when) ? <span className={shared.rowWhen}>{relativeTimeLong(when, t)}</span> : null}
                    <span className={styles.by} data-testid="account-login-by">
                      {file.updatedBy === 'run' ? t('settings.loginRefreshedByRun') : t('settings.loginPushedByYou')}
                    </span>
                  </div>
                  {file.disabledReason ? (
                    <span className={styles.disabledBadge} data-testid="account-login-disabled">{t('settings.loginDisabled')}</span>
                  ) : health === 'invalid' || health === 'conflict' ? (
                    <span className={shared.rowSub}>{t('settings.loginUpdatedElsewhere')}</span>
                  ) : null}
                  <div className={shared.rowActions}>
                    <Button size="sm" variant="secondary" disabled={busy || disabled} onClick={onRecheck} data-testid="account-login-recheck">
                      {t('settings.loginRecheck')}
                    </Button>
                    <Button size="sm" variant="secondary" disabled={busy || disabled} onClick={() => onRemove(file)} data-testid="account-login-remove">
                      {t('settings.loginRemove')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
