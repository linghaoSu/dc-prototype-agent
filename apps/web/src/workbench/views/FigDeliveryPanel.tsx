import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { useEffect, useState } from 'react';
import type {
  FigDeliveries,
  FigDelivery,
  FigDeliverySummary,
  FigFreezeRequest,
  FigPrototype,
} from '@open-design/contracts';

interface Props {
  doc: FigPrototype;
  headers: HeadersInit;
  url: string;
  requirement: string;
  stale: boolean;
  baseline?: number;
  previewUrl: string;
  compare?: (revision: number) => void;
}

async function request<T>(
  url: string,
  headers: HeadersInit,
  signal?: AbortSignal,
  body?: FigFreezeRequest,
): Promise<T> {
  const res = await fetch(url, {
    cache: 'no-store',
    signal,
    headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error?.message || '无法读取交付。');
  return data;
}

function save(value: BlobPart, name: string, type: string) {
  const href = URL.createObjectURL(new Blob([value], { type }));
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 30000);
}

export function FigDeliveryPanel({
  doc,
  headers,
  url,
  requirement,
  stale,
  compare,
  baseline,
  previewUrl,
}: Props) {
  const [list, setList] = useState<FigDeliveries>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState<number | null>();
  const [refresh, reload] = useState(0);
  const [opened, setOpened] = useState<string>();
  const endpoint = url + '/deliveries';
  const identity = JSON.stringify(Array.from(new Headers(headers).entries()));
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    request<FigDeliveries>(endpoint, JSON.parse(identity), controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setList(items);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [endpoint, identity, refresh]);
  const digest = doc.requirement?.digest;
  const library = doc.library?.current;
  const baselines =
    list?.confirmed.filter((v) => v.digest === digest && (!baseline || v.version === baseline)) ?? [];
  const chosen = version === undefined ? (baselines[0]?.version ?? null) : version;
  const exists = list?.deliveries.find(
    (item) => item.revision === doc.revision && item.requirementVersion === chosen,
  );
  const blocked =
    (baseline && !baselines.length) ||
    doc.conflicts.length ||
    doc.requirement?.unresolved.length ||
    (stale && chosen === null);
  async function run(task: () => Promise<void>) {
    setPending(true);
    setError('');
    try {
      await task();
    } catch (err) {
      setError(err instanceof Error ? err.message : '请刷新交付记录后重试。');
    } finally {
      setPending(false);
    }
  }
  async function freeze() {
    if (!digest || !library || !list) return;
    const result = await request<FigDeliverySummary>(endpoint, headers, undefined, {
      revision: doc.revision,
      requirementDigest: digest,
      requirementVersion: chosen,
      libraryRevision: library,
    });
    setList({ ...list, deliveries: [result, ...list.deliveries.filter((item) => item.id !== result.id)] });
    setOpened(result.id);
  }
  async function exportVersion(item: FigDeliverySummary, format: 'fig' | 'json') {
    const release = await request<FigDelivery>(
      endpoint + '/' + item.id + (format === 'fig' ? '?include=fig' : ''),
      headers,
    );
    const name =
      requirement +
      '-' +
      (release.requirementVersion ? 'req' + release.requirementVersion : 'draft') +
      '-fig' +
      release.revision;
    if (format === 'fig') {
      if (!release.fileBase64) throw Error('此版本缺少 FIG。');
      save(
        Uint8Array.from(atob(release.fileBase64), (char) => char.charCodeAt(0)),
        name + '.fig',
        'application/octet-stream',
      );
    } else save(JSON.stringify(release, null, 2), name + '.json', 'application/json');
  }

  return (
    <div className="fs-delivery" aria-label="交付版本">
      <div className="fs-delivery-line">
        <strong>FIG v{doc.revision}</strong>
        <small>DCE6 · {library}</small>
      </div>
      <small title={digest}>
        {doc.source === 'confirmed' ? '已锁定需求' : doc.source === 'feishu' ? '飞书' : '本地'} · {digest?.slice(0, 12)} · {doc.handoff?.length ?? 0}{' '}
        项规格
      </small>
      {list && digest && library && (
        <>
          {baselines.length ? (
            <div className="fs-delivery-line">
              对应需求
              <WorkbenchDropdown
                ariaLabel="交付需求版本"
                size="sm"
                value={String(chosen ?? 'draft')}
                disabled={pending || !!baseline}
                onChange={(key) => setVersion(Number(key) || null)}
                options={[
                  ...baselines.map((v) => ({ value: String(v.version), label: '已确认 v' + v.version })),
                  ...(!baseline ? [{ value: 'draft', label: '工作草稿' }] : []),
                ]}
              />
            </div>
          ) : (
            <small>尚无匹配的已确认需求，交付将标记为草稿。</small>
          )}
          {blocked && !exists ? (
            <p>
              {baseline && !baselines.length
                ? '该需求版本尚未确认，请先检查版本状态。'
                : stale
                  ? '需求已有更新，请先核对差异。'
                  : '请先核对冲突图层和失效关联。'}
            </p>
          ) : (
            <button
              className="on"
              type="button"
              disabled={pending || !!exists}
              onClick={() => void run(freeze)}
            >
              {exists
                ? '本版已固定'
                : pending
                  ? '处理中…'
                  : chosen === null
                    ? '固定草稿交付'
                    : '确认交付版本'}
            </button>
          )}
        </>
      )}
      {error && (
        <div role="alert">
          {error} <button onClick={() => reload((n) => n + 1)}>重新读取</button>
        </div>
      )}
      {!list && !error && <small>读取交付版本…</small>}
      {list?.deliveries.map((item, index) => (
        <details key={item.id} open={opened ? item.id === opened : index === 0}>
          <summary>
            FIG v{item.revision} · {item.requirementVersion ? '需求 v' + item.requirementVersion : '草稿'} ·{' '}
            {item.componentCount} 项
          </summary>
          <small>
            {item.author && item.author + ' · '}
            {new Date(item.createdAt).toLocaleString()}
          </small>
          <small title={item.requirementDigest}>
            {item.source === 'confirmed' ? '已锁定需求' : item.source === 'feishu' ? '飞书' : '本地'} · {item.requirementDigest.slice(0, 12)}
          </small>
          <small>DCE6 · {item.libraryRevision}</small>
          {item.unmapped.length > 0 && <p>未映射 · {item.unmapped.join('、')}</p>}
          <div className="fs-delivery-line">
            <button
              disabled={pending}
              title={item.figSha256}
              onClick={() => void run(() => exportVersion(item, 'fig'))}
            >
              下载 FIG
            </button>
            <button
              disabled={pending}
              title={item.mappingSha256}
              onClick={() => void run(() => exportVersion(item, 'json'))}
            >
              下载交付规格
            </button>
          </div>
          <a
            href={previewUrl.replace(/figReview=\d+/, 'figReview=' + item.revision)}
            target="_blank"
            rel="noopener"
          >
            预览交付版本
          </a>
          {compare && item.revision < doc.revision && (
            <button onClick={() => compare(item.revision)}>与当前设计对比</button>
          )}
        </details>
      ))}
    </div>
  );
}
