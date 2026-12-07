import { useEffect, useRef, useState } from 'react';
import type { ShareLinkAccess, ShareLinkDto } from '@open-design/contracts';
import { copyToClipboard } from '../../lib/copy-to-clipboard';
import { createWorkbenchShareLink, listWorkbenchShareLinks, revokeWorkbenchShareLink } from '../../providers/workbench-share';
import type { PrototypeScreen, WorkbenchLocale } from '../types';
import { WorkbenchDropdown } from './WorkbenchDropdown';

interface LiveShareLinkModalProps {
  projectId: string;
  reqId?: string;
  screenId: string | undefined;
  screens: readonly Pick<PrototypeScreen, 'id' | 'name'>[];
  screenStatus: 'loading' | 'ready' | 'error';
  title: string;
  locale: WorkbenchLocale;
  refreshKey: number;
  onClose: () => void;
}

const ALL_PAGES = '__all_pages__';

export function LiveShareLinkModal({ projectId, reqId, screenId, screens, screenStatus, title, locale, refreshKey, onClose }: LiveShareLinkModalProps) {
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
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mutation = useRef(false);
  const activeLink = links?.find((link) => link.id === activeId) ?? links?.[0];
  const shareUrl = activeLink ? `${window.location.origin}/share/${encodeURIComponent(activeLink.token)}` : '';
  const screenLabel = isZh ? '分享的原型页面' : 'Prototype page to share';
  const accessLabel = isZh ? '访问权限' : 'Access';
  const expiryLabel = isZh ? '链接有效期' : 'Link expiry';
  const linksLabel = isZh ? '已创建的链接' : 'Existing links';
  const scopeSelected = screenStatus === 'ready' && (screens.length === 0 ? Boolean(reqId)
    : selectedScreen === ALL_PAGES || screens.some((screen) => screen.id === selectedScreen));

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      trigger?.focus();
    };
  }, []);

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
    if (!scopeSelected) return;
    const previewPage = selectedScreen && selectedScreen !== ALL_PAGES ? selectedScreen : undefined;
    void mutate(async () => {
      const { shareLink } = await createWorkbenchShareLink(projectId, {
        ...(reqId ? { reqId } : {}), ...(previewPage ? { screenId: previewPage } : {}), access, ttlHours: days * 24,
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
      setConfirmRevoke(null);
    });
  }

  return (
    <dialog ref={dialogRef} className="wb-modal wb-modal--share" aria-labelledby="wb-live-share-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
        <header className="wb-modal-header">
          <div>
            <h3 id="wb-live-share-title" className="wb-modal-title">
              {reqId ? (isZh ? '分享工作台链接' : 'Share Workbench link') : (isZh ? '分享原型' : 'Share prototype')}
            </h3>
            <p className="wb-modal-subtitle">{title}</p>
          </div>
          <button type="button" className="wb-btn wb-btn--ghost" onClick={onClose}>{isZh ? '关闭' : 'Close'}</button>
        </header>
        {screenStatus !== 'ready' && <p role="status" className="wb-modal-hint">
          {screenStatus === 'loading'
            ? isZh ? '正在读取原型页面…' : 'Loading prototype pages…'
            : isZh ? '无法核对分享范围，请刷新重试。' : 'Could not verify the share scope. Reload to retry.'}
        </p>}
        {screenStatus === 'ready' && screens.length > 0 && (
          <div className="wb-modal-field">
            <span>{screenLabel}</span>
            <WorkbenchDropdown ariaLabel={screenLabel} value={selectedScreen} onChange={setSelectedScreen} disabled={pending}
              options={[
                { value: '', label: isZh ? '请选择分享范围' : 'Select pages to share', disabled: true },
                { value: ALL_PAGES, label: isZh ? '全部业务原型页面' : 'All business prototype pages' },
                ...screens.map((screen) => ({ value: screen.id, label: screen.name[locale] })),
              ]} />
          </div>
        )}
        {reqId ? <div className="wb-modal-field">
          <span>{accessLabel}</span>
          <WorkbenchDropdown ariaLabel={accessLabel} value={access} onChange={(value) => setAccess(value === 'public' ? 'public' : 'team')}
            options={[
              { value: 'team', label: isZh ? '已获项目访问权限的成员' : 'Members with project access' },
              { value: 'public', label: isZh ? '公开链接' : 'Public link' },
            ]} />
        </div> : <p className="wb-modal-hint">{isZh
          ? '拥有项目访问权限的成员可通过此链接只读查看原型。'
          : 'Members with project access can open this link to view the prototype.'}</p>}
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
                onChange={(id) => { setActiveId(id); setCopied(false); setConfirmRevoke(null); }}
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
        {activeLink && confirmRevoke === activeLink.id && (
          <p role="status" className="wb-modal-hint">
            {isZh ? '撤销后，现有链接将立即失效。' : 'Revoking this link makes it stop working immediately.'}
          </p>
        )}
        <footer className="wb-modal-footer">
          {activeLink && confirmRevoke === activeLink.id ? (
            <>
              <button type="button" className="wb-btn" disabled={pending} onClick={() => setConfirmRevoke(null)}>
                {isZh ? '取消撤销' : 'Cancel revoke'}
              </button>
              <button type="button" className="wb-btn wb-btn--primary" disabled={pending} onClick={() => revokeLink(activeLink)}>
                {isZh ? '确认撤销' : 'Confirm revoke'}
              </button>
            </>
          ) : (
            <>
              {activeLink ? <button type="button" className="wb-btn" disabled={pending} onClick={() => setConfirmRevoke(activeLink.id)}>
                {isZh ? '撤销链接' : 'Revoke link'}
              </button> : <span />}
              <button type="button" className="wb-btn wb-btn--primary" onClick={createLink}
                disabled={pending || links === null || !scopeSelected}>
                {isZh ? '创建链接' : 'Create link'}
              </button>
            </>
          )}
        </footer>
    </dialog>
  );
}
