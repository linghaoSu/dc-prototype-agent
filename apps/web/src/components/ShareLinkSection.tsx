// "分享链接 / Share link" — the first section of the file viewer's Share menu.
// The model (who can open the link, where visibility changes) is computed by
// `runtime/gitlab/share-link.ts`; this component only draws it.

import { useEffect, useRef, useState } from 'react';
import { Button } from '@open-design/components';

import { useI18n } from '../i18n';
import { copyToClipboard } from '../lib/copy-to-clipboard';
import type { ShareLinkModel } from '../runtime/gitlab/share-link';
import { RemixIcon } from './RemixIcon';
import styles from './ShareLinkSection.module.css';

export interface ShareLinkSectionProps {
  model: ShareLinkModel;
  /** Connect-to-GitLab action for a project that is not GitLab-backed yet. */
  onConnect?: () => void;
  connectLabel?: string;
  connectDisabled?: boolean;
}

export function ShareLinkSection({ model, onConnect, connectLabel, connectDisabled }: ShareLinkSectionProps) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  async function copy(url: string) {
    const ok = await copyToClipboard(url);
    const next = ok ? 'copied' : 'failed';
    setFeedback(next);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setFeedback(null), 1800);
  }

  return (
    <div className={styles.section} data-testid="share-link-section" data-share-link-kind={model.kind}>
      <div className="share-menu-section-label" role="presentation">
        {t('fileViewer.shareLinkTitle')}
      </div>
      {model.kind === 'link' ? (
        <div className={styles.body}>
          <button
            type="button"
            className="share-menu-item"
            role="menuitem"
            data-testid="share-link-copy"
            onClick={() => { void copy(model.url); }}
          >
            <span className="share-menu-icon"><RemixIcon name="link" size={15} /></span>
            <span>
              {feedback === 'copied'
                ? t('fileViewer.copied')
                : feedback === 'failed'
                  ? t('useEverywhere.copyFailed')
                  : t('fileViewer.copyShareLink')}
            </span>
          </button>
          <p className={styles.state} data-testid="share-link-audience" data-audience={model.audience}>
            <RemixIcon
              name={model.audience === 'anyone' ? 'global-line' : 'team-line'}
              size={13}
              className={styles.stateIcon}
            />
            <span>
              {model.audience === 'anyone'
                ? t('fileViewer.shareLinkAudienceAnyone')
                : model.audience === 'project-members'
                  ? t('fileViewer.shareLinkAudienceMembers')
                  : t('fileViewer.shareLinkAudienceGroup')}
              {model.internalRepoNote ? ` ${t('fileViewer.shareLinkInternalNote')}` : ''}
              {model.pinnedVersion ? ` ${t('fileViewer.shareLinkPinnedVersion')}` : ''}
            </span>
          </p>
          {model.changeVisibilityUrl ? (
            <p className={styles.state}>
              <span>
                {t('fileViewer.shareLinkWidenHint')}{' '}
                <a
                  className={styles.link}
                  href={model.changeVisibilityUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="share-link-change-visibility"
                >
                  {t('fileViewer.shareLinkChangeVisibility')}
                </a>
              </span>
            </p>
          ) : null}
        </div>
      ) : (
        <div className={styles.body}>
          <p className={styles.state} data-testid="share-link-unavailable">
            <RemixIcon name="information-line" size={13} className={styles.stateIcon} />
            <span>
              {model.kind === 'pending'
                ? t('fileViewer.shareLinkPending')
                : t('fileViewer.shareLinkNeedsGitLab')}
            </span>
          </p>
          {model.kind === 'needs-gitlab' && onConnect ? (
            <div className={styles.action}>
              <Button
                size="sm"
                variant="secondary"
                disabled={connectDisabled}
                onClick={onConnect}
                data-testid="share-link-connect"
              >
                {connectLabel ?? t('teamWork.connectMenu')}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
