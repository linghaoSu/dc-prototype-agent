import { useEffect, useState } from 'react';
import { DESIGN_LOOM_PRODUCT, type ShareLinkResolveResponse } from '@open-design/contracts';
import { resolveWorkbenchShareLink, WorkbenchShareError } from '../../providers/workbench-share';
import { loginRedirectUrl } from '../../runtime/auth/principal-gate';
import { loadPersistedWorkbenchPrefs } from '../checkpoint-store';
import { readWorkbenchRequirementDraft } from '../requirement-draft';
import type { RequirementSection, WorkbenchLocale } from '../types';
import '../workbench.css';

function SharedRequirement({ share, locale }: { share: ShareLinkResolveResponse; locale: WorkbenchLocale }) {
  const status = share.status;
  const isZh = locale === 'zh';
  const [sections, setSections] = useState<RequirementSection[]>(status?.draftSections ?? []);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!status?.contentSha256 || share.shareLink.access !== 'team') return;
    const controller = new AbortController();
    void readWorkbenchRequirementDraft(share.project.id, status, controller.signal).then(
      (draft) => { if (!controller.signal.aborted) setSections(draft.sections); },
      () => { if (!controller.signal.aborted) setUnavailable(true); },
    );
    return () => controller.abort();
  }, [share, status]);

  if (!status) return null;
  return (
    <section aria-label={isZh ? '需求文档' : 'Requirement document'}>
      <h2>{status.titleI18n?.[locale] ?? status.title}</h2>
      {unavailable ? <p role="status">{isZh ? '草稿读取失败，请刷新重试。' : 'The draft could not be read. Reload to retry.'}</p> :
        sections.map((section) => (
          <section className="wb-shared-section" key={section.id}>
            <h3>{section.title[locale]}</h3>
            <p>{section.body[locale]}</p>
          </section>
        ))}
    </section>
  );
}

type SharedViewState =
  | { share: ShareLinkResolveResponse }
  | { status: number };

export function SharedWorkbenchView({ token }: { token: string }) {
  const [{ locale, theme }] = useState(loadPersistedWorkbenchPrefs);
  const [result, setResult] = useState<SharedViewState | null>(null);
  const isZh = locale === 'zh';

  useEffect(() => {
    const controller = new AbortController();
    void resolveWorkbenchShareLink(token, controller.signal).then(
      (share) => { if (!controller.signal.aborted) setResult({ share }); },
      (failure: unknown) => {
        if (!controller.signal.aborted) setResult({ status: failure instanceof WorkbenchShareError ? failure.status : 0 });
      },
    );
    return () => controller.abort();
  }, [token]);

  const share = result && 'share' in result ? result.share : null;
  const failure = result && 'status' in result ? result.status : null;
  let message;
  switch (failure) {
    case 401:
      message = isZh ? '登录后可查看这个团队链接。' : 'Sign in to open this team link.';
      break;
    case 403:
      message = isZh ? '你没有这个项目的访问权限。' : 'You do not have access to this project.';
      break;
    case 404:
    case 410:
      message = isZh ? '链接已失效或已撤销。' : 'This link has expired or was revoked.';
      break;
    default:
      message = failure === null ? null : (isZh ? '无法读取分享链接。' : 'Could not open the share link.');
  }

  return (
    <main className="wb-shell wb-shared-page" data-theme={theme}>
      <header>
        <p className="wb-shared-brand">{DESIGN_LOOM_PRODUCT.name}</p>
        <h1>{share?.project.name ?? (isZh ? '工作台分享' : 'Workbench share')}</h1>
      </header>
      {!result && <p role="status">{isZh ? '正在加载分享内容…' : 'Loading shared content…'}</p>}
      {message && <p role="status">{message}</p>}
      {failure === 401 && <a className="wb-btn" href={loginRedirectUrl(window.location)}>{isZh ? '登录' : 'Sign in'}</a>}
      {share && (
        <>
          <SharedRequirement share={share} locale={locale} />
          {share.previewUrl && (
            <section>
              <h2>{isZh ? '原型预览' : 'Prototype preview'}</h2>
              <iframe src={share.previewUrl} title={isZh ? '分享的原型' : 'Shared prototype'}
                sandbox="allow-scripts" referrerPolicy="no-referrer" />
            </section>
          )}
          {!share.status && !share.previewUrl && <p>{isZh ? '此链接当前显示项目概览。' : 'This link shows the project overview.'}</p>}
        </>
      )}
    </main>
  );
}
