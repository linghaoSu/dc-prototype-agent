import { useEffect, useRef, useState } from 'react';
import type { ShareLinkAccess, ShareLinkDto, ShareLinkVersionMode } from '@open-design/contracts';
import { copyToClipboard } from '../../lib/copy-to-clipboard';
import { createWorkbenchShareLink, listWorkbenchShareLinks, revokeWorkbenchShareLink } from '../../providers/workbench-share';
import type { PrototypeScreen, WorkbenchLocale } from '../types';
import { WorkbenchDropdown } from './WorkbenchDropdown';

interface ShareableVersionSummary {
  version: number;
  state?: 'current' | 'superseded' | 'pending' | 'tampered';
}

interface LiveShareLinkModalProps {
  projectId: string;
  reqId?: string;
  screenId: string | undefined;
  screens: readonly Pick<PrototypeScreen, 'id' | 'name'>[];
  screenStatus: 'loading' | 'ready' | 'error';
  versions?: readonly ShareableVersionSummary[];
  activeVersion?: 'draft' | number;
  title: string;
  locale: WorkbenchLocale;
  refreshKey: number;
  onReview?: () => void;
  onClose: () => void;
}

const ALL_PAGES = '__all_pages__';
const DOCUMENT_ONLY = '__document_only__';

function scopeLabel(link: ShareLinkDto, zh: boolean) {
  if (link.overviewOnly) return zh ? '仅项目概览' : 'Project overview only';
  if (link.documentOnly) return zh ? '仅已锁定需求正文' : 'Confirmed document only';
  return link.screenId || (zh ? '全部页面' : 'All pages');
}
const CURRENT_SNAPSHOT = '__current__';

function formatLinkVersionMode(link: ShareLinkDto, isZh: boolean): string {
  if (link.versionMode === 'locked') {
    return typeof link.lockedVersion === 'number' && link.lockedVersion > 0
      ? (isZh ? `锁定 v${link.lockedVersion}` : `Locked v${link.lockedVersion}`)
      : (isZh ? '锁定快照' : 'Locked snapshot');
  }
  return isZh ? '始终最新' : 'Always latest';
}

export function LiveShareLinkModal({
  projectId,
  reqId,
  screenId,
  screens,
  screenStatus,
  versions = [],
  activeVersion = 'draft',
  title,
  locale,
  refreshKey,
  onReview,
  onClose,
}: LiveShareLinkModalProps) {
  const isZh = locale === 'zh';
  const confirmedVersions = versions.filter((item) => item.state === 'current' || item.state === 'superseded');
  const latestConfirmedVersion = confirmedVersions[0]?.version;
  const [links, setLinks] = useState<ShareLinkDto[] | null>(null);
  const [access, setAccess] = useState<ShareLinkAccess>('team');
  const [versionMode, setVersionMode] = useState<ShareLinkVersionMode>(typeof activeVersion === 'number' ? 'locked' : 'latest');
  const [lockedTarget, setLockedTarget] = useState<string>(typeof activeVersion === 'number' ? String(activeVersion) : CURRENT_SNAPSHOT);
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
  const versionModeLabel = isZh ? '分享版本模式' : 'Version behavior';
  const lockedTargetLabel = isZh ? '锁定目标版本' : 'Version to lock';
  const expiryLabel = isZh ? '链接有效期' : 'Link expiry';
  const linksLabel = isZh ? '已创建的链接' : 'Existing links';
  const missingConfirmedForPublic = access === 'public'
    && Boolean(reqId)
    && (versionMode === 'locked' || publishPreview)
    && confirmedVersions.length === 0;
  const publicPreview = access === 'public' && (versionMode === 'locked' || publishPreview);
  const teamDocument = access === 'team' && !!reqId && screenStatus === 'ready' && !screens.length;
  const documentOnly = teamDocument || (publicPreview && (screens.length === 0 || selectedScreen === DOCUMENT_ONLY));
  const scopeSelected = (access === 'public' && (!publicPreview || documentOnly) && !!reqId)
    || (screenStatus === 'ready' && (screens.length === 0 ? Boolean(reqId)
      : selectedScreen === ALL_PAGES || screens.some((screen) => screen.id === selectedScreen)));
  useEffect(() => {
    setError('');
    setCopied(false);
  }, [versionMode, selectedScreen, lockedTarget, publishPreview, days, access]);

  function handleAccessChange(nextValue: string) {
    const nextAccess: ShareLinkAccess = nextValue === 'public' ? 'public' : 'team';
    setAccess(nextAccess);
    if (nextAccess === 'team' && selectedScreen === DOCUMENT_ONLY) setSelectedScreen('');
    if (nextAccess === 'public') {
      setPublishPreview(true);
      if (lockedTarget === CURRENT_SNAPSHOT && latestConfirmedVersion !== undefined) {
        setLockedTarget(String(latestConfirmedVersion));
      }
    }
  }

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
      if (!signal.aborted) setLinks(shareLinks.filter((link) => !link.fig && link.reqId === reqId && Date.parse(link.expiresAt) > Date.now()));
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
    if (!scopeSelected || missingConfirmedForPublic) return;
    const previewPage = (access === 'team' || publicPreview) && !documentOnly && selectedScreen && selectedScreen !== ALL_PAGES ? selectedScreen : undefined;
    const rawTarget = access === 'public' && lockedTarget === CURRENT_SNAPSHOT && latestConfirmedVersion !== undefined
      ? String(latestConfirmedVersion)
      : lockedTarget;
    const resolvedLockedVersion = versionMode === 'locked' && reqId && rawTarget !== CURRENT_SNAPSHOT
      ? Number(rawTarget)
      : undefined;
    void mutate(async () => {
      const { shareLink } = await createWorkbenchShareLink(projectId, {
        ...(reqId ? { reqId } : {}),
        ...(previewPage ? { screenId: previewPage } : {}),
        access,
        versionMode,
        ...(resolvedLockedVersion !== undefined && Number.isFinite(resolvedLockedVersion)
          ? { lockedVersion: resolvedLockedVersion }
          : {}),
        ttlHours: days * 24,
        ...(publicPreview ? { publishPreview: true } : {}),
        ...(documentOnly ? { documentOnly: true } : {}),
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
        {screenStatus !== 'ready' && access !== 'public' && <p role="status" className="wb-modal-hint">
          {screenStatus === 'loading'
            ? isZh ? '正在读取原型页面…' : 'Loading prototype pages…'
            : isZh ? '无法核对分享范围，请刷新重试。' : 'Could not verify the share scope. Reload to retry.'}
        </p>}
        {screenStatus === 'ready' && screens.length > 0 && (access === 'team' || publicPreview) && (
          <div className="wb-modal-field">
            <span>{screenLabel}</span>
            <WorkbenchDropdown ariaLabel={screenLabel} value={selectedScreen} onChange={setSelectedScreen} disabled={pending}
              options={[
                { value: '', label: isZh ? '请选择分享范围' : 'Select pages to share', disabled: true },
                ...(publicPreview ? [{ value: DOCUMENT_ONLY, label: isZh ? '仅已锁定需求正文' : 'Confirmed document only' }] : []),
                { value: ALL_PAGES, label: isZh ? '全部业务原型页面' : 'All business prototype pages' },
                ...screens.map((screen) => ({ value: screen.id, label: screen.name[locale] })),
              ]} />
          </div>
        )}
        {reqId ? <div className="wb-modal-field">
          <span>{accessLabel}</span>
          <WorkbenchDropdown ariaLabel={accessLabel} value={access} onChange={handleAccessChange} disabled={pending}
            options={[
              { value: 'team', label: isZh ? '已获项目访问权限的成员' : 'Members with project access' },
              { value: 'public', label: isZh ? '公开链接' : 'Public link' },
            ]} />
        </div> : <p className="wb-modal-hint">{isZh
          ? '拥有项目访问权限的成员可通过此链接只读查看原型。'
          : 'Members with project access can open this link to view the prototype.'}</p>}
        <div className="wb-modal-field">
          <span>{versionModeLabel}</span>
          <div className="wb-share-mode-grid" role="radiogroup" aria-label={versionModeLabel}>
            <button type="button" role="radio" aria-checked={versionMode === 'latest'} disabled={pending}
              className={`wb-share-mode-card${versionMode === 'latest' ? ' is-active' : ''}`}
              onClick={() => setVersionMode('latest')}>
              <span className="wb-share-mode-title">
                <span>{isZh ? '始终最新' : 'Always latest'}</span>
                <span className="wb-chip wb-chip--live">{isZh ? '实时' : 'Live'}</span>
              </span>
              <span className="wb-share-mode-desc">
                {teamDocument ? (isZh ? '只向项目成员展示最新的需求草稿' : 'Show members only the latest requirement draft')
                  : documentOnly ? (isZh ? '只展示最新锁定需求' : 'Show only the latest confirmed document') : access === 'public'
                  ? (isZh ? '自动同步最新发布确认版本与原型' : 'Follows newest confirmed requirement & prototype')
                  : (isZh ? '打开时自动展示最新草稿与最新原型' : 'Always resolves latest requirement & prototype')}
              </span>
            </button>
            <button type="button" role="radio" aria-checked={versionMode === 'locked'} disabled={pending}
              className={`wb-share-mode-card${versionMode === 'locked' ? ' is-active' : ''}`}
              onClick={() => setVersionMode('locked')}>
              <span className="wb-share-mode-title">
                <span>{isZh ? '锁定版本' : 'Locked version'}</span>
                <span className="wb-chip wb-chip--locked">{isZh ? '快照' : 'Snapshot'}</span>
              </span>
              <span className="wb-share-mode-desc">
                {isZh ? '冻结当前快照或指定版本，后续修改不变' : 'Freezes a version/snapshot unaffected by later edits'}
              </span>
            </button>
          </div>
        </div>
        {versionMode === 'locked' && !missingConfirmedForPublic && (
          reqId ? (
            <div className="wb-modal-field">
              <span>{lockedTargetLabel}</span>
                <WorkbenchDropdown
                  ariaLabel={lockedTargetLabel}
                  value={access === 'public' && lockedTarget === CURRENT_SNAPSHOT && latestConfirmedVersion !== undefined
                    ? String(latestConfirmedVersion)
                    : lockedTarget}
                  onChange={setLockedTarget}
                  disabled={pending}
                  options={[
                    ...(access === 'team' ? [{
                      value: CURRENT_SNAPSHOT,
                      label: isZh ? '当前工作区与原型快照' : 'Current draft & prototype snapshot',
                    }] : []),
                    ...confirmedVersions.map((item) => ({
                      value: String(item.version),
                      label: item.state === 'current'
                        ? (isZh ? `v${item.version}（当前已确认版本）` : `v${item.version} (Current confirmed)`)
                        : `v${item.version}`,
                    })),
                  ]}
                />
            </div>
          ) : (
            <p className="wb-modal-hint">
              {isZh ? '将冻结当前所选原型页面及其静态资源为不可变快照。' : 'Freezes an immutable snapshot of the selected prototype pages and assets.'}
            </p>
          )
        )}
        {access === 'public' && (
          <div className="wb-modal-field">
            <label className="wb-share-preview">
              <input type="checkbox"
                checked={versionMode === 'locked' ? true : publishPreview}
                disabled={pending || versionMode === 'locked'}
                onChange={(event) => setPublishPreview(event.target.checked)} />{' '}
              {documentOnly || !screens.length ? (isZh ? '附上已锁定需求正文' : 'Include the confirmed document') : isZh ? '附上公开预览（仅已确认需求与原型资源）' : 'Include public preview (confirmed requirement & prototype assets)'}
            </label>
            {missingConfirmedForPublic ? (
              <div className="wb-share-guidance">
                <p role="status" id="wb-share-reason">
                  {isZh
                    ? '此需求尚无已确认版本。公开预览前，请先在评审中确认需求。项目成员可以直接查看草稿。'
                    : 'No confirmed version yet. Confirm the requirement in Review before sharing a public preview. Project members can view the draft now.'}
                </p>
                <button type="button" className="wb-btn wb-btn-sm" disabled={pending}
                  onClick={() => { handleAccessChange('team'); setLockedTarget(CURRENT_SNAPSHOT); }}>
                  {isZh ? '改为团队分享' : 'Switch to team sharing'}
                </button>
                {onReview && <button type="button" className="wb-btn wb-btn-sm" disabled={pending}
                  onClick={() => { onClose(); onReview(); }}>
                  {isZh ? '去评审确认' : 'Go to Review'}
                </button>}
              </div>
            ) : (
            <p className="wb-modal-hint">
              {documentOnly
                ? (isZh ? '仅公开已锁定的正文。项目文件、原型和之后新增的页面均不会公开。'
                  : 'Only the confirmed text is shared. Files, prototypes and future pages stay private.')
                : versionMode === 'locked'
                ? (isZh ? '锁定模式下将凝固所选已确认版本及原型静态资源，持有链接的人都能查看。'
                  : 'Anyone with the link can view this frozen confirmed requirement and prototype snapshot.')
                : publishPreview
                  ? (isZh ? '开启后，公开链接会随最新已确认需求版本与对应原型实时更新。'
                    : 'When enabled, the public link updates whenever a newer confirmed version is published.')
                  : (isZh ? '关闭时仅暴露项目基本元信息，不包含需求正文与原型预览。'
                    : 'When unchecked, only project metadata is exposed without requirement text or prototype preview.')}
            </p>
            )}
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
                  label: [
                    link.access === 'team' ? (isZh ? '团队' : 'Team') : (isZh ? '公开' : 'Public'),
                    formatLinkVersionMode(link, isZh),
                    scopeLabel(link, isZh),
                    new Date(link.expiresAt).toLocaleString(locale),
                  ].filter(Boolean).join(' · '),
                }))} />
            </div>
            <div className="wb-share-url-row">
              <input className="wb-input" aria-label={isZh ? '分享链接地址' : 'Share URL'} readOnly value={shareUrl}
                onFocus={(event) => event.target.select()} />
              <button type="button" className="wb-btn" onClick={() => void copyToClipboard(shareUrl).then(setCopied)}>
                {copied ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制链接' : 'Copy link')}
              </button>
            </div>
            <div className="wb-share-active-meta">
              <span className={`wb-chip ${activeLink.versionMode === 'locked' ? 'wb-chip--locked' : 'wb-chip--live'}`}>
                {formatLinkVersionMode(activeLink, isZh)}
              </span>
              <span className="wb-chip wb-chip--subtle">
                {activeLink.access === 'team' ? (isZh ? '团队成员' : 'Team') : (isZh ? '公开链接' : 'Public')}
              </span>
              <span className="wb-chip wb-chip--subtle">
                {scopeLabel(activeLink, isZh)}
              </span>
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
                aria-describedby={missingConfirmedForPublic ? "wb-share-reason" : undefined}
                disabled={pending || links === null || !scopeSelected || missingConfirmedForPublic}>
                {isZh ? '创建链接' : 'Create link'}
              </button>
            </>
          )}
        </footer>
    </dialog>
  );
}
