import { useEffect, useRef, useState } from 'react';
import type { ShareLinkAccess, ShareLinkDto } from '@open-design/contracts';
import { copyToClipboard } from '../../lib/copy-to-clipboard';
import { createWorkbenchShareLink, listWorkbenchShareLinks, revokeWorkbenchShareLink } from '../../providers/workbench-share';
import type { PrototypeScreen, WorkbenchLocale } from '../types';
import { WorkbenchDropdown } from './WorkbenchDropdown';

interface LiveShareLinkModalProps {
  projectId: string;
  reqId: string;
  screenId: string | undefined;
  screens: readonly Pick<PrototypeScreen, 'id' | 'name'>[];
  title: string;
  locale: WorkbenchLocale;
  refreshKey: number;
  onClose: () => void;
}

export function LiveShareLinkModal({ projectId, reqId, screenId, screens, title, locale, refreshKey, onClose }: LiveShareLinkModalProps) {
  const isZh = locale === 'zh';
  const [links, setLinks] = useState<ShareLinkDto[] | null>(null);
  const [access, setAccess] = useState<ShareLinkAccess>('team');
  const [publishPreview, setPublishPreview] = useState(false);
  const [selectedScreen, setSelectedScreen] = useState(screenId ?? '');
  const [days, setDays] = useState(7);
  const [activeId, setActiveId] = useState('');
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const mutation = useRef(false);
  const activeLink = links?.find((link) => link.id === activeId) ?? links?.[0];
  const shareUrl = activeLink ? `${window.location.origin}/share/${encodeURIComponent(activeLink.token)}` : '';
  const screenLabel = isZh ? '分享的原型页面' : 'Prototype page to share';
  const accessLabel = isZh ? '访问权限' : 'Access';
  const expiryLabel = isZh ? '链接有效期' : 'Link expiry';
  const linksLabel = isZh ? '已创建的链接' : 'Existing links';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void listWorkbenchShareLinks(projectId, signal).then(({ shareLinks }) => {
      if (!signal.aborted) setLinks(shareLinks.filter((link) => link.reqId === reqId && Date.parse(link.expiresAt) > Date.now()));
    }, (failure: Error) => {
      if (!signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [projectId, refreshKey, reqId]);

  async function mutate(action: () => Promise<void>) {
    if (mutation.current) return;
    mutation.current = true;
    setPending(true);
    setCopied(false);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      mutation.current = false;
      setPending(false);
    }
  }

  function createLink() {
    void mutate(async () => {
      const { shareLink } = await createWorkbenchShareLink(projectId, {
        reqId, ...(selectedScreen ? { screenId: selectedScreen } : {}), access, ttlHours: days * 24,
        ...(access === 'public' && publishPreview ? { publishPreview: true } : {}),
      });
      setLinks((existing) => [shareLink, ...(existing ?? []).filter((item) => item.id !== shareLink.id)]);
      setActiveId(shareLink.id);
    });
  }

  function revokeLink(link: ShareLinkDto) {
    void mutate(async () => {
      await revokeWorkbenchShareLink(projectId, link.id);
      setLinks((existing) => existing?.filter((item) => item.id !== link.id) ?? []);
      setActiveId('');
    });
  }

  return (
    <div className="wb-modal-backdrop" role="presentation" onClick={onClose}>
      <div className="wb-modal wb-modal--share" role="dialog" aria-modal="true" aria-labelledby="wb-live-share-title"
        onClick={(event) => event.stopPropagation()}>
        <header className="wb-modal-header">
          <div>
            <h3 id="wb-live-share-title" className="wb-modal-title">{isZh ? '分享工作台链接' : 'Share Workbench link'}</h3>
            <p className="wb-modal-subtitle">{title}</p>
          </div>
          <button type="button" className="wb-btn wb-btn--ghost" onClick={onClose}>{isZh ? '关闭' : 'Close'}</button>
        </header>
        {screens.length > 0 && (
          <div className="wb-modal-field">
            <span>{screenLabel}</span>
            <WorkbenchDropdown ariaLabel={screenLabel} value={selectedScreen} onChange={setSelectedScreen} disabled={pending}
              options={[
                { value: '', label: isZh ? '全部页面' : 'All pages' },
                ...screens.map((screen) => ({ value: screen.id, label: screen.name[locale] })),
              ]} />
          </div>
        )}
        <div className="wb-modal-field">
          <span>{accessLabel}</span>
          <WorkbenchDropdown ariaLabel={accessLabel} value={access} onChange={(value) => setAccess(value === 'public' ? 'public' : 'team')}
            options={[
              { value: 'team', label: isZh ? '已获项目访问权限的成员' : 'Members with project access' },
              { value: 'public', label: isZh ? '公开链接' : 'Public link' },
            ]} />
        </div>
        {access === 'public' && (
          <div className="wb-modal-field">
            <label>
              <input type="checkbox" checked={publishPreview} disabled={pending}
                onChange={(event) => setPublishPreview(event.target.checked)} />{' '}
              {isZh ? '附上公开预览快照' : 'Include a public preview snapshot'}
            </label>
            <p className="wb-modal-hint">{isZh
              ? '快照包含已确认的需求、所选的已发布页面及其原型资源。持有链接的人都能查看。'
              : 'Anyone with the link can view the confirmed requirement, selected published pages, and their prototype assets.'}</p>
          </div>
        )}
        <div className="wb-modal-field">
          <span>{expiryLabel}</span>
          <WorkbenchDropdown ariaLabel={expiryLabel} value={String(days)} onChange={(value) => setDays(Number(value))}
            options={[7, 30, 90].map((day) => ({ value: String(day), label: isZh ? `${day} 天` : `${day} days` }))} />
        </div>
        {error && <p role="alert" className="wb-modal-hint">{error}</p>}
        {activeLink && (
          <>
            <div className="wb-modal-field">
              <span>{linksLabel}</span>
              <WorkbenchDropdown ariaLabel={linksLabel} value={activeLink.id}
                onChange={(id) => { setActiveId(id); setCopied(false); }}
                options={(links ?? []).map((link) => ({
                  value: link.id,
                  label: [link.access === 'team' ? (isZh ? '团队' : 'Team') : (isZh ? '公开' : 'Public'),
                    link.screenId, new Date(link.expiresAt).toLocaleString(locale)].filter(Boolean).join(' · '),
                }))} />
            </div>
            <div className="wb-share-url-row">
              <input className="wb-input" aria-label={isZh ? '分享链接地址' : 'Share URL'} readOnly value={shareUrl}
                onFocus={(event) => event.target.select()} />
              <button type="button" className="wb-btn" onClick={() => void copyToClipboard(shareUrl).then(setCopied)}>
                {copied ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制链接' : 'Copy link')}
              </button>
            </div>
          </>
        )}
        <footer className="wb-modal-footer">
          {activeLink ? <button type="button" className="wb-btn" disabled={pending} onClick={() => revokeLink(activeLink)}>
            {isZh ? '撤销链接' : 'Revoke link'}
          </button> : <span />}
          <button type="button" className="wb-btn wb-btn--primary" onClick={createLink} disabled={pending || links === null}>
            {isZh ? '创建链接' : 'Create link'}
          </button>
        </footer>
      </div>
    </div>
  );
}
