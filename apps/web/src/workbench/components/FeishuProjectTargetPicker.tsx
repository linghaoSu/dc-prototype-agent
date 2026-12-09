import type { FeishuWikiNode, FeishuWikiSpace } from '@open-design/contracts';
import { useCallback, useEffect, useState } from 'react';
import { listFeishuWikiNodes, listFeishuWikiSpaces } from '../../providers/feishu-workbench';
import type { ProjectSummary, WorkbenchLocale } from '../types';
import { WorkbenchDropdown } from './WorkbenchDropdown';

type FeishuTarget = NonNullable<ProjectSummary['feishuTarget']>;
type Page<T> = { items: T[]; pageToken: string | null };

function formatFeishuTargetSaveError(error: unknown, isZh: boolean): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'FEISHU_WRITE_NOT_ALLOWED' || /feishu_write_not_allowed/i.test(message)) {
    return isZh
      ? '当前飞书知识空间或目录尚未加入写入白名单，请联系管理员在设置中放行该目录后再保存。'
      : 'This Feishu space or folder is not in the write allow-list yet. Ask an administrator to allow it in Settings before saving.';
  }
  if (/personal_library/i.test(message)) {
    return isZh
      ? '不支持将个人文档库设为项目同步目录，请选择团队知识空间。'
      : 'Personal library cannot be used as a project target. Please choose a team wiki space.';
  }
  return message;
}

function usePages<T>(read: (pageToken: string | null, signal: AbortSignal) => Promise<Page<T>>) {
  const [items, setItems] = useState<T[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [request, setRequest] = useState<{ pageToken: string | null }>({ pageToken: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { pageToken } = request;
    setLoading(true);
    setError(null);
    void read(pageToken, controller.signal).then((page) => {
      if (controller.signal.aborted) return;
      setItems((previous) => pageToken ? [...previous, ...page.items] : page.items);
      setNext(page.pageToken === pageToken ? null : page.pageToken);
    }, (cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [read, request]);

  return {
    items,
    next,
    loading,
    error,
    loadMore: () => setRequest({ pageToken: next }),
    retry: () => setRequest({ pageToken: request.pageToken }),
  };
}

function PageActions({ page, isZh }: {
  page: { error: string | null; next: string | null; loading: boolean; retry: () => void; loadMore: () => void };
  isZh: boolean;
}) {
  if (page.loading) return <span className="wb-muted" role="status">{isZh ? '正在读取飞书…' : 'Loading from Feishu…'}</span>;
  if (page.error) return (
    <div className="wb-header-actions">
      <span className="wb-muted" role="alert">{page.error}</span>
      <button type="button" className="wb-btn wb-btn-sm" onClick={page.retry}>{isZh ? '重试' : 'Retry'}</button>
    </div>
  );
  if (!page.next) return null;
  return <button type="button" className="wb-btn wb-btn-sm" onClick={page.loadMore}>{isZh ? '加载更多' : 'Load more'}</button>;
}

function FolderOptions({ spaceId, parentToken, selected, onSelect, isZh, disabled }: {
  spaceId: string;
  parentToken: string | null;
  selected: FeishuWikiNode | null;
  onSelect: (node: FeishuWikiNode | null) => void;
  isZh: boolean;
  disabled: boolean;
}) {
  const read = useCallback((pageToken: string | null, signal: AbortSignal) =>
    listFeishuWikiNodes(spaceId, parentToken, pageToken, signal), [spaceId, parentToken]);
  const nodes = usePages(read);
  const emptyLabel = isZh ? '选择飞书目录' : 'Choose Feishu folder';
  const options = [...new Map(nodes.items.map((node) => [node.nodeToken, node])).values()];

  return (
    <div className="wb-field">
      <WorkbenchDropdown
        ariaLabel={emptyLabel}
        value={selected?.nodeToken ?? ''}
        disabled={disabled || options.length === 0}
        options={[
          { value: '', label: emptyLabel, disabled: true },
          ...options.map((node) => ({ value: node.nodeToken, label: node.title || node.nodeToken })),
        ]}
        onChange={(token) => onSelect(options.find((node) => node.nodeToken === token) ?? null)}
      />
      {!nodes.loading && !nodes.error && !nodes.next && nodes.items.length === 0 && (
        <span className="wb-muted">{isZh ? '当前目录没有子页面。' : 'This folder has no child pages.'}</span>
      )}
      <PageActions page={nodes} isZh={isZh} />
    </div>
  );
}

export function FeishuProjectTargetPicker({ locale, onSave, onClose }: {
  locale: WorkbenchLocale;
  onSave: (target: FeishuTarget) => Promise<void>;
  onClose: () => void;
}) {
  const isZh = locale === 'zh';
  const spaces = usePages(listFeishuWikiSpaces);
  const [space, setSpace] = useState<FeishuWikiSpace | null>(null);
  const [trail, setTrail] = useState<FeishuWikiNode[]>([]);
  const [selected, setSelected] = useState<FeishuWikiNode | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const choices = [...new Map(spaces.items.filter((item) => item.spaceId !== 'my_library')
    .map((item) => [item.spaceId, item])).values()];
  const parentToken = trail.at(-1)?.nodeToken ?? null;
  const spaceLabel = isZh ? '选择飞书知识空间' : 'Choose Feishu space';

  async function save() {
    if (!space || !selected || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        spaceId: space.spaceId, spaceName: space.name,
        parentNodeToken: selected.nodeToken, folderLabel: [...trail, selected].map((node) => node.title || node.nodeToken).join(' / '),
      });
      onClose();
    } catch (error) {
      setSaveError(formatFeishuTargetSaveError(error, isZh));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="wb-panel-card" aria-label={isZh ? '飞书项目目录' : 'Feishu project folder'}>
      <div className="wb-agent-fields">
        <div className="wb-field">
          <WorkbenchDropdown
            ariaLabel={spaceLabel}
            value={space?.spaceId ?? ''}
            disabled={saving || choices.length === 0}
            options={[
              { value: '', label: spaceLabel, disabled: true },
              ...choices.map((item) => ({ value: item.spaceId, label: item.name })),
            ]}
            onChange={(id) => {
              setSpace(choices.find((item) => item.spaceId === id) ?? null);
              setTrail([]);
              setSelected(null);
              setSaveError(null);
            }}
          />
          {!spaces.loading && !spaces.error && !spaces.next && choices.length === 0 && (
            <span className="wb-muted">{isZh ? '暂无可选择的团队知识空间。' : 'No team wiki spaces are available.'}</span>
          )}
          <PageActions page={spaces} isZh={isZh} />
        </div>
        {space && (
          <FolderOptions
            key={JSON.stringify([space.spaceId, parentToken])}
            spaceId={space.spaceId}
            parentToken={parentToken}
            selected={selected}
            disabled={saving}
            isZh={isZh}
            onSelect={(node) => { setSelected(node); setSaveError(null); }}
          />
        )}
      </div>
      {trail.length > 0 && <p className="wb-muted">{trail.map((node) => node.title || node.nodeToken).join(' / ')}</p>}
      <div className="wb-header-actions">
        {trail.length > 0 && (
          <button type="button" className="wb-btn wb-btn-sm" disabled={saving} onClick={() => { setTrail(trail.slice(0, -1)); setSelected(null); }}>
            {isZh ? '上一级' : 'Go up'}
          </button>
        )}
        {selected?.hasChild && (
          <button type="button" className="wb-btn wb-btn-sm" disabled={saving} onClick={() => { setTrail([...trail, selected]); setSelected(null); }}>
            {isZh ? '查看下一级目录' : 'Browse child folders'}
          </button>
        )}
        <button type="button" className="wb-btn-primary wb-btn-sm" disabled={!selected || saving} onClick={() => void save()}>
          {saving ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存飞书目录' : 'Save Feishu Target')}
        </button>
      </div>
      {saveError && <p className="wb-muted" role="alert">{saveError}</p>}
    </section>
  );
}
