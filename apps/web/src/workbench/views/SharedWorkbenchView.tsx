import { useEffect, useState } from 'react';
import { createWorkbenchPin } from '../../providers/workbench-pins';
import { LivePendingPinPopover } from '../components/LivePrototypeStage';
import { DESIGN_LOOM_PRODUCT, type WorkbenchPinAnchorDto, type ShareLinkResolveResponse } from '@open-design/contracts';
import { resolveWorkbenchShareLink, WorkbenchShareError } from '../../providers/workbench-share';
import { loginRedirectUrl } from '../../runtime/auth/principal-gate';
import { loadPersistedWorkbenchPrefs, savePersistedWorkbenchPrefs } from '../checkpoint-store';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { readWorkbenchRequirementDraft, sectionsFromMarkdown } from '../requirement-draft';
import type { RequirementSection, WorkbenchLocale } from '../types';
import { useWorkbenchPinGeometry } from '../use-workbench-pin-geometry';
import '../workbench.css';

function SharedRequirement({ share, locale }: { share: ShareLinkResolveResponse; locale: WorkbenchLocale }) {
  const status = share.status;
  const publication = share.publicRequirement ?? share.teamRequirement;
  const isZh = locale === 'zh';
  const isTeamLink = share.shareLink.access === 'team';
  const [sections, setSections] = useState<RequirementSection[]>(() => {
    if (publication) return sectionsFromMarkdown(publication.markdown);
    return isTeamLink ? status?.draftSections ?? [] : [];
  });
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!status?.contentSha256 || !isTeamLink) return;
    const controller = new AbortController();
    void readWorkbenchRequirementDraft(share.project.id, status, controller.signal).then(
      (draft) => {
        if (controller.signal.aborted) return;
        setSections(draft.sections);
        setUnavailable(false);
      },
      () => { if (!controller.signal.aborted) setUnavailable(true); },
    );
    return () => controller.abort();
  }, [isTeamLink, share.project.id, status]);

  const title = publication?.title ?? status?.titleI18n?.[locale] ?? status?.title;
  if (!title) return null;
  return (
    <section className="wb-shared-doc" aria-label={isZh ? '需求文档' : 'Requirement document'}>
      <h2>{title}</h2>
      {!unavailable && sections.length > 1 && (
        <nav className="wb-shared-toc" aria-label={isZh ? '文档目录' : 'Document contents'}>
          {sections.map((section) => (
            <a key={section.id} href={`#shared-section-${encodeURIComponent(section.id)}`}>{section.title[locale]}</a>
          ))}
        </nav>
      )}
      {unavailable ? <p role="status">{isZh ? '草稿读取失败，请刷新重试。' : 'The draft could not be read. Reload to retry.'}</p> :
        sections.map((section) => (
          <section className="wb-shared-section" id={`shared-section-${section.id}`} key={section.id}>
            <h3>{section.title[locale]}</h3>
            <p>{section.body[locale]}</p>
          </section>
        ))}
    </section>
  );
}

function SharedPrototype({ share, locale }: { share: ShareLinkResolveResponse; locale: WorkbenchLocale }) {
  const [pinId, setPinId] = useState<string | null>(null);
  const isZh = locale === 'zh';
  const [pins, setPins] = useState(share.pins ?? []);
  const [placing, setPlacing] = useState(false);
  const [draft, setDraft] = useState<{ xPct: number; yPct: number; anchor: WorkbenchPinAnchorDto }>();
  const [failure, setFailure] = useState('');
  const { reqId, access, versionMode } = share.shareLink;
  const screenId = share.selectedPage;
  const canComment = access === 'team' && versionMode === 'latest' && reqId && screenId;
  async function postComment(body: string) {
    if (!draft || !reqId || !screenId || !canComment) return false;
    try {
      const { pin } = await createWorkbenchPin(share.project.id, {
        reqId, screenId, layerLabel: screenId, body,
        xPct: draft.xPct, yPct: draft.yPct, uiState: { anchor: draft.anchor },
      });
      setPins((existing) => [...existing, pin]);
      setDraft(undefined);
      setFailure('');
      setPinId(pin.id);
      return true;
    } catch {
      setFailure(isZh ? '评论未保存，请检查项目评论权限或重试。' : 'Comment not saved. Check your project permissions or retry.');
      return false;
    }
  }
  const geometry = useWorkbenchPinGeometry(share.previewUrl, pins, canComment || pins.length > 0 || share.previewChanges?.length ? share.shareLink.id : null);
  useEffect(() => {
    if (geometry.ready && share.previewChanges?.length) geometry.project(share.previewChanges);
  }, [geometry.ready, geometry.project, geometry.connection, share.previewChanges]);
  const frameUrl = geometry.frameUrl;
  const selected = pins.find((pin) => pin.id === pinId);
  const activePoint = selected ? geometry.pointFor(selected) : undefined;
  const active = selected && activePoint ? { ...selected, xPct: activePoint.x, yPct: activePoint.y } : undefined;
  if (!frameUrl) return null;

  return (
    <section className="wb-shared-prototype" aria-label={isZh ? '原型预览' : 'Prototype preview'}>
      <h2>{share.selectedPage ?? (isZh ? '原型预览' : 'Prototype preview')}</h2>
      {canComment && <div>
        <button type="button" className="wb-btn wb-btn-sm" aria-pressed={placing} disabled={!geometry.ready || !!draft}
          onClick={() => { geometry.cancelPendingPlacement(); setPinId(null); setPlacing(!placing); }}>
          {placing ? (isZh ? '取消评论' : 'Cancel comment') : (isZh ? '评论' : 'Comment')}
        </button>
        {placing && <span>{isZh ? ' 点击原型添加评论' : ' Click the prototype to comment'}</span>}
        {failure && <span role="alert">{failure}</span>}
      </div>}
      <div className="wb-shared-canvas">
        <iframe ref={geometry.frame} onLoad={geometry.load} src={frameUrl} title={isZh ? '分享的原型' : 'Shared prototype'}
          sandbox="allow-scripts" referrerPolicy="no-referrer" />
        {placing && <button type="button" className="wb-live-prototype-placement"
          aria-label={isZh ? '选择评论位置' : 'Choose comment location'}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const x = event.detail ? (event.clientX - box.left) * 100 / box.width : 50;
            const y = event.detail ? (event.clientY - box.top) * 100 / box.height : 50;
            geometry.place({ x, y }, (anchor) => {
              if (!anchor) { setFailure(isZh ? '请重新选择位置' : 'Choose another location'); return; }
              setFailure('');
              setPlacing(false);
              setDraft({ xPct: x, yPct: y, anchor });
            });
          }} />}
        {draft && screenId && <LivePendingPinPopover locale={locale} onSave={postComment}
          pendingPin={{ ...draft, screenId, layerLabel: { zh: screenId, en: screenId } }}
          onCancel={() => { setDraft(undefined); setFailure(''); }} />}
        {pins.length > 0 && !placing && !draft && (
          <div className="wb-pin-overlay">
            {pins.flatMap((pin) => {
              const point = geometry.pointFor(pin);
              if (!point) return [];
              const label = typeof pin.layerLabel === 'string' ? pin.layerLabel : pin.layerLabel[locale];
              return [
                <button type="button" key={pin.id}
                  className={`wb-pin${pin.id === pinId ? ' wb-pin--active' : ''}${pin.resolved ? ' wb-pin--resolved' : ''}`}
                  style={{ left: `${point.x}%`, top: `${point.y}%` }}
                  aria-label={`#${pin.pinNumber} ${label}`}
                  aria-expanded={pin.id === pinId}
                  onClick={() => setPinId(pin.id === pinId ? null : pin.id)}>
                  #{pin.pinNumber}
                </button>
              ];
            })}
            {active && (
              <aside className={`wb-pin-popover${active.xPct > 55 ? ' wb-pin-popover--flip-x' : ''}${active.yPct > 60 ? ' wb-pin-popover--flip-y' : ''}`}
                style={{ left: `${active.xPct}%`, top: `${active.yPct}%` }}
                aria-label={isZh ? '图钉批注' : 'Pin thread'}>
                <div className="wb-pin-popover-head">
                  <strong>#{active.pinNumber} {active.author}</strong>
                  <button className="wb-btn wb-btn--ghost" type="button" onClick={() => setPinId(null)}>
                    {isZh ? '关闭' : 'Close'}
                  </button>
                </div>
                <p className="wb-pin-popover-body">{active.body}</p>
                {active.replies.length > 0 && (
                  <ul className="wb-shared-replies">
                    {active.replies.map((reply) => (
                      <li key={reply.id}><strong>{reply.author}</strong><p>{reply.body}</p></li>
                    ))}
                  </ul>
                )}
              </aside>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

type SharedViewState = { requestedPage: string | undefined } & (
  { share: ShareLinkResolveResponse } | { error: WorkbenchShareError | null }
);

import FigStudio, { PublicFig } from './FigStudio';

export function SharedWorkbenchView({ token }: { token: string }) {
  const [{ locale, theme }, setPrefs] = useState(loadPersistedWorkbenchPrefs);
  const [requestedPage, setRequestedPage] = useState<string>();
  const [result, setResult] = useState<SharedViewState | null>(null);
  const isZh = locale === 'zh';

  useEffect(() => {
    const controller = new AbortController();
    void resolveWorkbenchShareLink(token, controller.signal, requestedPage).then(
      (share) => { if (!controller.signal.aborted) setResult({ requestedPage, share }); },
      (failure: unknown) => {
        if (!controller.signal.aborted) setResult({ requestedPage, error: failure instanceof WorkbenchShareError ? failure : null });
      },
    );
    return () => controller.abort();
  }, [requestedPage, token]);

  const loading = !result || requestedPage !== result.requestedPage;
  const share = result && 'share' in result ? result.share : null;
  const error = !loading && result && 'error' in result ? result.error : null;
  useEffect(() => {
    if (!share?.fig) return;
    const controller = new AbortController();
    let pending = false;
    const timer = setInterval(() => {
      if (pending) return;
      pending = true;
      void resolveWorkbenchShareLink(token, controller.signal, requestedPage, share).then(next => {
        if (!controller.signal.aborted && next.fig?.revision !== share.fig?.revision)
          setResult({requestedPage, share: next});
      }, failure => {
        if (!controller.signal.aborted) setResult({requestedPage, error: failure instanceof WorkbenchShareError ? failure : null});
      }).finally(() => { pending = false; });
    }, 10000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [share, token, requestedPage]);
  if (share?.fig && share.shareLink.reqId) {
    const {revision, screens, source} = share.fig;
    const Viewer = share.shareLink.access === 'team' ? FigStudio : PublicFig;
    return <Viewer key={token + revision} project={share.project.id} req={share.shareLink.reqId}
      review={String(revision)} shared={{linked:false, document:{
        revision, screens, source, ...(share.fig.states ? {states: share.fig.states} : {}), title: share.project.name || 'FIG', createdAt: 0,
        fileBase64:'', history:[], conflicts:[], sourceDigest:'',
      }}} initialPage={share.shareLink.screenId ?? ''} />;
  }
  const missingPage = error?.code === 'FILE_NOT_FOUND';
  const isTeamLink = share?.shareLink.access === 'team';
  const hasRequirement = Boolean(share?.status || share?.publicRequirement || share?.teamRequirement);
  const previewTitle = isZh ? '切换原型页面' : 'Select prototype page';
  const version = share?.publicRequirement?.version ?? share?.teamRequirement?.version
    ?? (share?.status?.status === 'confirmed' ? share.status.current : null);
  const isLockedMode = Boolean(
    share && (share.shareLink.versionMode === 'locked'
      || (share.shareLink.versionMode === undefined && Boolean(share.publicRequirement || share.teamRequirement))),
  );
  const lockedVer = share?.shareLink.lockedVersion ?? version;
  let message;
  switch (error?.status) {
    case 401:
      message = isZh ? '登录后可查看这个团队链接。' : 'Sign in to open this team link.';
      break;
    case 403:
      message = isZh ? '你没有这个项目的访问权限。' : 'You do not have access to this project.';
      break;
    case 409:
      message = isZh ? '请从已保存的项目版本重新创建团队分享链接。' : 'Create a new team share link from the saved project version.';
      break;
    case 404:
    case 410:
      message = missingPage
        ? (isZh ? '所选原型页面已无法打开。' : 'The selected prototype page is unavailable.')
        : (isZh ? '链接已失效或已撤销。' : 'This link has expired or was revoked.');
      break;
    default:
      message = !loading && !share ? (isZh ? '无法读取分享链接。' : 'Could not open the share link.') : null;
  }

  return (
    <main className="wb-shell wb-shared-page" data-theme={theme}>
      <header className="wb-shared-header">
        <div className="wb-shared-heading">
          <span className="wb-shared-brand">{DESIGN_LOOM_PRODUCT.name}</span>
          <h1>{share?.project.name ?? (isZh ? '工作台分享' : 'Workbench share')}</h1>
          {hasRequirement && (
            <span className="wb-chip wb-chip--subtle">{version ? `v${version}` : isZh ? '草稿' : 'Draft'}</span>
          )}
          {share && (
            <span className={`wb-chip ${isLockedMode ? 'wb-chip--locked' : 'wb-chip--live'}`}>
              {isLockedMode
                ? (lockedVer ? (isZh ? `锁定版本 v${lockedVer}` : `Locked v${lockedVer}`) : (isZh ? '锁定快照' : 'Locked snapshot'))
                : (isZh ? '始终最新' : 'Always latest')}
            </span>
          )}
        </div>
        <div className="wb-shared-actions">
          {share && (
            <>
              <span className="wb-chip wb-chip--subtle">{isTeamLink ? (isZh ? '团队' : 'Team') : (isZh ? '公开' : 'Public')}</span>
              <time className="wb-shared-expiry" dateTime={share.shareLink.expiresAt}>
                {isZh ? '有效期至 ' : 'Expires '}{new Date(share.shareLink.expiresAt).toLocaleDateString(isZh ? 'zh-CN' : 'en')}
              </time>
              {(isTeamLink || share.publicRequirement) && share.pages.length > 1 && (
                <WorkbenchDropdown ariaLabel={previewTitle} size="sm" disabled={loading}
                  value={requestedPage ?? share.selectedPage ?? ''}
                  onChange={(page) => { if (page !== share.selectedPage) setRequestedPage(page); }}
                  options={share.pages.map((page) => ({ value: page, label: page }))} />
              )}
              {isTeamLink && (
                <a className="wb-btn" referrerPolicy="no-referrer"
                  href={share.shareLink.reqId
                    ? `/projects/${encodeURIComponent(share.project.id)}/req/${encodeURIComponent(share.shareLink.reqId)}`
                    : `/projects/${encodeURIComponent(share.project.id)}?${new URLSearchParams({
                      view: 'prototype', ...(share.selectedPage ? { screen: share.selectedPage } : {}),
                    })}`}>
                  {isZh ? '打开工作台' : 'Open in Workbench'}
                </a>
              )}
            </>
          )}
          <button type="button" className="wb-btn" aria-label={isZh ? 'Switch to English' : '切换中文'}
            onClick={() => setPrefs(savePersistedWorkbenchPrefs({ locale: isZh ? 'en' : 'zh' }))}>
            {isZh ? 'EN' : '中'}
          </button>
          <button type="button" className="wb-btn" aria-pressed={theme === 'dark'}
            onClick={() => setPrefs(savePersistedWorkbenchPrefs({ theme: theme === 'dark' ? 'light' : 'dark' }))}>
            {isZh ? '深色模式' : 'Dark mode'}
          </button>
        </div>
      </header>
      {!share && (
        <div className="wb-shared-message">
          {loading && <p role="status">{isZh ? '正在加载分享内容…' : 'Loading shared content…'}</p>}
          {message && <p role="status">{message}</p>}
          {error?.status === 401 && <a className="wb-btn" href={loginRedirectUrl(window.location)}>{isZh ? '登录' : 'Sign in'}</a>}
          {missingPage && <button type="button" className="wb-btn" onClick={() => setRequestedPage(undefined)}>
            {isZh ? '返回默认页面' : 'Return to the default page'}
          </button>}
          {!missingPage && (error?.status === 404 || error?.status === 410) && (
            <a className="wb-btn" href="/">{isZh ? '返回工作台' : 'Return to Workbench'}</a>
          )}
        </div>
      )}
      {share && (
        !hasRequirement && !share.previewUrl ? (
          <p className="wb-shared-message">{isZh ? '此链接当前显示项目概览。' : 'This link shows the project overview.'}</p>
        ) : (
          <div className={`wb-shared-body${hasRequirement && share.previewUrl ? ' wb-shared-body--split' : ''}`}>
            <SharedRequirement key={`${share.status?.reqId}/${share.status?.contentSha256}`} share={share} locale={locale} />
            {loading ? <p className="wb-shared-message" role="status">{isZh ? '正在加载原型…' : 'Loading prototype…'}</p>
              : <SharedPrototype key={share.previewUrl} share={share} locale={locale} />}
          </div>
        )
      )}
    </main>
  );
}
