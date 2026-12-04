import { useEffect, useState } from 'react';
import { Button } from '@open-design/components';
import type { GitLabAgentReadRow, GitLabReadVerb } from '@open-design/contracts';

import { useI18n } from '../../../i18n';
import { listGitLabAgentReads } from '../../../providers/gitlab-read';
import { buildPath } from '../../../router';
import { useAuthSession } from '../../../runtime/auth/use-auth-session';
import styles from './AccountSection.module.css';
import gl from './GitLabReadsBlock.module.css';

const PAGE = 20;

type Load = 'loading' | 'ready' | 'failed';

/**
 * #27 G3 · Settings → Account & keys → "Agents' GitLab reads" (spec §2.7 item 3,
 * §6): each read an agent made with this user's GitLab account — when, which
 * repository and version, what kind of read, from which project. The hub
 * records the claim before the read, so a search has no repository and a read
 * by path may have no id. Multi-user only. Same route as `od gitlab reads`.
 */
export function GitLabReadsBlock() {
  const { t, locale } = useI18n();
  const session = useAuthSession();
  const multiUser = session.me?.mode === 'multi-user';
  const [rows, setRows] = useState<GitLabAgentReadRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>('loading');
  const [more, setMore] = useState(false);

  useEffect(() => {
    if (!multiUser) return;
    let alive = true;
    setLoad('loading');
    listGitLabAgentReads(null, PAGE).then(
      (page) => {
        if (!alive) return;
        setRows(page.items);
        setCursor(page.nextCursor);
        setLoad('ready');
      },
      () => { if (alive) setLoad('failed'); },
    );
    return () => { alive = false; };
  }, [multiUser]);

  if (!multiUser) return null;

  async function loadMore() {
    if (!cursor || more) return;
    setMore(true);
    try {
      const page = await listGitLabAgentReads(cursor, PAGE);
      setRows((current) => [...current, ...page.items]);
      setCursor(page.nextCursor);
    } catch {
      setLoad('failed');
    } finally {
      setMore(false);
    }
  }

  const verbLabel = (verb: GitLabReadVerb) => t(`gitlabRead.history.verb.${verb}` as const);
  const repoLabel = (row: GitLabAgentReadRow) => row.repository.pathWithNamespace ?? (row.repository.id !== null ? `#${row.repository.id}` : t('gitlabRead.history.search'));
  const when = (at: string) => {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? at : date.toLocaleString(locale);
  };

  return (
    <>
      <div className={styles.rule} />
      <div className={styles.block} data-testid="gitlab-reads-block">
        <div className={styles.blockHead}>
          <div>
            <h3 className={styles.title}>{t('gitlabRead.history.title')}</h3>
            <p className={styles.hint}>{t('gitlabRead.history.hint')}</p>
          </div>
        </div>
        {load === 'loading' ? <p className={styles.note} role="status">{t('gitlabRead.history.loading')}</p> : null}
        {load === 'failed' ? <p className={styles.note} role="alert" data-testid="gitlab-reads-error">{t('gitlabRead.history.failed')}</p> : null}
        {load === 'ready' && rows.length === 0 ? <p className={styles.note} data-testid="gitlab-reads-empty">{t('gitlabRead.history.empty')}</p> : null}
        {load === 'ready' && rows.length > 0 ? (
          <table className={gl.table}>
            <thead>
              <tr>
                <th scope="col">{t('gitlabRead.history.time')}</th>
                <th scope="col">{t('gitlabRead.history.repo')}</th>
                <th scope="col">{t('gitlabRead.history.ref')}</th>
                <th scope="col">{t('gitlabRead.history.action')}</th>
                <th scope="col">{t('gitlabRead.history.project')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${row.at}:${index}`} data-testid="gitlab-reads-row">
                  <td className={gl.time}>{when(row.at)}</td>
                  <td className={gl.repo} title={repoLabel(row)}>{repoLabel(row)}</td>
                  <td>{row.ref ? <code>{row.ref}</code> : null}</td>
                  <td>{verbLabel(row.verb)}</td>
                  <td>
                    {row.odProjectId ? (
                      <a href={buildPath({ kind: 'project', projectId: row.odProjectId, conversationId: null, fileName: null })} title={row.runId ?? undefined}>
                        {row.odProjectId}
                      </a>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {load === 'ready' && cursor ? (
          <Button size="sm" variant="ghost" disabled={more} onClick={() => void loadMore()} data-testid="gitlab-reads-more">
            {t('gitlabRead.history.more')}
          </Button>
        ) : null}
      </div>
    </>
  );
}
