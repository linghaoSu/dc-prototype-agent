import type { FeishuWikiNode, FeishuWikiSpace, FeishuWriteAllowEntry, FeishuWriteAllowlist } from '@open-design/contracts';
import { useCallback, useEffect, useState } from 'react';
import {
  addFeishuWriteAllowlistEntry,
  FeishuWorkbenchError,
  listFeishuWikiNodes,
  listFeishuWikiSpaces,
  listFeishuWriteAllowlist,
  removeFeishuWriteAllowlistEntry,
} from '../../providers/feishu-workbench';
import type { WorkbenchLocale } from '../types';
import { WorkbenchDropdown } from './WorkbenchDropdown';

export function FeishuWriteAllowlistAdmin({ locale }: { locale: WorkbenchLocale }) {
  const isZh = locale === 'zh';
  const [state, setState] = useState<'loading' | 'hidden' | 'ready' | 'error'>('loading');
  const [allowlist, setAllowlist] = useState<FeishuWriteAllowlist | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [spaces, setSpaces] = useState<FeishuWikiSpace[]>([]);
  const [spacesLoaded, setSpacesLoaded] = useState(false);
  const [selectedSpaceId, setSelectedSpaceId] = useState('');
  const [nodes, setNodes] = useState<FeishuWikiNode[]>([]);
  const [selectedNodeToken, setSelectedNodeToken] = useState('');
  const [loadingNodes, setLoadingNodes] = useState(false);

  const loadAllowlist = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await listFeishuWriteAllowlist(signal);
      if (signal?.aborted) return;
      setAllowlist(data);
      setError(null);
      setState('ready');
    } catch (cause) {
      if (signal?.aborted) return;
      if (cause instanceof FeishuWorkbenchError && (cause.status === 401 || cause.status === 403 || cause.status === 404)) {
        setState('hidden');
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
      setState('error');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadAllowlist(controller.signal);
    return () => controller.abort();
  }, [loadAllowlist]);

  useEffect(() => {
    if (state !== 'ready' || spacesLoaded) return;
    const controller = new AbortController();
    void listFeishuWikiSpaces(null, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setSpaces(res.items.filter((item) => item.spaceId !== 'my_library'));
        setSpacesLoaded(true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSpacesLoaded(true);
      });
    return () => controller.abort();
  }, [state, spacesLoaded]);

  useEffect(() => {
    if (!selectedSpaceId) {
      return;
    }
    const controller = new AbortController();
    void (async () => {
      setLoadingNodes(true);
      try {
        const res = await listFeishuWikiNodes(selectedSpaceId, null, null, controller.signal);
        if (!controller.signal.aborted) setNodes(res.items);
      } catch {
        if (!controller.signal.aborted) setNodes([]);
      } finally {
        if (!controller.signal.aborted) setLoadingNodes(false);
      }
    })();
    return () => controller.abort();
  }, [selectedSpaceId]);

  if (state === 'loading' || state === 'hidden') return null;

  const spaceNameById = new Map(spaces.map((s) => [s.spaceId, s.name]));

  async function handleAdd() {
    if (!selectedSpaceId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await addFeishuWriteAllowlistEntry({
        spaceId: selectedSpaceId,
        parentNodeToken: selectedNodeToken || null,
      });
      setAllowlist(updated);
      setSelectedNodeToken('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(entry: FeishuWriteAllowEntry) {
    if (busy || entry.source !== 'admin') return;
    setBusy(true);
    setError(null);
    try {
      const updated = await removeFeishuWriteAllowlistEntry({
        spaceId: entry.spaceId,
        parentNodeToken: entry.parentNodeToken,
      });
      setAllowlist(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wb-card" data-testid="wb-feishu-allowlist-admin">
      <div className="wb-section-head">
        <span className="wb-section-title">
          {isZh ? '管理员：飞书写入白名单' : 'Admin: Feishu Write Allow-List'}
        </span>
        <span className="wb-badge is-brand">
          {isZh ? `已放行 ${allowlist?.entries.length ?? 0} 项` : `${allowlist?.entries.length ?? 0} allowed`}
        </span>
      </div>

      <p className="wb-muted" style={{ fontSize: 12, margin: 0 }}>
        {isZh
          ? '只有加入白名单的飞书团队知识空间或目录，才允许项目设为同步目标并写入文档。'
          : 'Projects may only target and write to Feishu team wiki spaces or folders listed below.'}
      </p>

      {allowlist?.dryRunForced ? (
        <span className="wb-badge is-warning">
          {isZh ? '当前环境启用了 FEISHU_WRITE_DRY_RUN=1（仅演练不实写）' : 'FEISHU_WRITE_DRY_RUN=1 is active'}
        </span>
      ) : null}

      <div className="wb-agent-fields">
        <div className="wb-field">
          <span className="wb-field-label">{isZh ? '团队知识空间' : 'Team Wiki Space'}</span>
          <WorkbenchDropdown
            ariaLabel={isZh ? '选择要放行的飞书知识空间' : 'Choose Feishu space to allow'}
            value={selectedSpaceId}
            disabled={busy || spaces.length === 0}
            options={[
              { value: '', label: isZh ? '选择团队知识空间' : 'Select team space', disabled: true },
              ...spaces.map((s) => ({ value: s.spaceId, label: `${s.name} (${s.spaceId})` })),
            ]}
            onChange={(id) => {
              setSelectedSpaceId(id);
              setSelectedNodeToken('');
              setNodes([]);
            }}
          />
        </div>

        <div className="wb-field">
          <span className="wb-field-label">{isZh ? '限定父目录（可选，留空表示整个空间）' : 'Folder Scope (optional, empty = whole space)'}</span>
          <WorkbenchDropdown
            ariaLabel={isZh ? '选择要放行的飞书目录' : 'Choose Feishu folder scope'}
            value={selectedNodeToken}
            disabled={busy || !selectedSpaceId || loadingNodes}
            options={[
              { value: '', label: loadingNodes ? (isZh ? '读取目录中…' : 'Loading folders…') : (isZh ? '放行整个知识空间' : 'Allow entire space') },
              ...nodes.map((n) => ({ value: n.nodeToken, label: n.title || n.nodeToken })),
            ]}
            onChange={(token) => setSelectedNodeToken(token)}
          />
        </div>
      </div>

      <div className="wb-header-actions">
        <button
          type="button"
          className="wb-btn-primary wb-btn-sm"
          disabled={busy || !selectedSpaceId}
          onClick={() => void handleAdd()}
        >
          {busy ? (isZh ? '处理中…' : 'Saving…') : (isZh ? '+ 加入写入白名单' : '+ Add to Allow-List')}
        </button>
      </div>

      {error ? <p className="wb-muted" role="alert" style={{ margin: 0 }}>{error}</p> : null}

      {allowlist && allowlist.entries.length > 0 ? (
        <div className="wb-table-wrap">
          <table className="wb-table">
            <thead>
              <tr>
                <th>{isZh ? '知识空间' : 'Space'}</th>
                <th>{isZh ? '目录范围' : 'Folder Scope'}</th>
                <th>{isZh ? '来源' : 'Source'}</th>
                <th>{isZh ? '操作' : 'Action'}</th>
              </tr>
            </thead>
            <tbody>
              {allowlist.entries.map((entry) => {
                const key = `${entry.spaceId}:${entry.parentNodeToken ?? '*'}`;
                const spaceLabel = spaceNameById.get(entry.spaceId);
                return (
                  <tr key={key}>
                    <td>
                      <span style={{ fontWeight: 600 }}>{spaceLabel ?? entry.spaceId}</span>
                      {spaceLabel ? <span className="wb-muted wb-mono" style={{ marginLeft: 6, fontSize: 11 }}>{entry.spaceId}</span> : null}
                    </td>
                    <td className="wb-mono">
                      {entry.parentNodeToken ?? (isZh ? '整个知识空间' : 'Entire space')}
                    </td>
                    <td>
                      <span className="wb-badge">
                        {entry.source === 'config' ? (isZh ? '环境变量' : 'Env') : (isZh ? '管理员配置' : 'Admin')}
                      </span>
                    </td>
                    <td>
                      {entry.source === 'admin' ? (
                        <button
                          type="button"
                          className="wb-btn-ghost wb-btn-sm"
                          disabled={busy}
                          onClick={() => void handleRemove(entry)}
                        >
                          {isZh ? '移除' : 'Remove'}
                        </button>
                      ) : (
                        <span className="wb-muted" style={{ fontSize: 12 }}>
                          {isZh ? '只读' : 'Read-only'}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="wb-muted" style={{ fontSize: 12, margin: 0 }}>
          {isZh ? '当前尚未配置任何白名单目录，所有飞书写入将被拒绝。' : 'No allow-list entries yet; all Feishu writes are currently blocked.'}
        </p>
      )}
    </div>
  );
}
