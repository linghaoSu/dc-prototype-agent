import { useEffect, useId, useRef, useState } from 'react';
import type { AutomationEvolutionProposal } from '@open-design/contracts';
import { tForLanguageTag } from '../../i18n';
import { loadWorkbenchProposals, reviewWorkbenchProposal } from '../../providers/workbench-automation';
import type { WorkbenchLocale } from '../types';

const targetLabels = {
  'memory-node': 'automations.proposalTargetMemory',
  skill: 'automations.proposalTargetSkill',
  'design-system': 'automations.proposalTargetDesignSystem',
  'automation-template': 'automations.proposalTargetTemplate',
} as const;

const actionLabels = {
  create: 'automations.proposalActionCreate',
  update: 'automations.proposalActionUpdate',
  merge: 'automations.proposalActionMerge',
  move: 'automations.proposalActionMove',
  delete: 'automations.proposalActionDelete',
  promote: 'automations.proposalActionPromote',
} as const;

export function AutomationProposalReview({ locale }: { locale: WorkbenchLocale }) {
  const isZh = locale === 'zh';
  const t = tForLanguageTag(locale)!;
  const headingId = useId();
  const [proposals, setProposals] = useState<AutomationEvolutionProposal[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reviewMessage, setReviewMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const reviewing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    void loadWorkbenchProposals(controller.signal).then(
      (response) => {
        if (!controller.signal.aborted) setProposals(response.proposals);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : String(error));
      },
    ).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [revision]);

  async function review(proposal: AutomationEvolutionProposal, action: 'apply' | 'reject') {
    if (reviewing.current) return;
    reviewing.current = true;
    setBusy(true);
    setReviewMessage(null);
    try {
      const { proposal: updated } = await reviewWorkbenchProposal(proposal.id, action);
      if (updated.status !== (action === 'apply' ? 'applied' : 'rejected')) {
        throw new Error(isZh ? '服务端未确认评审结果。' : 'The server did not confirm the review.');
      }
      setProposals((current) => current.filter(({ id }) => id !== updated.id));
      const text = action === 'apply'
        ? isZh ? `已应用「${updated.title}」。` : `Applied “${updated.title}”.`
        : isZh ? `已驳回「${updated.title}」。` : `Rejected “${updated.title}”.`;
      setReviewMessage({ text, failed: false });
    } catch (error) {
      setReviewMessage({ text: error instanceof Error ? error.message : String(error), failed: true });
      setLoading(true);
      setRevision((current) => current + 1);
    } finally {
      reviewing.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={headingId} className="wb-proposal-review" aria-busy={loading || busy}>
      <h2 id={headingId} className="wb-section-title">{isZh ? '我的待评审提案' : 'My proposals for review'}</h2>
      {reviewMessage && <p className="wb-soft" role={reviewMessage.failed ? 'alert' : 'status'}>{reviewMessage.text}</p>}
      {loadError ? (
        <div role="alert">
          <p className="wb-soft">{isZh ? '提案加载失败。' : 'Could not load proposals.'} {loadError}</p>
          <button type="button" className="wb-btn wb-btn-sm" onClick={() => setRevision((current) => current + 1)}>
            {isZh ? '重新加载' : 'Reload'}
          </button>
        </div>
      ) : loading ? (
        <p role="status" className="wb-soft">{isZh ? '正在加载提案…' : 'Loading proposals…'}</p>
      ) : proposals.length === 0 ? (
        <p role="status" className="wb-soft">{isZh ? '暂无待评审提案。' : 'No proposals awaiting review.'}</p>
      ) : null}
      {proposals.length > 0 && (
        <ul className="wb-list-card wb-proposal-list">
          {proposals.map((proposal) => (
            <li className="wb-row-item wb-proposal-item" key={proposal.id}>
              <div className="wb-row-main">
                <h3 className="wb-row-title">{proposal.title}</h3>
                <div className="wb-row-meta">
                  <span>{t(targetLabels[proposal.targetKind])}</span>
                  <span>{t(actionLabels[proposal.action])}</span>
                  {proposal.targetRef && <span>{proposal.targetRef}</span>}
                </div>
                <span className="wb-soft">{proposal.summary}</span>
                {proposal.patch.diffSummary && <span className="wb-soft">{proposal.patch.diffSummary}</span>}
                {(proposal.patch.before || proposal.patch.after) && (
                  <details className="wb-proposal-preview">
                    <summary>{isZh ? '查看改动' : 'View changes'}</summary>
                    {proposal.patch.before && <><strong>{isZh ? '变更前' : 'Before'}</strong><pre>{proposal.patch.before}</pre></>}
                    {proposal.patch.after && <><strong>{isZh ? '变更后' : 'After'}</strong><pre>{proposal.patch.after}</pre></>}
                  </details>
                )}
              </div>
              <div className="wb-row-metrics">
                <button type="button" className="wb-btn wb-btn-sm" disabled={busy || loading} onClick={() => void review(proposal, 'apply')}>
                  {t('automations.apply')}
                </button>
                <button type="button" className="wb-btn-ghost wb-btn-sm" disabled={busy || loading} onClick={() => void review(proposal, 'reject')}>
                  {t('automations.reject')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
