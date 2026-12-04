/**
 * #27 G3 — "引用 GitLab 仓库…" (spec §2.7 item 2): search the repositories the
 * signed-in user can read on the configured GitLab (`GET /api/gitlab/repos`,
 * read as the user, nothing written) and hand the pick back to the composer,
 * which inserts a link chip. Results page with the daemon's cursor.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input } from '@open-design/components';
import type { GitLabRepoRef } from '@open-design/contracts';

import { useT } from '../i18n';
import { GitLabReadRequestError, searchGitLabRepos } from '../providers/gitlab-read';
import styles from './GitLabRepoPicker.module.css';

const SEARCH_DEBOUNCE_MS = 250;

type LoadState = 'loading' | 'ready' | 'failed' | 'unavailable';

export interface GitLabRepoPickerProps {
  onPick: (repo: GitLabRepoRef) => void;
  onClose: () => void;
}

export function GitLabRepoPicker({ onPick, onClose }: GitLabRepoPickerProps) {
  const t = useT();
  const titleId = useId();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<GitLabRepoRef[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const mine = ++seq.current;
    setState('loading');
    const timer = setTimeout(() => {
      searchGitLabRepos(query, null).then(
        (page) => {
          if (seq.current !== mine) return;
          setItems(page.items);
          setNextCursor(page.nextCursor);
          setState('ready');
        },
        (error: unknown) => {
          if (seq.current !== mine) return;
          setItems([]);
          setNextCursor(null);
          setState(error instanceof GitLabReadRequestError && (error.status === 409 || error.status === 403) ? 'unavailable' : 'failed');
        },
      );
    }, query ? SEARCH_DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [query, attempt]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const page = await searchGitLabRepos(query, nextCursor);
      if (seq.current !== mine) return;
      setItems((current) => [...current, ...page.items.filter((item) => !current.some((c) => c.repositoryId === item.repositoryId))]);
      setNextCursor(page.nextCursor);
    } catch {
      if (seq.current === mine) setState('failed');
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <Dialog onClose={onClose} closeOnEscape ariaLabelledBy={titleId} className={styles.dialog} data-testid="gitlab-repo-picker">
      <DialogHeader>
        <DialogTitle id={titleId}>{t('gitlabRead.picker.title')}</DialogTitle>
        <DialogDescription>{t('gitlabRead.picker.hint')}</DialogDescription>
      </DialogHeader>
      <DialogBody className={styles.body}>
        <Input
          autoFocus
          type="search"
          value={query}
          placeholder={t('gitlabRead.picker.search')}
          aria-label={t('gitlabRead.picker.search')}
          onChange={(event) => setQuery(event.target.value)}
          data-testid="gitlab-repo-picker-search"
        />
        {state === 'loading' ? <p className={styles.note} role="status">{t('gitlabRead.picker.loading')}</p> : null}
        {state === 'unavailable' ? <p className={styles.note} data-testid="gitlab-repo-picker-unavailable">{t('gitlabRead.picker.unavailable')}</p> : null}
        {state === 'failed' ? (
          <p className={styles.note} role="alert">
            {t('gitlabRead.picker.failed')}{' '}
            <Button size="sm" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>{t('gitlabRead.picker.retry')}</Button>
          </p>
        ) : null}
        {state === 'ready' && items.length === 0 ? <p className={styles.note} data-testid="gitlab-repo-picker-empty">{t('gitlabRead.picker.empty')}</p> : null}
        {state === 'ready' && items.length > 0 ? (
          <ul className={styles.list} role="listbox" aria-label={t('gitlabRead.picker.title')}>
            {items.map((repo) => (
              <li key={repo.repositoryId} role="option" aria-selected={false}>
                <button type="button" className={styles.option} data-testid="gitlab-repo-option" data-repo={repo.pathWithNamespace} onClick={() => onPick(repo)}>
                  <span className={styles.path}>{repo.pathWithNamespace}</span>
                  {repo.archived ? <span className={styles.badge}>{t('gitlabRead.picker.archived')}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {state === 'ready' && nextCursor ? (
          <Button size="sm" variant="ghost" disabled={loadingMore} onClick={() => void loadMore()} data-testid="gitlab-repo-picker-more">
            {t('gitlabRead.picker.more')}
          </Button>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button size="sm" variant="secondary" onClick={onClose}>{t('gitlabRead.picker.close')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
