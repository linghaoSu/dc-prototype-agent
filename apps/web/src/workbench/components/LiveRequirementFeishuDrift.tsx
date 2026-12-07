import { useEffect, useState } from 'react';
import type {
  FeishuRequirementDrift,
  FeishuRequirementDriftSection,
  FeishuRequirementSnapshotDrift,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { checkRequirementFeishuDrift, fetchRequirementFeishuDoc } from '../../providers/feishu-workbench';
import type { WorkbenchLocale } from '../types';

type Impact = { status: 'checking' } | { status: 'error' } | { status: 'ready'; pages: string[] };
type DriftCheck =
  | { status: 'checking' }
  | { status: 'error' }
  | {
    status: 'ready';
    drift: FeishuRequirementDrift;
    snapshot: FeishuRequirementSnapshotDrift | null;
    impact: Impact | null;
  };

const CHANGE_LABELS: Record<FeishuRequirementDriftSection['change'], Record<WorkbenchLocale, string>> = {
  added: { zh: '新增', en: 'Added' },
  removed: { zh: '删除', en: 'Removed' },
  changed: { zh: '修改', en: 'Edited' },
};

function summarizeSnapshot(snapshot: FeishuRequirementSnapshotDrift, isZh: boolean): string {
  const version = `v${snapshot.version}`;
  if (snapshot.missing) return isZh ? `${version} 的飞书锁定副本已丢失。` : `The locked Feishu copy of ${version} is missing.`;
  if (!snapshot.checked) return isZh ? `暂时无法核验 ${version} 的飞书锁定副本。` : `The locked Feishu copy of ${version} could not be checked.`;
  if (snapshot.drifted) return isZh ? `${version} 的飞书锁定副本已被修改。` : `The locked Feishu copy of ${version} was edited.`;
  return isZh ? `${version} 的飞书锁定副本与已确认版本一致。` : `The locked Feishu copy matches confirmed ${version}.`;
}

export function LiveRequirementFeishuDrift({ projectId, reqId, locale, workspaceContext = null }: {
  projectId: string;
  reqId: string;
  locale: WorkbenchLocale;
  workspaceContext?: WorkspaceCollabContext | null;
}) {
  const [reload, setReload] = useState(0);
  const [check, setCheck] = useState<DriftCheck>({ status: 'checking' });
  const isZh = locale === 'zh';
  const title = isZh ? '飞书文档变更' : 'Feishu document changes';

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function checkForChanges() {
      setCheck({ status: 'checking' });
      const doc = await fetchRequirementFeishuDoc(projectId, reqId, workspaceContext, signal).catch(() => null);
      if (signal.aborted) return;
      if (!doc) {
        setCheck({ status: 'error' });
        return;
      }

      const changedSectionIds = [...new Set(doc.drift.changedSections.map((section) => section.key))];
      const result = { status: 'ready', drift: doc.drift, snapshot: doc.snapshotDrift } as const;
      setCheck({ ...result, impact: changedSectionIds.length ? { status: 'checking' } : null });
      if (changedSectionIds.length === 0) return;

      const report = await checkRequirementFeishuDrift(projectId, reqId, { changedSectionIds }, workspaceContext, signal)
        .catch(() => null);
      if (!signal.aborted) {
        setCheck({ ...result, impact: report ? { status: 'ready', pages: report.affectedPages } : { status: 'error' } });
      }
    }
    void checkForChanges();
    return () => controller.abort();
  }, [projectId, reqId, reload, workspaceContext]);

  const parentMatched = check.status === 'ready' && check.drift.checked === true && !check.drift.drifted;
  const impact = check.status === 'ready' ? check.impact : null;
  const checking = check.status === 'checking' || impact?.status === 'checking';

  return (
    <section className="wb-review-card" aria-label={title} aria-busy={checking}>
      <header className="wb-review-card-head">
        <h3 className="wb-review-card-title">{title}</h3>
        <button type="button" className="wb-btn wb-btn-sm" disabled={checking} onClick={() => setReload((n) => n + 1)}>
          {isZh ? '重新核验飞书' : 'Check Feishu again'}
        </button>
      </header>
      {check.status === 'checking' && (
        <p className="wb-review-card-muted">{isZh ? '正在读取飞书文档…' : 'Reading the Feishu document…'}</p>
      )}
      {check.status === 'error' && (
        <p className="wb-review-warning-note" role="status">
          {isZh ? '暂时无法读取飞书文档。' : 'The Feishu document could not be read.'}
        </p>
      )}
      {check.status === 'ready' && (
        <>
          {check.drift.drifted ? (
            <>
              <p className="wb-review-card-muted">
                {isZh
                  ? `飞书文档与已确认的 v${check.drift.confirmedVersion} 存在差异。`
                  : `The Feishu document has changed since v${check.drift.confirmedVersion} was confirmed.`}
              </p>
              <ul className="wb-review-diff-list">
                {check.drift.changedSections.map((section) => (
                  <li key={section.key} className="wb-review-diff-item">
                    <span className={`wb-diff-kind-pill is-${section.change === 'changed' ? 'updated' : section.change}`}>
                      {CHANGE_LABELS[section.change][locale]}
                    </span>
                    <span className="wb-review-diff-title">
                      {section.heading || (isZh ? '文档开头' : 'Document opening')}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="wb-review-card-muted">
              {parentMatched
                ? (isZh ? `飞书文档与已确认的 v${check.drift.confirmedVersion} 一致。` : `The Feishu document matches confirmed v${check.drift.confirmedVersion}.`)
                : (isZh ? '当前确认版本没有可比对的飞书基线。' : 'There is no confirmed Feishu baseline to compare.')}
            </p>
          )}
          {impact?.status === 'checking' && (
            <p className="wb-review-card-muted">{isZh ? '正在检查原型引用…' : 'Checking prototype references…'}</p>
          )}
          {impact?.status === 'error' && (
            <p className="wb-review-warning-note">{isZh ? '暂时无法核对受影响的原型。' : 'Affected prototypes could not be checked.'}</p>
          )}
          {impact?.status === 'ready' && (
            <>
              <p className="wb-review-card-muted">
                {impact.pages.length > 0
                  ? (isZh ? '受影响的原型' : 'Affected prototypes')
                  : (isZh ? '已关联的原型未受影响。' : 'No linked prototypes are affected.')}
              </p>
              <ul className="wb-review-proto-list">
                {impact.pages.map((page) => <li key={page}>{page}</li>)}
              </ul>
            </>
          )}
          {check.snapshot && (
            <p className="wb-review-card-muted">{summarizeSnapshot(check.snapshot, isZh)}</p>
          )}
        </>
      )}
    </section>
  );
}
