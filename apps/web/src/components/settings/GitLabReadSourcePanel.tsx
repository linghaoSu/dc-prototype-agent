import { useEffect, useState } from 'react';
import { Button, Input, Select } from '@open-design/components';
import type { GitLabReadSource } from '@open-design/contracts';

import { useI18n } from '../../i18n';
import { checkGitLabReadSource, getGitLabReadConfig, GitLabReadRequestError, putGitLabReadConfig } from '../../providers/gitlab-read';
import { refreshGitLabReadStatus, useGitLabReadStatus } from '../../runtime/gitlab-read/use-gitlab-read-status';
import { StatusPill } from './StatusPill';
import styles from './GitLabReadSourcePanel.module.css';

/**
 * #27 G3 · Settings → Integrations → GitLab (single-user Design Loom, spec §4).
 * Chooses where agent GitLab reads get the user's token: their `glab` login or
 * their git credential helper, for one GitLab instance. Design Loom asks that
 * tool on every read and never stores the token — so there is no token field.
 * Agents run as the same OS user, so this is a convenience, not a permission
 * boundary (spec §4); the hint says so.
 * Same `/api/gitlab/read-config` route as `od gitlab config set|show|clear`.
 */
export function GitLabReadSourcePanel() {
  const { t } = useI18n();
  const status = useGitLabReadStatus(true);
  const [url, setUrl] = useState('');
  const [source, setSource] = useState<GitLabReadSource>('glab');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getGitLabReadConfig().then(
      (body) => {
        if (!alive || !body.config) return;
        setUrl(body.config.url);
        setSource(body.config.source);
      },
      () => {},
    );
    return () => { alive = false; };
  }, []);

  async function check() {
    setChecking(true);
    try {
      const result = await checkGitLabReadSource();
      setCheckResult(result.ok
        ? t('gitlabRead.local.checkOk', { host: result.host ?? '' })
        : t('gitlabRead.local.checkFailed', { reason: result.message ?? result.code ?? '' }));
    } catch {
      setCheckResult(t('gitlabRead.local.checkFailed', { reason: t('gitlabRead.local.failed') }));
    } finally {
      setChecking(false);
    }
  }

  async function apply(body: Parameters<typeof putGitLabReadConfig>[0]) {
    setSaving(true);
    setError(null);
    setCheckResult(null);
    try {
      const next = await putGitLabReadConfig(body);
      if (next.config) {
        setUrl(next.config.url);
        setSource(next.config.source);
      }
      await refreshGitLabReadStatus(true);
    } catch (err) {
      setError(err instanceof GitLabReadRequestError && err.status === 400 ? t('gitlabRead.local.invalid') : t('gitlabRead.local.failed'));
    } finally {
      setSaving(false);
    }
  }

  // A team daemon reads with each user's own sign-in; there is nothing to choose here.
  if (status?.multiUser) return null;

  const pill = status === null
    ? null
    : status.available
      ? <StatusPill variant="success">{t('gitlabRead.local.statusOn', { host: status.host ?? '' })}</StatusPill>
      : <StatusPill>{status.code === 'GITLAB_READ_DISABLED' ? t('gitlabRead.local.statusDisabled') : t('gitlabRead.local.statusOff')}</StatusPill>;

  return (
    <section className={styles.panel} data-testid="gitlab-read-source">
      <div className={styles.head}>
        <div>
          <h3 className={styles.title}>{t('gitlabRead.local.title')}</h3>
          <p className={styles.hint}>{t('gitlabRead.local.hint')}</p>
        </div>
        <span data-testid="gitlab-read-source-status">{pill}</span>
      </div>
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          void apply({ url: url.trim(), source });
        }}
      >
        <label className={styles.field}>
          <span>{t('gitlabRead.local.url')}</span>
          <Input type="url" value={url} placeholder="https://gitlab.example.com" onChange={(event) => setUrl(event.target.value)} data-testid="gitlab-read-source-url" />
        </label>
        <label className={styles.field}>
          <span>{t('gitlabRead.local.source')}</span>
          <Select value={source} onChange={(event) => setSource(event.target.value as GitLabReadSource)} data-testid="gitlab-read-source-kind">
            <option value="glab">{t('gitlabRead.local.sourceGlab')}</option>
            <option value="git-credential">{t('gitlabRead.local.sourceGitCredential')}</option>
          </Select>
        </label>
        {error ? <p className={styles.error} role="alert" data-testid="gitlab-read-source-error">{error}</p> : null}
        {checkResult ? <p className={styles.note} role="status" data-testid="gitlab-read-source-check-result">{checkResult}</p> : null}
        <div className={styles.actions}>
          <Button type="submit" size="sm" variant="primary" disabled={saving || !url.trim()} data-testid="gitlab-read-source-save">
            {t('gitlabRead.local.save')}
          </Button>
          {status?.available ? (
            <Button type="button" size="sm" variant="secondary" disabled={saving || checking} onClick={() => void check()} data-testid="gitlab-read-source-check">
              {t('gitlabRead.local.check')}
            </Button>
          ) : null}
          {status?.available ? (
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void apply({ clear: true })} data-testid="gitlab-read-source-clear">
              {t('gitlabRead.local.clear')}
            </Button>
          ) : null}
        </div>
      </form>
    </section>
  );
}
