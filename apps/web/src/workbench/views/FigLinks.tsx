import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useState } from 'react';
import type { ShareLinkDto, ShareLinkCreateRequest } from '@open-design/contracts';

export function FigLinks({
  project,
  req,
  screen,
  revision,
  headers,
  detailsRef,
  lockedOnly,
}: {
  project: string;
  req: string;
  screen: string;
  revision: number;
  headers: HeadersInit;
  lockedOnly?:boolean;
  detailsRef?: React.Ref<HTMLDetailsElement>;
}) {
  const [links, setLinks] = useState<ShareLinkDto[]>([]);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState('locked');
  const url = '/api/projects/' + encodeURIComponent(project) + '/share-links';
  async function change(method: 'GET' | 'POST' | 'DELETE', id?: string) {
    setBusy(true);
    setNotice('');
    try {
      const input: ShareLinkCreateRequest = {
        fig: true,
        reqId: req,
        screenId: screen,
        ttlHours: 168,
        access: mode === 'public' ? 'public' : 'team',
        ...(!lockedOnly && mode === 'latest'
          ? { versionMode: 'latest' }
          : { versionMode: 'locked', lockedVersion: revision }),
      };
      const res = await fetch(url + (id ? '/' + encodeURIComponent(id) : ''), {
        method,
        headers: { ...headers, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(input) } : {}),
      });
      const data = res.status === 204 ? {} : await res.json();
      if (!res.ok) throw Error(data.error?.message || '分享操作失败');
      if (method === 'GET')
        setLinks(
          data.shareLinks.filter(
            (l: ShareLinkDto) => l.fig && l.reqId === req && Date.parse(l.expiresAt) > Date.now(),
          ),
        );
      if (method === 'POST') setLinks((current) => [data.shareLink, ...current]);
      if (method === 'DELETE') {
        setLinks((current) => current.filter((l) => l.id !== id));
        setNotice('已撤销链接');
      }
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      ref={detailsRef}
      onToggle={(e) => {
        if (e.currentTarget.open) void change('GET');
      }}
    >
      <summary>分享</summary>
      <nav className="fs-share" aria-label="分享交互原型">
        <div className="fs-share-title">
          <strong>分享交互原型</strong>
          <button
            type="button"
            aria-label="关闭分享"
            onClick={(event) => {
              event.currentTarget.closest('details')!.open = false;
            }}
          >
            ×
          </button>
        </div>
        <span>
          {screen} · FIG v{revision} · 有效期 7 天
        </span>
        <WorkbenchDropdown
          ariaLabel="分享范围"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'locked', label: '团队评审 · v' + revision },
            ...(!lockedOnly ? [{ value: 'latest', label: '团队评审 · 始终最新' }] : []),
            { value: 'public', label: '公开预览 · v' + revision },
          ]}
        />
        {mode === 'public' && (
          <p style={{ whiteSpace: 'normal' }}>
            持有链接的任何人都能查看此版本全部画板。请确认原型内容可以公开。
          </p>
        )}
        <button type="button" className="on" disabled={busy} onClick={() => void change('POST')}>
          {mode === 'public' ? '创建公开链接' : '创建团队链接'}
        </button>
        {links.map((l) => (
          <section key={l.id}>
            <a target="_blank" rel="noopener" href={l.url}>
              {l.access === 'team' ? '团队' : '公开'} · {l.lockedVersion ? 'v' + l.lockedVersion : '最新'} ·{' '}
              {l.screenId}
            </a>
            <input
              readOnly
              aria-label="分享链接"
              value={location.origin + l.url}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(location.origin + l.url);
                  setNotice('已复制');
                } catch {
                  setNotice('请选中链接复制');
                }
              }}
            >
              复制
            </button>
            <button disabled={busy} onClick={() => void change('DELETE', l.id)}>
              撤销
            </button>
          </section>
        ))}
        <span role="status">{notice}</span>
      </nav>
    </details>
  );
}
