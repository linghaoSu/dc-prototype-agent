import { useEffect, useId, useRef, useState } from 'react';
import type {
  RequirementsConfirmMode,
  RequirementsConfirmPreview,
  RequirementsConfirmResponse,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { Button } from '@open-design/components';
import { fetchRequirementFeishuDoc } from '../../providers/feishu-workbench';
import {
  confirmRequirements,
  fetchRequirementsConfirmPreview,
  fetchWorkbenchRequirementStatus,
  RequirementsRequestError,
} from '../../providers/requirements-doc';
import { readWorkbenchRequirementDraft } from '../requirement-draft';
import type { WorkbenchLocale } from '../types';
import styles from './LiveRequirementConfirm.module.css';

interface ConfirmationDocument {
  markdown: string;
  contentSha256: string | null;
  revision: number | null;
  source: 'draft' | 'feishu';
  alreadySubmitted: boolean;
  localOnly?: boolean;
}

interface LiveRequirementConfirmProps {
  projectId: string;
  reqId: string;
  workspaceContext: WorkspaceCollabContext | null;
  mode: RequirementsConfirmMode;
  note: string;
  onNoteChange?: (value: string) => void;
  locale: WorkbenchLocale;
  onConfirmed: (result: RequirementsConfirmResponse) => void;
  onClose: () => void;
}

export function LiveRequirementConfirm({ projectId, reqId, workspaceContext, mode, note, onNoteChange, locale, onConfirmed, onClose }: LiveRequirementConfirmProps) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const submission = useRef<AbortController | null>(null);
  const [retries, setRetries] = useState(0);
  const [review, setReview] = useState<{ preview: RequirementsConfirmPreview; document: ConfirmationDocument } | null>(null);
  const [includeOtherChanges, setIncludeOtherChanges] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const isZh = locale === 'zh';

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    heading.current?.focus();
    return () => {
      submission.current?.abort();
      dialog?.close();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function readDocument(): Promise<ConfirmationDocument> {
      const status = await fetchWorkbenchRequirementStatus(projectId, reqId, signal, workspaceContext);
      let document: Omit<ConfirmationDocument, 'alreadySubmitted'>;
      if (status.feishu) {
        const { markdown, contentSha256, revision, localConfirmationOnly } = await fetchRequirementFeishuDoc(projectId, reqId, workspaceContext, signal);
        document = { markdown, contentSha256, revision, source: 'feishu', ...(localConfirmationOnly ? {localOnly:true} : {}) };
      } else {
        const draft = await readWorkbenchRequirementDraft(projectId, status, signal, workspaceContext);
        document = { markdown: draft.markdown, contentSha256: status.contentSha256, revision: null, source: 'draft' };
      }
      const alreadySubmitted = status.versions.some((version) => version.contentSha256 === document.contentSha256
        && ((version.state === 'current' && version.version === status.current)
          || (version.state === 'pending' && version.version === status.pending && version.request === mode)));
      return { ...document, alreadySubmitted };
    }
    void Promise.all([fetchRequirementsConfirmPreview(projectId, workspaceContext, reqId, signal), readDocument()]).then(
      ([preview, document]) => { if (!signal.aborted) setReview({ preview, document }); },
      (failure: Error) => { if (!signal.aborted) setError(failure.message); },
    );
    return () => controller.abort();
  }, [mode, projectId, reqId, retries, workspaceContext]);

  const otherChanges = review?.preview.otherChanges ?? [];
  const alreadySubmitted = review?.document.alreadySubmitted === true;
  const canSubmit = review?.preview.permissions.canConfirm === true
    && review.preview.teamAhead === null && Boolean(review.document.contentSha256 && review.document.markdown.trim())
    && !alreadySubmitted && (otherChanges.length === 0 || includeOtherChanges);

  async function submit() {
    const expectedContentSha256 = review?.document.contentSha256;
    if (!canSubmit || !expectedContentSha256 || submission.current) return;
    const controller = new AbortController();
    submission.current = controller;
    setSubmitting(true);
    setError('');
    try {
      const result = await confirmRequirements(projectId, {
        mode, expectedContentSha256, ...(note ? { note } : {}),
        ...(includeOtherChanges ? { includeOtherChanges: true } : {}),
      }, workspaceContext, reqId, controller.signal);
      if (!controller.signal.aborted) {
        onConfirmed(result);
        onClose();
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      let message = failure instanceof Error ? failure.message : String(failure);
      if (failure instanceof RequirementsRequestError
        && ['REQ_DOC_CHANGED', 'REQ_OTHER_CHANGES', 'REQ_TEAM_AHEAD', 'REQ_DOC_ALREADY_CONFIRMED'].includes(failure.code)) {
        setReview(null);
        setIncludeOtherChanges(false);
        if (failure.code === 'REQ_DOC_CHANGED') {
          message = isZh ? '文档在预览后已更新，请重新读取并核对。' : 'The document has changed. Reload the preview and review it again.';
        }
      }
      setError(message);
    } finally {
      if (!controller.signal.aborted) {
        submission.current = null;
        setSubmitting(false);
      }
    }
  }

  const contents = (
    <section className={styles.root} aria-labelledby={headingId}>
      <h4 id={headingId} ref={heading} tabIndex={-1}>{isZh ? '确认预览' : 'Confirmation preview'}</h4>
      {!review && !error && <p role="status">{isZh ? '正在读取确认预览…' : 'Loading confirmation preview…'}</p>}
      {review && (
        <>
          {alreadySubmitted ? (
            <p role="status">{isZh ? '此文档内容已确认或提交。' : 'This document has already been confirmed or submitted.'}</p>
          ) : <>
            <p>{isZh ? `拟确认版本 v${review.preview.version}` : `Version to confirm v${review.preview.version}`}</p>
            {review.preview.replacesPending !== null && <p>{isZh
              ? `将替换待发布的 v${review.preview.replacesPending}。`
              : `This replaces pending version v${review.preview.replacesPending}.`}</p>}
          </>}
          {review.preview.teamAhead !== null && <p role="status">{isZh
            ? `请先更新到团队版本 v${review.preview.teamAhead}。`
            : `Update from team version v${review.preview.teamAhead} first.`}</p>}
          {review.document.localOnly && <p role="status">{isZh ? '仅在本地项目确认此版本。飞书原文、状态和子文档保持不变。' : 'Confirm in this local project only. The Feishu document, status and child pages will stay unchanged.'}</p>}
          {!review.preview.permissions.canConfirm && <p role="status">{isZh ? '当前无权确认需求。' : 'You do not have permission to confirm this requirement.'}</p>}
          <div>
            <strong>{review.document.source === 'feishu' ? (isZh ? '飞书文档正文' : 'Feishu document') : (isZh ? '需求草稿正文' : 'Requirement draft')}</strong>
            {review.document.revision !== null && <span> · {isZh ? `修订 ${review.document.revision}` : `Revision ${review.document.revision}`}</span>}
            {review.document.markdown.trim() ? <pre className={styles.markdown} tabIndex={0}>{review.document.markdown}</pre>
              : <p role="status">{isZh ? '文档没有可确认的内容。' : 'The document has no content to confirm.'}</p>}
          </div>
          {otherChanges.length > 0 && (
            <div>
              <strong>{isZh ? '工作线中其他待发布的文件' : 'Other unpublished files on this work line'}</strong>
              <ul>{otherChanges.map((file) => <li key={file}>{file}</li>)}</ul>
              <label>
                <input type="checkbox" checked={includeOtherChanges} disabled={submitting || alreadySubmitted}
                  onChange={(event) => setIncludeOtherChanges(event.target.checked)} />{' '}
                {isZh ? '同时发布其他变更' : 'Include these other changes'}
              </label>
            </div>
          )}
        </>
      )}
      {onNoteChange && review && !alreadySubmitted && (
        <label className="wb-field">
          <span>{isZh ? '版本说明（选填）' : 'Version note (optional)'}</span>
          <input className="wb-input" value={note} disabled={submitting} maxLength={4000}
            onChange={(event) => onNoteChange(event.target.value)} />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <div className={styles.actions}>
        {((error && !review) || alreadySubmitted) && <Button size="sm" onClick={() => {
          setError('');
          setReview(null);
          setIncludeOtherChanges(false);
          setRetries((value) => value + 1);
        }}>{isZh ? '重新读取预览' : 'Reload preview'}</Button>}
        <Button variant="primary" size="sm" disabled={submitting || !canSubmit} onClick={() => void submit()}>
          {mode === 'review' ? (isZh ? '提交评审' : 'Submit for review') : (isZh ? '提交确认' : 'Confirm version')}
        </Button>
        <Button variant="ghost" size="sm" disabled={submitting} onClick={onClose}>{isZh ? '取消' : 'Cancel'}</Button>
      </div>
    </section>
  );
  if (!onNoteChange) return contents;
  return (
    <dialog className="wb-modal wb-modal--share" aria-labelledby={headingId} ref={dialogRef}
      onCancel={(event) => { event.preventDefault(); if (!submitting) onClose(); }}>
      <div className="wb-modal-body">{contents}</div>
    </dialog>
  );
}
