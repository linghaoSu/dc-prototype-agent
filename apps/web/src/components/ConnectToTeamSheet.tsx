import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectProjectResponse, WorkspaceCollabContext } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';
import { useI18n } from '../i18n';
import { GitLabRepositoryNamespacePicker, type GitLabRepositoryNamespace } from './GitLabRepositoryNamespacePicker';
import { connectProject, ProjectGitLabRequestError } from '../providers/project-gitlab';
import { fetchProjectHistory } from '../providers/project-history';
import { fetchGitLabGroups } from '../providers/user-account';
import { startGitLabReconsent } from '../runtime/account/use-gitlab-access';
import { authSessionAuthorityGeneration, useAuthSession } from '../runtime/auth/use-auth-session';
import { connectSheetView, type ConnectSheetPhase } from '../runtime/team-work/connect-sheet-state';
import styles from './ConnectToTeamSheet.module.css';

export interface ConnectRepositoryDestination {
  teamName: string | null;
  pathWithNamespace: string;
}

export interface ConnectToTeamSheetProps {
  projectId: string;
  projectName: string;
  workspaceContext?: WorkspaceCollabContext | null;
  onClose: () => void;
  onStarted: (result: ConnectProjectResponse, destination: ConnectRepositoryDestination) => void;
  connect?: typeof connectProject;
  fetchHistory?: typeof fetchProjectHistory;
  fetchGroups?: typeof fetchGitLabGroups;
}

const VALID_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
function initialRepositoryName(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[-._]+|[-._]+$/gu, '').slice(0, 63).replace(/[-._]+$/gu, '');
}

/** A fresh form owns exactly one project, original workspace and account. */
export function ConnectToTeamSheet(props: ConnectToTeamSheetProps) {
  useAuthSession();
  const authorityEpoch = authSessionAuthorityGeneration();
  return <RepositoryForm key={JSON.stringify([props.projectId, props.workspaceContext ?? null, authorityEpoch])} {...props} authorityEpoch={authorityEpoch} />;
}

function RepositoryForm({ projectId, projectName, workspaceContext, onClose, onStarted, authorityEpoch,
  connect = connectProject, fetchHistory = fetchProjectHistory, fetchGroups }: ConnectToTeamSheetProps & { authorityEpoch: number }) {
  const { t } = useI18n();
  const [namespace, setNamespace] = useState<GitLabRepositoryNamespace | null>(null);
  const [name, setName] = useState(() => initialRepositoryName(projectName));
  const [phase, setPhase] = useState<ConnectSheetPhase>({ kind: 'picking' });
  const [history, setHistory] = useState<'checking' | 'ready' | 'unavailable'>('checking');
  const alive = useRef(true);
  const submitting = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const isCurrent = useCallback(() => alive.current && authorityEpoch === authSessionAuthorityGeneration(), [authorityEpoch]);
  useEffect(() => {
    let cancelled = false;
    void fetchHistory(projectId, { limit: 1 }, workspaceContext).then((response) => {
      if (!cancelled && isCurrent()) setHistory(response.available ? 'ready' : 'unavailable');
    }).catch(() => { if (!cancelled && isCurrent()) setHistory('unavailable'); });
    return () => { cancelled = true; };
  }, [fetchHistory, isCurrent, projectId, workspaceContext]);

  const view = connectSheetView(phase, namespace);
  const validName = VALID_NAME.test(name);
  const path = namespace ? `${namespace.fullPath}/${name}` : null;
  const onConfirm = async () => {
    if (!namespace || !validName || submitting.current || !isCurrent()) return;
    submitting.current = true;
    setPhase({ kind: 'connecting' });
    try {
      const result = await connect(projectId, { namespace: namespace.kind === 'personal' ? 'personal' : { groupId: namespace.groupId }, slug: name }, workspaceContext);
      if (isCurrent()) onStarted(result, { teamName: namespace.kind === 'group' ? namespace.fullName : null, pathWithNamespace: `${namespace.fullPath}/${name}` });
    } catch (error) {
      if (isCurrent()) setPhase({ kind: 'error', code: error instanceof ProjectGitLabRequestError ? error.code ?? 'GITLAB_UNAVAILABLE' : 'GITLAB_UNAVAILABLE', message: '' });
    } finally { submitting.current = false; }
  };

  return (
    <Dialog onClose={() => { if (!submitting.current) onClose(); }} ariaLabelledBy="connect-team-sheet-title">
      <DialogHeader><DialogTitle id="connect-team-sheet-title">{t('gitlabRepository.title')}</DialogTitle></DialogHeader>
      <DialogBody>
        <div className={styles.body} data-testid="connect-team-sheet" data-mode={view.mode}>
          <p className={styles.sentence}>{t('gitlabRepository.intro')}</p>
          <div className={styles.project}><span>{t('gitlabRepository.project')}</span><strong>{projectName}</strong></div>
          <GitLabRepositoryNamespacePicker value={namespace} onChange={setNamespace} disabled={view.ctaBusy} isCurrent={isCurrent} fetchGroups={fetchGroups} />
          <div className={styles.field}>
            <label htmlFor="repository-name">{t('gitlabRepository.name')}</label>
            <input id="repository-name" data-testid="repository-name" className={styles.input} value={name} maxLength={63} disabled={view.ctaBusy}
              aria-invalid={!validName} aria-describedby="repository-name-hint" autoComplete="off" spellCheck={false}
              onChange={(event) => { setName(event.target.value); if (phase.kind === 'error') setPhase({ kind: 'picking' }); }} />
            <p id="repository-name-hint" className={styles.hint}>{t('gitlabRepository.nameHint')}</p>
          </div>
          {path ? <div className={styles.path}><span>{t('gitlabRepository.path')}</span><code data-testid="repository-path">{path}</code></div> : null}
          <div className={styles.notes}>
            <p className={styles.sentence} data-testid="connect-versions-sentence">{t(history === 'ready' ? 'gitlabRepository.historyReady' : history === 'checking' ? 'gitlabRepository.historyChecking' : 'gitlabRepository.historyUnavailable')}</p>
            {namespace ? <p className={styles.sentence}>{t(namespace.kind === 'personal' ? 'gitlabRepository.personalAccess' : 'gitlabRepository.groupAccess')}</p> : null}
          </div>
          <p className={styles.hint}>{t('gitlabRepository.existingUnsupported')}</p>
          {view.mode === 'need-scope' ? <div className={styles.feedback} role="alert" data-testid="connect-need-scope"><p>{t('gitlabRepository.scope')}</p><Button size="sm" onClick={() => { if (isCurrent()) void startGitLabReconsent(); }}>{t('gitlabRepository.reconnect')}</Button></div> : null}
          {(view.mode === 'failed' || view.mode === 'error') && view.reasonKey ? <p className={styles.error} role="alert" data-testid="connect-error">{t(view.reasonKey)}</p> : null}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={view.ctaBusy} onClick={onClose}>{t('publish.cancel')}</Button>
        <Button variant="primary" disabled={view.ctaDisabled || !validName} onClick={() => { void onConfirm(); }} data-testid="connect-cta">
          {t(view.ctaBusy ? 'gitlabRepository.creating' : 'gitlabRepository.create')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
