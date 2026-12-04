import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { GitLabRepositoryBlocker, GitLabRepositoryCandidate, GitLabRepositoryPreview } from '@open-design/contracts';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '@open-design/components';
import { useI18n } from '../i18n';
import type { Dict } from '../i18n/types';
import { connectProject, fetchProjectGitLabRepositories, previewProjectGitLabRepository, ProjectGitLabRequestError } from '../providers/project-gitlab';
import { authSessionAuthorityGeneration, useAuthSession } from '../runtime/auth/use-auth-session';
import { startGitLabReconsent } from '../runtime/account/use-gitlab-access';
import { GitLabRepositoryNamespacePicker, type GitLabRepositoryNamespace } from './GitLabRepositoryNamespacePicker';
import type { ConnectToTeamSheetProps } from './ConnectToTeamSheet';
import styles from './ExistingGitLabRepositorySheet.module.css';

export interface ExistingGitLabRepositorySheetProps extends Pick<ConnectToTeamSheetProps, 'projectId' | 'projectName' | 'workspaceContext' | 'onClose' | 'onStarted' | 'fetchGroups'> {
  isReinspection?: boolean;
  fetchRepositories?: typeof fetchProjectGitLabRepositories;
  previewRepository?: typeof previewProjectGitLabRepository;
  connect?: typeof connectProject;
}

type CopyKey = keyof Dict;
type RepositoryList = { kind: 'loading' | 'ready' | 'error'; items: GitLabRepositoryCandidate[]; cursor: string | null; error?: CopyKey };
const SHA = /^[0-9a-f]{40}$/u;
const PROTECTED_CONFIG = /(?:^|\/)(?:\.gitignore|\.gitattributes|\.gitlab-ci\.yml)$/u;
const BLOCKER_KEYS: Record<GitLabRepositoryBlocker, CopyKey> = {
  empty_repository: 'gitlabRepository.existing.block.empty_repository',
  archived: 'gitlabRepository.existing.block.archived',
  unsupported_namespace: 'gitlabRepository.existing.block.unsupported_namespace',
  unsupported_default_branch: 'gitlabRepository.existing.block.unsupported_default_branch',
  unsupported_ci: 'gitlabRepository.existing.block.unsupported_ci',
  unsupported_ci_path: 'gitlabRepository.existing.block.unsupported_ci_path',
  unsupported_merge_method: 'gitlabRepository.existing.block.unsupported_merge_method',
  unsupported_squash: 'gitlabRepository.existing.block.unsupported_squash',
  unsupported_files: 'gitlabRepository.existing.block.unsupported_files',
  limit_exceeded: 'gitlabRepository.existing.block.limit_exceeded',
  uncommitted_changes: 'gitlabRepository.existing.block.uncommitted_changes',
  history_unavailable: 'gitlabRepository.existing.block.history_unavailable',
};
function safeWebUrl(value: string): string | undefined {
  try { const url = new URL(value); return /^(?:https?:)$/u.test(url.protocol) && !url.username && !url.password ? url.href : undefined; } catch { return undefined; }
}
function errorKey(error: unknown): CopyKey {
  if (!(error instanceof ProjectGitLabRequestError)) return 'gitlabRepository.existing.failed';
  if (error.code === 'GITLAB_ASSOCIATION_UNSUPPORTED' && Array.isArray(error.details?.blockers)) {
    const blocker = error.details.blockers.find((item) => typeof item === 'string' && Object.hasOwn(BLOCKER_KEYS, item));
    if (blocker) return BLOCKER_KEYS[blocker as GitLabRepositoryBlocker];
  }
  if (error.code === 'GITLAB_ASSOCIATION_CONFLICTS') {
    const protectedConflict = Array.isArray(error.details?.conflicts) && error.details.conflicts.some((item) => item && typeof item === 'object'
      && typeof item.path === 'string' && PROTECTED_CONFIG.test(item.path));
    return protectedConflict ? 'gitlabRepository.existing.protectedConflict' : 'gitlabRepository.existing.conflictHint';
  }
  if (error.code === 'GITLAB_SCOPE_UPGRADE_REQUIRED') return 'gitlabRepository.existing.scope';
  if (error.code === 'GITLAB_ASSOCIATION_REF_MOVED' || error.code === 'GITLAB_CONNECT_REF_MOVED') return 'gitlabRepository.existing.refMoved';
  if (error.code === 'GITLAB_REPOSITORY_ALREADY_LINKED') return 'gitlabRepository.existing.alreadyLinked';
  if (error.code === 'GITLAB_MAINTAINER_REQUIRED' || error.status === 403 || error.status === 404) return 'gitlabRepository.existing.forbidden';
  return 'gitlabRepository.existing.failed';
}
function belongsTo(candidate: GitLabRepositoryCandidate, namespace: GitLabRepositoryNamespace): boolean {
  return namespace.kind === 'personal' ? candidate.namespace.kind === 'personal' && candidate.namespace.fullPath === namespace.fullPath
    : candidate.namespace.kind === 'group' && candidate.namespace.id === namespace.groupId && candidate.namespace.fullPath === namespace.fullPath;
}

/** Each form belongs to exactly one original actor and source workspace. */
export function ExistingGitLabRepositorySheet(props: ExistingGitLabRepositorySheetProps) {
  useAuthSession();
  const epoch = authSessionAuthorityGeneration();
  return <ExistingRepositoryForm key={JSON.stringify([props.projectId, props.workspaceContext ?? null, epoch])} {...props} epoch={epoch} />;
}
function ExistingRepositoryForm({ projectId, projectName, workspaceContext, onClose, onStarted, fetchGroups, epoch, isReinspection = false,
  fetchRepositories = fetchProjectGitLabRepositories, previewRepository = previewProjectGitLabRepository, connect = connectProject }: ExistingGitLabRepositorySheetProps & { epoch: number }) {
  const { t } = useI18n();
  const [namespace, setNamespace] = useState<GitLabRepositoryNamespace | null>(null);
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [list, setList] = useState<RepositoryList>({ kind: 'loading', items: [], cursor: null });
  const [selected, setSelected] = useState<GitLabRepositoryCandidate | null>(null);
  const [preview, setPreview] = useState<GitLabRepositoryPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<CopyKey | null>(null);
  const alive = useRef(true);
  const submitPending = useRef(false);
  const inspection = useRef(0);
  const previewAbort = useRef<AbortController | null>(null);
  const dialogContent = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; previewAbort.current?.abort(); };
  }, []);
  const isCurrent = useCallback(() => alive.current && epoch === authSessionAuthorityGeneration(), [epoch]);
  useEffect(() => {
    const priorFocus = document.activeElement;
    const content = dialogContent.current;
    content?.querySelector<HTMLElement>('[tabindex="-1"]')?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !content) return;
      const root = content.closest('[role="dialog"]');
      const controls = Array.from(root?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]') ?? []);
      const first = controls[0]; const last = controls[controls.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && (!root?.contains(document.activeElement) || document.activeElement === first || document.activeElement === content.querySelector('[tabindex="-1"]'))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !root?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', trap);
    return () => { document.removeEventListener('keydown', trap); if (priorFocus instanceof HTMLElement && priorFocus.isConnected) priorFocus.focus(); };
  }, []);
  const clearInspection = useCallback(() => {
    inspection.current += 1; previewAbort.current?.abort();
    setSelected(null); setPreview(null); setChecking(false); setError(null);
  }, []);
  const changeNamespace = useCallback((value: GitLabRepositoryNamespace | null) => {
    clearInspection(); setNamespace(value); setSearch(''); setCursor(null);
  }, [clearInspection]);
  useEffect(() => {
    if (!namespace) { setList({ kind: 'loading', items: [], cursor: null }); return; }
    const abort = new AbortController();
    let retired = false;
    setList((old) => ({ kind: 'loading', items: cursor ? old.items : [], cursor: null }));
    const timer = setTimeout(() => {
      void fetchRepositories(projectId, { namespace: namespace.kind === 'personal' ? 'personal' : { groupId: namespace.groupId }, search: search.trim(), cursor }, workspaceContext, abort.signal)
        .then((response) => {
          if (retired || !isCurrent()) return;
          const items = response.items.filter((item) => belongsTo(item, namespace));
          setList((old) => ({ kind: 'ready', items: cursor ? [...old.items, ...items.filter((item) => !old.items.some((prior) => prior.repositoryId === item.repositoryId))] : items, cursor: response.nextCursor }));
        }).catch((cause) => {
          if (!retired && isCurrent()) setList((old) => ({ ...old, kind: 'error', cursor: null,
            error: cause instanceof ProjectGitLabRequestError && (cause.status === 403 || cause.status === 404 || cause.code === 'GITLAB_SCOPE_UPGRADE_REQUIRED')
              ? errorKey(cause) : 'gitlabRepository.existing.unavailable' }));
        });
    }, search ? 250 : 0);
    return () => { retired = true; clearTimeout(timer); abort.abort(); };
  }, [cursor, fetchRepositories, isCurrent, namespace, projectId, reload, search, workspaceContext]);

  const inspect = async (repository: GitLabRepositoryCandidate) => {
    if (!namespace || !belongsTo(repository, namespace) || submitPending.current || !isCurrent()) return;
    const generation = ++inspection.current;
    previewAbort.current?.abort();
    const abort = new AbortController(); previewAbort.current = abort;
    setSelected(repository); setPreview(null); setError(null); setChecking(true);
    try {
      const result = await previewRepository(projectId, { repositoryId: repository.repositoryId }, workspaceContext, abort.signal);
      if (!isCurrent() || generation !== inspection.current) return;
      if (result.repository.repositoryId !== repository.repositoryId || !belongsTo(result.repository, namespace)
        || result.source.projectId !== projectId) { setError('gitlabRepository.existing.failed'); return; }
      setPreview(result);
    } catch (cause) { if (isCurrent() && generation === inspection.current) setError(errorKey(cause)); }
    finally { if (isCurrent() && generation === inspection.current) setChecking(false); }
  };
  const canConfirm = Boolean(preview && selected && preview.repository.repositoryId === selected.repositoryId && preview.canAssociate
    && !preview.repository.empty && preview.repository.defaultBranch === 'main' && !preview.blockers.length && !preview.repository.blockers.length
    && !preview.conflicts.length && !preview.conflictsTruncated && preview.counts.conflicts === 0
    && preview.source.priorVersionId && SHA.test(preview.source.priorVersionId)
    && preview.remoteVersionId && SHA.test(preview.remoteVersionId) && preview.ownBranch
    && preview.destination.workspaceId.trim() && preview.destination.workspaceMemberId.trim());
  const confirm = async () => {
    if (!canConfirm || !preview || !selected || submitPending.current || !isCurrent()) return;
    submitPending.current = true; setConfirming(true); setError(null);
    try {
      const result = await connect(projectId, { repositoryId: selected.repositoryId,
        expectedLocalVersionId: preview.source.priorVersionId!, expectedRemoteVersionId: preview.remoteVersionId! }, workspaceContext);
      if (!isCurrent()) return;
      if (result.project.id !== projectId || result.target?.kind !== 'existing' || result.target.repository.repositoryId !== selected.repositoryId) {
        setPreview(null); setError('gitlabRepository.existing.failed'); return;
      }
      onStarted(result, { teamName: namespace?.kind === 'group' ? namespace.fullName : null, pathWithNamespace: result.target.repository.pathWithNamespace });
    } catch (cause) { if (isCurrent()) { setPreview(null); setError(errorKey(cause)); } }
    finally { submitPending.current = false; if (isCurrent()) setConfirming(false); }
  };
  const blockers = [...new Set([...(preview?.repository.blockers ?? selected?.blockers ?? []), ...(preview?.blockers ?? [])])];
  const protectedConflict = preview?.conflicts.some((conflict) => PROTECTED_CONFIG.test(conflict.path));
  const close = () => { if (!submitPending.current && isCurrent()) onClose(); };
  return <Dialog className={styles.dialog} layout="sectioned" onClose={close} closeOnEscape ariaLabelledBy="existing-repository-title">
    <DialogHeader><DialogTitle id="existing-repository-title">{t('gitlabRepository.existing.title')}</DialogTitle></DialogHeader>
    <DialogBody className={styles.body}>
      <div ref={dialogContent}>
        <p className={styles.intro} tabIndex={-1}>{t('gitlabRepository.existing.intro')}</p>
        <p className={styles.project}>{t('gitlabRepository.project')}: <strong>{projectName}</strong></p>
        {isReinspection ? <p className={styles.hint} data-testid="existing-reinspection-hint">{t('gitlabRepository.existing.reinspectHint')}</p> : null}
        <GitLabRepositoryNamespacePicker purpose="existing" value={namespace} onChange={changeNamespace} disabled={confirming} isCurrent={isCurrent} fetchGroups={fetchGroups} />
        {!selected ? <>
          <label className={styles.search} htmlFor="existing-repository-search">{t('gitlabRepository.existing.search')}
            <input id="existing-repository-search" data-testid="existing-repository-search" value={search} placeholder={t('gitlabRepository.existing.searchHint')} disabled={!namespace}
              onChange={(event) => { clearInspection(); setSearch(event.target.value); setCursor(null); }} />
          </label>
          {list.kind === 'loading' && namespace ? <p role="status">{t('gitlabRepository.existing.loading')}</p> : null}
          {list.kind === 'error' ? <div role="alert" className={styles.feedback}>{t(list.error ?? 'gitlabRepository.existing.unavailable')}
            {list.error === 'gitlabRepository.existing.scope'
              ? <Button size="sm" onClick={() => { if (isCurrent()) void startGitLabReconsent(); }}>{t('gitlabRepository.reconnect')}</Button>
              : <Button size="sm" onClick={() => setReload((value) => value + 1)}>{t('gitlabRepository.existing.reload')}</Button>}
          </div> : null}
          {list.kind === 'ready' && !list.items.length ? <p>{t('gitlabRepository.existing.emptyResults')}</p> : null}
          <ul className={styles.repositories} data-testid="existing-repository-list">{list.items.map((repository) => <li key={repository.repositoryId}>
            <button type="button" data-testid={`existing-repository-${repository.repositoryId}`} onClick={() => void inspect(repository)}>
              <strong>{repository.pathWithNamespace}</strong>
              <span>{t(repository.empty ? 'gitlabRepository.existing.empty' : 'gitlabRepository.existing.nonempty')} · {repository.defaultBranch ? t('gitlabRepository.existing.branch', { branch: repository.defaultBranch }) : t('gitlabRepository.existing.noBranch')} · {repository.visibility}</span>
              {repository.blockers.map((reason) => <small key={reason}>{t(`gitlabRepository.existing.block.${reason}`)}</small>)}
            </button>
          </li>)}</ul>
          {list.kind === 'ready' && list.cursor ? <Button size="sm" variant="ghost" onClick={() => setCursor(list.cursor)}>{t('gitlabRepository.existing.more')}</Button> : null}
        </> : <section className={styles.review} data-testid="existing-repository-preview">
          <div className={styles.repositoryHeading}><strong>{selected.pathWithNamespace}</strong><Button size="sm" variant="ghost" disabled={confirming} onClick={clearInspection}>{t('gitlabRepository.existing.back')}</Button></div>
          {safeWebUrl(selected.webUrl) ? <a href={safeWebUrl(selected.webUrl)} target="_blank" rel="noopener noreferrer">{t('teamWork.openInGitLab')}</a> : null}
          {checking ? <p role="status">{t('gitlabRepository.existing.checking')}</p> : null}
          {preview ? <>
            <h3>{t('gitlabRepository.existing.preview')}</h3>
            <div className={styles.versions}>
              <div><span>{t('gitlabRepository.existing.source')}</span><code>{preview.source.priorVersionId?.slice(0, 8) ?? '—'}</code><small>{t('gitlabRepository.existing.sourceSpace', { name: workspaceContext?.workspaceName ?? workspaceContext?.workspaceId ?? '—' })}</small></div>
              <div><span>{t('gitlabRepository.existing.destination')}</span><code>{preview.remoteVersionId?.slice(0, 8) ?? '—'}</code><small>{t('gitlabRepository.existing.destinationSpace', { name: namespace?.fullPath ?? '—' })}</small></div>
            </div>
            <dl className={styles.counts}>{(['localOnly', 'remoteOnly', 'unchanged', 'conflicts'] as const).map((key) => <div key={key}><dt>{t(`gitlabRepository.existing.${key}`)}</dt><dd>{preview.counts[key]}</dd></div>)}</dl>
            {preview.ownBranch ? <p className={styles.workBranch}>{t('gitlabRepository.existing.ownBranch')}: <code>{preview.ownBranch}</code></p> : null}
            {preview.conflicts.length ? <div role="alert" className={styles.feedback}>
              <p>{t(protectedConflict ? 'gitlabRepository.existing.protectedConflict' : 'gitlabRepository.existing.conflictHint')}</p>
              <ul>{preview.conflicts.map((conflict) => <li key={conflict.path}><code>{conflict.path}</code> — {t(conflict.reason === 'content' ? 'gitlabRepository.existing.conflictContent' : conflict.reason === 'mode' ? 'gitlabRepository.existing.conflictMode' : 'gitlabRepository.existing.conflictPrefix')}</li>)}</ul>
            </div> : null}
            {preview.conflictsTruncated ? <p role="alert" className={styles.feedback}>{t('gitlabRepository.existing.truncated')}</p> : null}
          </> : null}
          {blockers.length ? <ul role="alert" className={styles.feedback}>{blockers.map((reason) => <li key={reason}>{t(`gitlabRepository.existing.block.${reason}`)}</li>)}</ul> : null}
          {preview && !preview.canAssociate && !blockers.length && !preview.conflicts.length && !preview.conflictsTruncated
            ? <p role="alert" className={styles.feedback}>{t('gitlabRepository.existing.failed')}</p> : null}
          <p className={styles.hint}>{t('gitlabRepository.existing.mainUnchanged')}</p>
          {!checking ? <Button size="sm" variant="ghost" disabled={confirming} onClick={() => void inspect(selected)}>{t('gitlabRepository.existing.inspect')}</Button> : null}
        </section>}
        {error ? <div role="alert" className={styles.feedback}><p>{t(error)}</p>{error === 'gitlabRepository.existing.scope' ? <Button size="sm" onClick={() => { if (isCurrent()) void startGitLabReconsent(); }}>{t('gitlabRepository.reconnect')}</Button> : null}</div> : null}
      </div>
    </DialogBody>
    <DialogFooter><Button variant="ghost" disabled={confirming} onClick={close}>{t('common.cancel')}</Button>
      <Button data-testid="existing-repository-confirm" disabled={!canConfirm || confirming || checking} onClick={() => void confirm()}>{t(confirming ? 'gitlabRepository.existing.confirming' : 'gitlabRepository.existing.confirm')}</Button>
    </DialogFooter>
  </Dialog>;
}
