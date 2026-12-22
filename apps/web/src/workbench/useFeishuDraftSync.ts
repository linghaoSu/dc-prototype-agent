import { useCallback, useRef, useState } from 'react';
import {
  requirementsContentSha,
  type FeishuRequirementWriteResponse,
  type FigSource,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { workspaceIdentityCacheKey } from '../collab/workspace-identity';
import { fetchRequirementFeishuDoc, writeRequirementFeishuDoc } from '../providers/feishu-workbench';
import { matchesFeishuWrite } from './requirement-draft';
import type { RequirementItem, WorkbenchNotice } from './types';

interface Receipt {
  scope: string;
  notice: string;
  write?: FeishuRequirementWriteResponse;
  source?: FigSource;
}

export function useFeishuDraftSync(
  context: WorkspaceCollabContext | null,
  zh: boolean,
  refresh: (update: (n: number) => number) => void,
  notify: (tone: WorkbenchNotice['tone'], message: string, id?: string) => void,
) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const scopeFor = useCallback((project: string, req: string) =>
    JSON.stringify([workspaceIdentityCacheKey(context), project, req]), [context]);

  const sync = useCallback(async (
    project: string, req: string, retry?: FeishuRequirementWriteResponse,
  ) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    const scope = scopeFor(project, req);
    let write = retry;
    const report = (notice: string, source?: FigSource, retryRead = false) => {
      setReceipt({ scope, notice, ...(source && { source }), ...(write && (source || retryRead) && { write }) });
      notify(source ? 'success' : 'warning', notice, 'feishu-' + scope);
      return { verified: Boolean(source), notice };
    };
    try {
      setReceipt({ scope, notice: '' });
      write ??= await writeRequirementFeishuDoc(project, req, { fromDraft: true }, context);
      if (write.conflicts.length)
        return report(zh ? '飞书文档有冲突，冲突内容已保留' : 'Conflicting Feishu content was preserved');
      if (write.partial || write.error || write.warnings.length)
        return report(zh ? '飞书同步未全部完成，请核对文档' : 'Feishu sync incomplete. Check the document.');
      setReceipt({ scope, notice: zh ? '正在回读飞书…' : 'Verifying Feishu…' });
      const read = await fetchRequirementFeishuDoc(project, req, context, AbortSignal.timeout(90_000));
      if (!matchesFeishuWrite(write, read))
        return report(zh ? '飞书回读与本次写入不一致，请先核对文档' : 'The Feishu document differs from this write. Check it before locking.', undefined, true);
      return report(zh ? `已同步并核对飞书修订 ${read.revision}` : `Synced and verified Feishu revision ${read.revision}`, {
        title: read.doc.title, markdown: read.markdown, digest: requirementsContentSha(read.markdown), source: 'feishu',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (write) return report(zh ? '飞书已接收写入，回读待核对' : 'Feishu accepted the write. Verification pending.', undefined, true);
      return report((zh ? '飞书同步失败：' : 'Feishu sync failed: ') + message);
    } finally {
      pending.current = false;
      setBusy(false);
      refresh((n) => n + 1);
    }
  }, [context, notify, refresh, scopeFor, zh]);

  function forDraft(item: RequirementItem) {
    if (!receipt || receipt.scope !== scopeFor(item.projectId, item.id)) return;
    if (receipt.write && (receipt.write.feishu.docToken !== item.feishuDocToken ||
      receipt.write.contentSha256 !== item.contentSha256)) return;
    return receipt;
  }
  return { pending, busy, sync, forDraft };
}
