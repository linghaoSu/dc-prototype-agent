import React, { useMemo, useState } from 'react';
import { Eye, MessageSquarePlus, Sparkles } from 'lucide-react';
import { DocumentMarkdownBody } from './DocumentMarkdownBody';
import {
  parseQuestionFormMessage,
  type ParsedQuestionItem,
} from './question-form';
import { WorkbenchDropdown } from './WorkbenchDropdown';
import { computeRequirementSectionDiff } from './turn-diff';
import type {
  AgentProviderId,
  AiChatMessage,
  AnnotationScopeFilter,
  AnnotationStatusFilter,
  ContextPanelTab,
  DraftCheckpoint,
  FeishuCommentItem,
  FeishuCommentsStatus,
  LayerPinAnnotation,
  LocalizedText,
  PrototypeUiState,
  RequirementChatSession,
  RequirementSection,
  SmartReferenceItem,
  TurnDiffSummary,
  WorkbenchLocale,
} from '../types';

export interface PendingPinDraft {
  screenId: string;
  reqId: string;
  groupName?: LocalizedText;
  screenName?: LocalizedText;
  layerLabel: LocalizedText;
  uiState: PrototypeUiState;
  xPct: number;
  yPct: number;
}

/**
 * Formats assistant messages that embed `<question-form ...>` XML markup into
 * readable plain-text questions instead of leaking raw XML tags in the compact
 * workbench chat column.
 */
export function formatWorkbenchChatText(text: string): string {
  const cleaned = text
    .replace(/<od-done\b[^>]*\/?>/gi, '')
    .replace(/<\/od-done>/gi, '');
  if (!cleaned.includes('<question-form')) return cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return cleaned
    .replace(/<question-form\b[^>]*>([\s\S]*?)<\/question-form>/gi, (_match, inner: string) => {
      const lines: string[] = [];
      const qRe = /<(?:question|q)\b([^>]*)>([\s\S]*?)<\/(?:question|q)>/gi;
      let qMatch: RegExpExecArray | null;
      let index = 1;
      while ((qMatch = qRe.exec(inner)) !== null) {
        const attrs = qMatch[1] ?? '';
        const body = qMatch[2] ?? '';
        const titleAttr = /\b(?:label|title|prompt|text)="([^"]+)"/i.exec(attrs)?.[1];
        const options = Array.from(body.matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/gi))
          .map((m) => m[1]?.replace(/<[^>]+>/g, '').trim())
          .filter(Boolean);
        const bodyText = body
          .replace(/<option\b[^>]*>[\s\S]*?<\/option>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const heading = titleAttr || bodyText;
        if (heading) {
          lines.push(`${index}. ${heading}`);
          index += 1;
        }
        if (options.length > 0) {
          lines.push(`   - ${options.join(' / ')}`);
        }
      }
      if (lines.length > 0) return lines.join('\n');
      return inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitThinkingBlocks(text: string): { thinking: string | null; body: string } {
  const thinkMatches: string[] = [];
  const withoutTags = text.replace(/<thinking\b[^>]*>([\s\S]*?)<\/thinking>/gi, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thinkMatches.push(trimmed);
    return '';
  });
  return {
    thinking: thinkMatches.length > 0 ? thinkMatches.join('\n\n') : null,
    body: withoutTags.trim(),
  };
}

function QuestionFormCard({
  questions,
  locale,
  disabled,
  onSubmit,
}: {
  questions: ParsedQuestionItem[];
  locale: WorkbenchLocale;
  disabled: boolean;
  onSubmit: (answerText: string) => void;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const q of questions) {
      if (Array.isArray(q.defaultValue)) {
        init[q.id] = q.defaultValue.filter((v): v is string => typeof v === 'string');
      } else if (typeof q.defaultValue === 'string') {
        init[q.id] = [q.defaultValue];
      } else if (q.type === 'radio' && q.options[0]) {
        init[q.id] = [q.options[0].value];
      } else {
        init[q.id] = [];
      }
    }
    return init;
  });
  const [submitted, setSubmitted] = useState(false);

  const handleChoose = (q: ParsedQuestionItem, value: string) => {
    if (submitted || disabled) return;
    setSelected((prev) => {
      if (q.type === 'radio') return { ...prev, [q.id]: [value] };
      const curr = prev[q.id] ?? [];
      return {
        ...prev,
        [q.id]: curr.includes(value) ? curr.filter((v) => v !== value) : [...curr, value],
      };
    });
  };

  const handleConfirm = () => {
    if (submitted || disabled) return;
    const parts = questions.map((q) => {
      const vals = selected[q.id] ?? [];
      const labels = vals.map((v) => q.options.find((o) => o.value === v)?.label ?? v);
      return `${q.label}：${labels.join('、')}`;
    });
    setSubmitted(true);
    onSubmit(parts.join('\n'));
  };

  return (
    <div className="wb-question-form-card" data-testid="wb-question-form-card">
      {questions.map((q) => {
        const chosen = selected[q.id] ?? [];
        return (
          <div key={q.id} className="wb-question-group">
            <div className="wb-question-label">{q.label}</div>
            <div className="wb-question-options">
              {q.options.map((opt) => {
                const isChecked = chosen.includes(opt.value);
                return (
                  <label
                    key={`${q.id}-${opt.value}`}
                    className={`wb-question-option${isChecked ? ' is-selected' : ''}`}
                  >
                    <input
                      type={q.type === 'checkbox' ? 'checkbox' : 'radio'}
                      name={`wb-qf-${q.id}`}
                      checked={isChecked}
                      disabled={submitted || disabled}
                      onChange={() => handleChoose(q, opt.value)}
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}
      <div className="wb-question-actions">
        <button
          type="button"
          className="wb-btn wb-btn-sm wb-btn-primary"
          disabled={submitted || disabled}
          onClick={handleConfirm}
        >
          {submitted
            ? locale === 'en'
              ? 'Submitted'
              : '已提交选择'
            : locale === 'en'
              ? 'Confirm & Continue'
              : '确认并继续'}
        </button>
      </div>
    </div>
  );
}

interface AnnotationReplyDraft {
  scopeKey: string;
  targetId: string;
  text: string;
}

export interface ContextPanelProps {
  locale?: WorkbenchLocale;
  activeTab: ContextPanelTab;
  onTabChange: (tab: ContextPanelTab) => void;

  /* AI Collaboration */
  projectId?: string;
  references: SmartReferenceItem[];
  onToggleReference: (refId: string) => void;
  sessions?: RequirementChatSession[];
  activeSessionId?: string;
  onSelectSession?: (sessionId: string) => void;
  onCreateSession?: () => void;
  messages: AiChatMessage[];
  checkpoints?: DraftCheckpoint[];
  currentDraftSections?: readonly RequirementSection[];
  agentProvider: AgentProviderId;
  onAgentProviderChange: (provider: AgentProviderId) => void;
  onSendMessage: (text: string, options?:{modeOverride?:'design'|'author'}) => void;
  figChat?: { compare:boolean; target:string; reference:string; selected:boolean; revision:number; busy:boolean;
    clear:()=>void; diff:()=>void; undo:(revision:number)=>Promise<void> };
  onRollback: (checkpointId: string) => void;
  onOpenSketch?: () => void;
  sketchSummary?: string | null;
  isSending?: boolean;
  liveDraft?: boolean;
  onSwitchToDraft?: () => void;
  onTriageAnnotations?: () => void;

  /* Unified Annotations & Comments */
  comments: FeishuCommentItem[];
  feishuCommentsStatus?: FeishuCommentsStatus;
  onRefreshFeishuComments?: () => void;
  pins: LayerPinAnnotation[];
  scopeFilter: AnnotationScopeFilter;
  onScopeFilterChange: (scope: AnnotationScopeFilter) => void;
  statusFilter: AnnotationStatusFilter;
  onStatusFilterChange: (status: AnnotationStatusFilter) => void;
  pinPlacementMode: boolean;
  onTogglePinPlacementMode: () => void;
  pendingPin: PendingPinDraft | null;
  annotationScopeKey?: string;
  onSavePendingPin: (body: string) => void | Promise<boolean>;
  onCancelPendingPin: () => void;
  activePinId?: string | null;
  onJumpToComment: (comment: FeishuCommentItem) => void;
  onJumpToPin: (pin: LayerPinAnnotation) => void;
  onToggleResolveComment: (commentId: string) => void;
  onReplyComment: (commentId: string, body: string) => void | Promise<boolean>;
  onToggleResolvePin: (pinId: string) => void;
  onDeletePin?: (pinId: string) => void | Promise<boolean>;
  onFixPinWithAi?: (pin: LayerPinAnnotation) => void;
  onReplyPin?: (pinId: string, body: string) => void | Promise<boolean>;
  onBatchSendToAi?: (payload: { pinIds: string[]; commentIds: string[] }) => void;
}

function tr(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function formatUiLayerSummary(uiState: PrototypeUiState, locale: WorkbenchLocale): string {
  const parts: string[] = [
    uiState.tab === 'config'
      ? locale === 'en'
        ? 'Config'
        : '需求配置'
      : locale === 'en'
        ? 'Overview'
        : '概览',
  ];
  if (uiState.openRowIndex !== null) {
    parts.push(
      locale === 'en' ? `Row #${uiState.openRowIndex + 1}` : `第 ${uiState.openRowIndex + 1} 行展开`,
    );
  }
  if (uiState.variantOpen) {
    parts.push(locale === 'en' ? 'Drawer/Dialog' : '抽屉/弹窗层');
  }
  return parts.join(' · ');
}

const AGENT_PROVIDERS: Array<{ id: AgentProviderId; label: string }> = [
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'antigravity', label: 'Antigravity' },
];

export const ContextPanel: React.FC<ContextPanelProps> = ({
  locale = 'zh',
  activeTab,
  onTabChange,
  projectId,
  references,
  onToggleReference,
  sessions = [],
  activeSessionId,
  onSelectSession,
  onCreateSession,
  messages,
  checkpoints = [],
  currentDraftSections,
  agentProvider,
  onAgentProviderChange,
  onSendMessage,
  figChat,
  onRollback,
  onOpenSketch,
  sketchSummary = null,
  isSending = false,
  liveDraft = false,
  onSwitchToDraft,
  onTriageAnnotations,
  comments,
  feishuCommentsStatus = 'ready',
  onRefreshFeishuComments,
  pins,
  scopeFilter,
  onScopeFilterChange,
  statusFilter,
  onStatusFilterChange,
  pinPlacementMode,
  onTogglePinPlacementMode,
  pendingPin,
  annotationScopeKey = '',
  onSavePendingPin,
  onCancelPendingPin,
  activePinId = null,
  onJumpToComment,
  onJumpToPin,
  onToggleResolveComment,
  onReplyComment,
  onToggleResolvePin,
  onDeletePin,
  onFixPinWithAi,
  onReplyPin,
  onBatchSendToAi,
}) => {
  const [composerText, setComposerText] = useState('');
  const [pinInput, setPinInput] = useState<{ pin: PendingPinDraft; body: string } | null>(null);
  const [pinInFlight, setPinInFlight] = useState<PendingPinDraft | null>(null);
  const [storedReply, setStoredReply] = useState<AnnotationReplyDraft | null>(null);
  const [replyInFlight, setReplyInFlight] = useState<AnnotationReplyDraft | null>(null);
  const [selectedPinIds, setSelectedPinIds] = useState<string[]>([]);
  const [selectedCommentIds, setSelectedCommentIds] = useState<string[]>([]);
  const [previewRefItem, setPreviewRefItem] = useState<SmartReferenceItem | null>(null);
  const pendingPinBody = pinInput && pinInput.pin === pendingPin ? pinInput.body : '';
  const pinPending = pinInFlight !== null && pinInFlight === pendingPin;
  const replyDraft = storedReply?.scopeKey === annotationScopeKey ? storedReply : null;
  const replyPending = replyInFlight?.scopeKey === annotationScopeKey;

  const checkpointById = useMemo(() => {
    const map = new Map<string, DraftCheckpoint>();
    for (const cp of checkpoints) {
      map.set(cp.id, cp);
    }
    return map;
  }, [checkpoints]);

  const latestCheckpointMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.role === 'assistant' && m.checkpointId) {
        return m.id;
      }
    }
    return null;
  }, [messages]);

  const openCommentsCount = useMemo(
    () => comments.filter((c) => !c.resolved).length,
    [comments],
  );
  const openPinsCount = useMemo(
    () => pins.filter((p) => !p.resolved).length,
    [pins],
  );
  const unresolvedTotal = openCommentsCount + openPinsCount;
  const commentsLoading = scopeFilter !== 'prototype' && feishuCommentsStatus === 'loading';
  const commentsUnavailable = scopeFilter !== 'prototype' && feishuCommentsStatus === 'unavailable';

  const visibleComments = useMemo(() => {
    if (scopeFilter === 'prototype') return [];
    return comments.filter((c) => (statusFilter === 'open' ? !c.resolved : true));
  }, [comments, scopeFilter, statusFilter]);

  const visiblePins = useMemo(() => {
    if (scopeFilter === 'document') return [];
    return pins.filter((p) => (statusFilter === 'open' ? !p.resolved : true));
  }, [pins, scopeFilter, statusFilter]);

  const openVisiblePins = useMemo(() => visiblePins.filter((p) => !p.resolved), [visiblePins]);
  const openVisibleComments = useMemo(
    () => visibleComments.filter((c) => !c.resolved),
    [visibleComments],
  );
  const visiblePinIdSet = useMemo(() => new Set(openVisiblePins.map((p) => p.id)), [openVisiblePins]);
  const visibleCommentIdSet = useMemo(
    () => new Set(openVisibleComments.map((c) => c.id)),
    [openVisibleComments],
  );
  const validSelectedPinIds = useMemo(
    () => selectedPinIds.filter((id) => visiblePinIdSet.has(id)),
    [selectedPinIds, visiblePinIdSet],
  );
  const validSelectedCommentIds = useMemo(
    () => selectedCommentIds.filter((id) => visibleCommentIdSet.has(id)),
    [selectedCommentIds, visibleCommentIdSet],
  );
  const totalOpenVisible = openVisiblePins.length + openVisibleComments.length;
  const totalSelected = validSelectedPinIds.length + validSelectedCommentIds.length;
  const allOpenSelected = totalOpenVisible > 0 && totalSelected === totalOpenVisible;

  const [editDocument, setEditDocument]=useState(false);
  const [undoing,setUndoing]=useState(false);
  const targetingFig=!!figChat&&(!figChat.compare||!editDocument);
  const pickPlanner=targetingFig && agentProvider!=='codex' && agentProvider!=='claude';
  const send=(value:string)=>figChat?onSendMessage(value,{modeOverride:targetingFig?'design':'author'}):onSendMessage(value);
  const handleSendComposer = () => {
    const trimmed = composerText.trim();
    if (!trimmed || isSending || onSwitchToDraft || pickPlanner || undoing || (targetingFig && figChat?.busy)) return;
    send(trimmed);
    setComposerText('');
  };

  const handleSavePinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = pendingPinBody.trim();
    if (!pendingPin || !trimmed || pinPending) return;
    const draft = pendingPin;
    setPinInFlight(draft);
    try {
      if ((await onSavePendingPin(trimmed)) !== false) {
        setPinInput((current) => current?.pin === draft ? null : current);
      }
    } catch {
      // The mutation reports the failure. Keep the text for a retry.
    } finally {
      setPinInFlight((current) => current === draft ? null : current);
    }
  };

  function toggleReply(targetId: string) {
    setStoredReply((current) => current?.scopeKey === annotationScopeKey && current.targetId === targetId
      ? null : { scopeKey: annotationScopeKey, targetId, text: '' });
  }

  function changeReplyText(text: string) {
    setStoredReply((current) => current?.scopeKey === annotationScopeKey ? { ...current, text } : current);
  }

  const handleSubmitReply = (kind: 'comment' | 'pin', id: string) => {
    if (!replyDraft || replyDraft.targetId !== `${kind}:${id}` || replyPending) return;
    const trimmed = replyDraft.text.trim();
    if (!trimmed) return;
    const clearReply = () => setStoredReply((current) => current === replyDraft ? null : current);
    const submission = kind === 'comment' ? onReplyComment(id, trimmed) : onReplyPin?.(id, trimmed);
    if (submission) {
      setReplyInFlight(replyDraft);
      void submission.then((saved) => {
        if (saved) clearReply();
      }, () => {}).finally(() => setReplyInFlight((current) => current === replyDraft ? null : current));
      return;
    }
    clearReply();
  };

  return (
    <aside className="wb-context-panel" aria-label={locale === 'en' ? 'Context Panel' : '协作与批注面板'}>
      <div className="wb-context-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'ai'}
          className={`wb-context-tab ${activeTab === 'ai' ? 'wb-context-tab--active' : ''}`}
          onClick={() => onTabChange('ai')}
        >
          {locale === 'en' ? 'AI Collaborate' : 'AI 协作'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'annotations'}
          className={`wb-context-tab ${activeTab === 'annotations' ? 'wb-context-tab--active' : ''}`}
          onClick={() => onTabChange('annotations')}
        >
          <span>{locale === 'en' ? 'Annotations & Comments' : '批注与评论'}</span>
          {unresolvedTotal > 0 && <span className="wb-badge wb-badge--count">{unresolvedTotal}</span>}
        </button>
      </div>

      {activeTab === 'ai' ? (
        <div className="wb-context-body wb-context-body--ai">
          {sessions.length > 0 && onSelectSession && onCreateSession && (
            <div className="wb-session-bar" aria-label={locale === 'en' ? 'Requirement chat sessions' : '需求会话切换'}>
              <WorkbenchDropdown
                ariaLabel={locale === 'en' ? 'Select session' : '选择会话'}
                size="sm"
                value={activeSessionId ?? sessions[0]?.id ?? ''}
                options={sessions.map((s) => ({ value: s.id, label: s.title }))}
                onChange={(val) => onSelectSession(val)}
              />
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={onCreateSession}
                title={locale === 'en' ? 'Start a new conversation for this requirement' : '为当前需求开启新会话'}
              >
                <MessageSquarePlus size={13} aria-hidden="true" />
                <span>{locale === 'en' ? 'New' : '新会话'}</span>
              </button>
            </div>
          )}

          {targetingFig && figChat && <div className="wb-smart-refs">
            <div className="wb-smart-refs-head">
              <span className="wb-smart-refs-title">DCE6 · Sketch</span>
              <span className="wb-muted">{figChat.reference}</span>
            </div>
          </div>}
          {!targetingFig && references.length > 0 && (
            <details className="wb-smart-refs" aria-label={locale === 'en' ? 'Smart Prototype References' : '智能原型参考'}>
              <summary className="wb-smart-refs-head">
                <span className="wb-smart-refs-title">
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{locale === 'en' ? 'Reference Templates' : 'AI 参考样板'}</span>
                </span>
                <span className="wb-chip wb-chip--subtle">
                  {locale === 'en'
                    ? `${references.filter((r) => r.selected).length}/${references.length} selected`
                    : `已选 ${references.filter((r) => r.selected).length}/${references.length}`}
                </span>
              </summary>
              <p className="wb-smart-refs-hint">
                {locale === 'en'
                  ? 'Selected templates are attached as visual context when AI generates or edits prototypes below.'
                  : '勾选后将作为下方 AI 对话生成或修改原型时的参考样板上下文。'}
              </p>
              <div className="wb-smart-refs-list">
                {references.map((item) => (
                  <div
                    key={item.id}
                    className={`wb-smart-ref-card ${item.selected ? 'wb-smart-ref-card--selected' : ''}`}
                  >
                    <button
                      type="button"
                      aria-pressed={item.selected}
                      className="wb-smart-ref-select-btn"
                      onClick={() => onToggleReference(item.id)}
                    >
                      <div className="wb-smart-ref-top">
                        <span className="wb-smart-ref-check" aria-hidden="true">
                          {item.selected ? '✓' : '+'}
                        </span>
                        <span className="wb-smart-ref-name">{tr(item.title, locale)}</span>
                        <span className="wb-chip wb-chip--subtle">
                          {item.kind === 'template'
                            ? locale === 'en'
                              ? 'Template'
                              : '标准模板'
                            : locale === 'en'
                              ? 'Similar'
                              : '相似页面'}
                        </span>
                      </div>
                      <p className="wb-smart-ref-reason">{tr(item.matchReason, locale)}</p>
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm wb-smart-ref-preview-btn"
                      onClick={() => setPreviewRefItem(item)}
                      aria-label={locale === 'en' ? `Preview ${tr(item.title, locale)}` : `预览 ${tr(item.title, locale)}`}
                    >
                      <Eye size={12} aria-hidden="true" />
                      <span>{locale === 'en' ? 'Preview' : '预览'}</span>
                    </button>
                  </div>
                ))}
              </div>
            </details>
          )}

          {previewRefItem && (
            <div className="wb-ref-preview-card" role="dialog" aria-label={tr(previewRefItem.title, locale)}>
              <div className="wb-ref-preview-head">
                <strong>{tr(previewRefItem.title, locale)}</strong>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() => setPreviewRefItem(null)}
                >
                  ×
                </button>
              </div>
              {previewRefItem.kind !== 'template' && projectId && previewRefItem.title.en.endsWith('.html') ? (
                <div className="wb-ref-preview-img-wrap">
                  <img
                    src={`/api/projects/${encodeURIComponent(projectId)}/prototype-thumbnail?file=${encodeURIComponent(previewRefItem.title.en)}`}
                    alt={tr(previewRefItem.title, locale)}
                    className="wb-ref-preview-img"
                  />
                </div>
              ) : (
                <div className="wb-ref-preview-wireframe">
                  <div className="wb-ref-wf-bar" />
                  <div className="wb-ref-wf-grid">
                    <div className="wb-ref-wf-main" />
                    <div className="wb-ref-wf-side" />
                  </div>
                </div>
              )}
              <p className="wb-smart-refs-hint">{tr(previewRefItem.matchReason, locale)}</p>
              <div className="wb-ref-preview-foot">
                <button
                  type="button"
                  className={`wb-btn wb-btn-sm ${previewRefItem.selected ? '' : 'wb-btn-primary'}`}
                  onClick={() => {
                    onToggleReference(previewRefItem.id);
                    setPreviewRefItem((curr) => (curr ? { ...curr, selected: !curr.selected } : null));
                  }}
                >
                  {previewRefItem.selected
                    ? locale === 'en'
                      ? 'Unselect Reference'
                      : '取消勾选参考'
                    : locale === 'en'
                      ? 'Use as Reference'
                      : '勾选为 AI 参考'}
                </button>
              </div>
            </div>
          )}

          {unresolvedTotal > 0 && onTriageAnnotations && (
            <div className="wb-triage-bar">
              <span className="wb-triage-summary">
                {locale === 'en'
                  ? `${openCommentsCount} comments · ${openPinsCount} pins open`
                  : `${openCommentsCount} 条待解决评论 · ${openPinsCount} 个待处理标点`}
              </span>
              <button
                type="button"
                className="wb-btn wb-btn--secondary wb-btn--sm"
                onClick={onTriageAnnotations}
              >
                {locale === 'en'
                  ? 'AI Triage Open Comments & Pins'
                  : 'AI 整理并消化可自动处理的评论/标点'}
              </button>
            </div>
          )}

          <div className="wb-chat-timeline" role="log" aria-live="polite">
            {messages.length === 0 ? (
              <div className="wb-empty-state wb-empty-state--compact">
                <p className="wb-empty-title">
                  {targetingFig ? (locale==='en'?'Edit the interactive FIG':'修改交互原型 FIG') : liveDraft
                    ? (locale === 'en' ? 'Work on the project draft' : '对话协作修改项目草稿')
                    : (locale === 'en' ? 'Iterate directly on Feishu draft & prototype' : '直接对话修改飞书草稿并同步原型')}
                </p>
                <p className="wb-empty-desc">
                  {targetingFig ? (locale==='en'?'Describe an edit or select an instance using Locate. Edits create a FIG revision.':'可直接描述改动，也能用「定位」选中组件。每次修改会保存一个 FIG 版本。') : liveDraft
                    ? (locale === 'en' ? 'A checkpoint is saved before the agent runs.' : '代理执行前会保存草稿检查点。')
                    : (locale === 'en' ? 'Every turn writes directly to draft with an automatic checkpoint rollback.'
                      : '每轮对话自动写入飞书草稿并同步原型，支持随时一键回滚检查点。')}
                </p>
              </div>
            ) : (
              messages.map((msg) => {
                const cp = msg.checkpointId ? checkpointById.get(msg.checkpointId) : undefined;
                const isRolledBack = Boolean(cp?.rolledBack);
                const effectiveTurnDiff: TurnDiffSummary | null =
                  msg.turnDiff ??
                  (msg.id === latestCheckpointMessageId &&
                  cp &&
                  !isRolledBack &&
                  cp.sections.length > 0 &&
                  currentDraftSections
                    ? computeRequirementSectionDiff(cp.sections, currentDraftSections, locale)
                    : null);
                const effectiveChangeSummary =
                  msg.changeSummary ??
                  (effectiveTurnDiff && effectiveTurnDiff.sections.length > 0
                    ? {
                        added: effectiveTurnDiff.added,
                        updated: effectiveTurnDiff.updated,
                        removed: effectiveTurnDiff.removed,
                        targetVersion: 'draft' as const,
                      }
                    : undefined);
                const hasReceipt =
                  msg.role === 'assistant' &&
                  Boolean(msg.checkpointId || effectiveChangeSummary || msg.prototypeSynced || msg.feishuReceipt);

                return (
                  <article
                    key={msg.id}
                    className={`wb-chat-msg wb-chat-msg--${msg.role}`}
                  >
                    <header className="wb-chat-msg-meta">
                      <span className="wb-chat-msg-author">{msg.author}</span>
                      <time className="wb-chat-msg-time">{msg.createdAt}</time>
                    </header>

                    {msg.role === 'assistant' ? (() => {
                      const rawWithoutOdDone = msg.text
                        .replace(/<od-done\b[^>]*\/?>/gi, '')
                        .replace(/<\/od-done>/gi, '');
                      const parsedForm = parseQuestionFormMessage(rawWithoutOdDone);
                      const cleaned = formatWorkbenchChatText(msg.text);
                      const split = splitThinkingBlocks(parsedForm ? parsedForm.beforeText : cleaned);
                      const thinkingText = msg.thinking || split.thinking;
                      const steps = msg.agentSteps ?? [];
                      const body = (split.body || (!parsedForm && cleaned)) && (
                        <div className="wb-chat-msg-text">
                          <DocumentMarkdownBody content={split.body || cleaned} sectionId={`chat-${msg.id}`} />
                        </div>
                      );
                      return (
                        <>
                          {thinkingText && (
                            <details className="wb-agent-fold">
                              <summary className="wb-agent-fold-summary">
                                {locale === 'en' ? 'Thinking process' : '思考过程'}
                              </summary>
                              <div className="wb-agent-fold-body">{thinkingText}</div>
                            </details>
                          )}
                          {steps.length > 0 && (
                            <details className="wb-agent-fold">
                              <summary className="wb-agent-fold-summary">
                                {locale === 'en'
                                  ? `Execution steps · ${steps.length}`
                                  : `执行记录 · ${steps.length} 步`}
                              </summary>
                              <div className="wb-agent-tool-list">
                                {steps.map((step) => (
                                  <div key={step.id} className={`wb-agent-tool-row is-${step.status}`}>
                                    <span className="wb-agent-tool-verb">{step.verb}</span>
                                    <code className="wb-agent-tool-target">{step.target}</code>
                                    {typeof step.durationMs === 'number' && (
                                      <span className="wb-agent-tool-dur">
                                        {(step.durationMs / 1000).toFixed(1)}s
                                      </span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}
                          {body && msg.feishuReceipt && !parsedForm && /飞书|feishu/i.test(cleaned)
                            ? <details><summary>{locale === 'en' ? 'Discussion before sync' : '同步前的研讨记录'}</summary>{body}</details>
                            : body}
                          {parsedForm && (
                            <QuestionFormCard
                              questions={parsedForm.questions}
                              locale={locale}
                              disabled={Boolean(isSending || onSwitchToDraft)}
                              onSubmit={send}
                            />
                          )}
                          {parsedForm?.afterText && (
                            <div className="wb-chat-msg-text">
                              <DocumentMarkdownBody
                                content={parsedForm.afterText}
                                sectionId={`chat-after-${msg.id}`}
                              />
                            </div>
                          )}
                        </>
                      );
                    })() : (
                      <p className="wb-chat-msg-text">{msg.text}</p>
                    )}

                    {figChat && msg.figRevision && msg.figRevision>1 && figChat.revision===msg.figRevision && !onSwitchToDraft && (
                      <div className="wb-fig-chat-actions" data-fig-revision={msg.figRevision}>
                        <button type="button" className="wb-btn wb-btn--xs" onClick={figChat.diff}>
                          {locale==='en'?'View FIG changes':'查看 FIG 变更'}
                        </button>
                        <button type="button" className="wb-btn wb-btn--xs" disabled={isSending||undoing}
                          onClick={()=>{setUndoing(true);void figChat.undo(msg.figRevision!).finally(()=>setUndoing(false))}}>
                          {locale==='en'?'Undo this edit':'撤回本轮修改'}
                        </button>
                      </div>
                    )}
                    {hasReceipt && (
                      <div className="wb-exec-receipt" data-checkpoint-id={msg.checkpointId}>
                        <div className="wb-exec-receipt-info">
                          <span className="wb-exec-receipt-status">
                            {msg.feishuReceipt ?? (msg.feishuSynced === false
                              ? locale === 'en'
                                ? 'Saved to local draft (Feishu not synced)'
                                : '仅更新本地草稿（未同步飞书）'
                              : msg.prototypeSynced === false
                                ? locale === 'en'
                                  ? 'Written to Feishu draft'
                                  : '直接写入飞书草稿'
                                : locale === 'en'
                                  ? 'Written to Feishu draft & prototype synced'
                                  : '直接写入飞书草稿并同步原型')}
                          </span>
                          {effectiveChangeSummary && (
                            <span className="wb-exec-receipt-diff">
                              +{effectiveChangeSummary.added} / ~{effectiveChangeSummary.updated}
                              {effectiveChangeSummary.removed > 0
                                ? ` / -${effectiveChangeSummary.removed}`
                                : ''}
                            </span>
                          )}
                          <span className="wb-exec-receipt-cp">
                            {locale === 'en' ? 'Checkpoint ready' : '一键回滚至检查点'}
                          </span>
                        </div>
                        {msg.checkpointId && (
                          <button
                            type="button"
                            className="wb-btn wb-btn--ghost wb-btn--xs wb-rollback-btn"
                            disabled={isRolledBack}
                            onClick={() => onRollback(msg.checkpointId!)}
                          >
                            {isRolledBack
                              ? locale === 'en'
                                ? 'Rolled back'
                                : '已回滚'
                              : locale === 'en'
                                ? 'Rollback turn'
                                : '回滚此轮'}
                          </button>
                        )}
                        {effectiveTurnDiff && effectiveTurnDiff.sections.length > 0 && (
                          <details className="wb-turn-diff">
                            <summary className="wb-turn-diff-summary">
                              {locale === 'en'
                                ? `View turn diff (${effectiveTurnDiff.sections.length} section${effectiveTurnDiff.sections.length === 1 ? '' : 's'})`
                                : `查看本轮 Diff（${effectiveTurnDiff.sections.length} 个章节变动）`}
                            </summary>
                            <div className="wb-turn-diff-body">
                              {effectiveTurnDiff.sections.map((sec) => (
                                <div key={`${msg.id}-diff-${sec.sectionId}`} className="wb-turn-diff-section">
                                  <div className="wb-turn-diff-section-head">
                                    <span className={`wb-diff-pill wb-diff-pill--${sec.status}`}>
                                      {sec.status === 'added'
                                        ? locale === 'en'
                                          ? 'Added'
                                          : '新增'
                                        : sec.status === 'removed'
                                          ? locale === 'en'
                                            ? 'Removed'
                                            : '删除'
                                          : locale === 'en'
                                            ? 'Updated'
                                            : '修改'}
                                    </span>
                                    <span className="wb-turn-diff-section-title">{sec.title}</span>
                                  </div>
                                  {sec.lines.length > 0 && (
                                    <div className="wb-turn-diff-lines">
                                      {sec.lines.map((line, idx) => (
                                        <div
                                          key={`${sec.sectionId}-dl-${idx}`}
                                          className={`wb-turn-diff-line wb-turn-diff-line--${line.kind}`}
                                        >
                                          <span className="wb-turn-diff-sign" aria-hidden="true">
                                            {line.kind === 'add' ? '+' : '-'}
                                          </span>
                                          <span className="wb-turn-diff-text">{line.text}</span>
                                        </div>
                                      ))}
                                      {sec.truncatedLines ? (
                                        <div className="wb-turn-diff-more">
                                          {locale === 'en'
                                            ? `... and ${sec.truncatedLines} more lines`
                                            : `… 另有 ${sec.truncatedLines} 行变更`}
                                        </div>
                                      ) : null}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </details>
                        )}
                      </div>
                    )}

                    {msg.implicitMemoryNote && (
                      <div className="wb-memory-pill">
                        <span className="wb-memory-pill-tag">
                          {locale === 'en' ? 'Memory' : '隐式记忆'}
                        </span>
                        <span>{msg.implicitMemoryNote}</span>
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>

          {onSwitchToDraft ? (
            <footer className="wb-composer">
              <p className="wb-muted">{locale === 'en'
                ? 'AI changes apply to the current draft.'
                : 'AI 修改应在当前草稿中进行。'}</p>
              <button type="button" className="wb-btn" onClick={onSwitchToDraft}>
                {locale === 'en' ? 'Open current draft' : '打开当前草稿'}
              </button>
            </footer>
          ) : <footer className="wb-composer">
            {figChat && (
              <div className="wb-fig-chat-target">
                <div className="wb-provider-select" role="group" aria-label={locale==='en'?'Edit target':'修改对象'}>
                  <button type="button" aria-pressed={targetingFig} disabled={isSending} onClick={()=>setEditDocument(false)}>
                    {locale==='en'?'Prototype':'原型'} FIG{figChat.revision?' v'+figChat.revision:''}
                  </button>
                  {figChat.compare && <button type="button" aria-pressed={!targetingFig} disabled={isSending} onClick={()=>setEditDocument(true)}>
                    {locale==='en'?'Requirement':'文档'}
                  </button>}
                </div>
                {targetingFig && <span title={figChat.target}>{figChat.target}</span>}
                {targetingFig && figChat.selected && <button type="button" className="wb-btn wb-btn--xs" onClick={figChat.clear}
                  aria-label={locale==='en'?'Clear instance selection':'取消选中组件'}>×</button>}
              </div>
            )}
            <div className="wb-composer-toolbar">
              <div className="wb-provider-select" role="group" aria-label={locale === 'en' ? 'Agent Provider' : '选择协作模型'}>
                {AGENT_PROVIDERS.filter(p=>!targetingFig||p.id==='codex'||p.id==='claude').map((provider) => (
                  <button
                    key={provider.id}
                    type="button"
                    aria-pressed={agentProvider === provider.id}
                    className={`wb-chip-btn ${
                      agentProvider === provider.id ? 'wb-chip-btn--active' : ''
                    }`}
                    onClick={() => onAgentProviderChange(provider.id)}
                  >
                    {provider.label}
                  </button>
                ))}
              </div>

              {!targetingFig && onOpenSketch && (
                <button
                  type="button"
                  className="wb-btn wb-btn--ghost wb-btn--xs"
                  onClick={onOpenSketch}
                >
                  {locale === 'en' ? 'Attach Sketch' : '草图'}
                </button>
              )}
            </div>

            {!targetingFig && sketchSummary && (
              <div className="wb-composer-attachment">
                <span>{sketchSummary}</span>
              </div>
            )}

            {pickPlanner && <span className="wb-muted">{locale==='en'?'Choose Codex or Claude for read-only FIG planning.':'请选择 Codex 或 Claude 生成 FIG 修改方案。'}</span>}
            <div className="wb-composer-input-row">
              <textarea
                className="wb-textarea wb-composer-textarea"
                rows={3}
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={(e) => {
                  if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    handleSendComposer();
                  }
                }}
                placeholder={
                  targetingFig ? (locale==='en'?'Generate the prototype or edit this FIG…':'按需求生成原型，或描述当前 FIG 的修改…') : liveDraft
                    ? (locale === 'en' ? 'Describe requirement or prototype changes…' : '输入需求或原型修改指令…')
                    : (locale === 'en' ? 'Describe requirement or prototype changes (auto-writes to draft)…'
                      : '输入需求或原型修改指令（直接写入草稿并同步原型，无需手动确认）…')
                }
              />
              <button
                type="button"
                className="wb-btn wb-btn--primary wb-composer-send"
                disabled={!composerText.trim() || isSending || pickPlanner || undoing || (targetingFig && figChat?.busy)}
                aria-keyshortcuts="Control+Enter Meta+Enter"
                onClick={handleSendComposer}
              >
                {isSending
                  ? locale === 'en'
                    ? 'Syncing…'
                    : '同步中…'
                  : locale === 'en'
                    ? 'Send'
                    : '发送'}
              </button>
            </div>
          </footer>}
        </div>
      ) : (
        <div className="wb-context-body wb-context-body--annotations">
          <div className="wb-annotations-controls">
            <button
              type="button"
              aria-pressed={pinPlacementMode}
              className={`wb-btn wb-btn--sm ${
                pinPlacementMode ? 'wb-btn--primary' : 'wb-btn--secondary'
              }`}
              onClick={onTogglePinPlacementMode}
            >
              {pinPlacementMode
                ? locale === 'en'
                  ? 'Placing Pin… (Click to Exit)'
                  : '在画布标记中（点击退出）'
                : locale === 'en'
                  ? 'Pin on Canvas'
                  : '在画布标记'}
            </button>

            <div className="wb-filter-group">
              <div className="wb-segmented" role="group" aria-label={locale === 'en' ? 'Scope Filter' : '来源筛选'}>
                {(
                  [
                    { id: 'all', zh: '全部', en: 'All' },
                    { id: 'document', zh: '文档评论', en: 'Doc' },
                    { id: 'prototype', zh: '原型标点', en: 'Pins' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={scopeFilter === item.id}
                    className={`wb-seg-btn ${scopeFilter === item.id ? 'wb-seg-btn--active' : ''}`}
                    onClick={() => onScopeFilterChange(item.id)}
                  >
                    {locale === 'en' ? item.en : item.zh}
                  </button>
                ))}
              </div>

              <div className="wb-segmented" role="group" aria-label={locale === 'en' ? 'Status Filter' : '状态筛选'}>
                {(
                  [
                    { id: 'open', zh: '待解决', en: 'Open' },
                    { id: 'all', zh: '全部', en: 'All' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={statusFilter === item.id}
                    className={`wb-seg-btn ${statusFilter === item.id ? 'wb-seg-btn--active' : ''}`}
                    onClick={() => onStatusFilterChange(item.id)}
                  >
                    {locale === 'en' ? item.en : item.zh}
                  </button>
                ))}
              </div>
            </div>

            {onBatchSendToAi && totalOpenVisible > 0 && (
              <div className="wb-batch-ai-bar" data-testid="wb-batch-ai-bar">
                <button
                  type="button"
                  className="wb-btn wb-btn--ghost wb-btn--xs"
                  onClick={() => {
                    if (allOpenSelected) {
                      setSelectedPinIds([]);
                      setSelectedCommentIds([]);
                    } else {
                      setSelectedPinIds(openVisiblePins.map((p) => p.id));
                      setSelectedCommentIds(openVisibleComments.map((c) => c.id));
                    }
                  }}
                >
                  {allOpenSelected
                    ? locale === 'en'
                      ? 'Clear'
                      : '取消全选'
                    : locale === 'en'
                      ? `Select All (${totalOpenVisible})`
                      : `全选待处理 (${totalOpenVisible})`}
                </button>
                <button
                  type="button"
                  className="wb-btn wb-btn--primary wb-btn--xs"
                  onClick={() => {
                    const pinIds =
                      totalSelected > 0 ? validSelectedPinIds : openVisiblePins.map((p) => p.id);
                    const commentIds =
                      totalSelected > 0
                        ? validSelectedCommentIds
                        : openVisibleComments.map((c) => c.id);
                    if (pinIds.length + commentIds.length === 0) return;
                    onBatchSendToAi({ pinIds, commentIds });
                    setSelectedPinIds([]);
                    setSelectedCommentIds([]);
                  }}
                >
                  {totalSelected > 0
                    ? locale === 'en'
                      ? `Send Selected to AI (${totalSelected})`
                      : `批量发送到 AI (${totalSelected})`
                    : locale === 'en'
                      ? `Send All to AI (${totalOpenVisible})`
                      : `全部疑问发给 AI (${totalOpenVisible})`}
                </button>
              </div>
            )}
          </div>

          {pendingPin && (
            <form className="wb-pending-pin-card" onSubmit={(event) => void handleSavePinSubmit(event)}>
              <div className="wb-pending-pin-head">
                <span className="wb-pending-pin-path">
                  {pendingPin.groupName ? `${tr(pendingPin.groupName, locale)} · ` : ''}
                  {pendingPin.screenName ? `${tr(pendingPin.screenName, locale)} · ` : ''}
                  {tr(pendingPin.layerLabel, locale)}
                </span>
                <code className="wb-code-tag">{pendingPin.reqId}</code>
              </div>
              <div className="wb-pending-pin-meta">
                <span>{formatUiLayerSummary(pendingPin.uiState, locale)}</span>
                <span>
                  ({pendingPin.xPct.toFixed(0)}%, {pendingPin.yPct.toFixed(0)}%)
                </span>
              </div>
              <textarea
                className="wb-textarea"
                rows={3}
                value={pendingPinBody}
                disabled={pinPending}
                onChange={(e) => setPinInput({ pin: pendingPin, body: e.target.value })}
                placeholder={
                  locale === 'en'
                    ? 'Write pin feedback for this prototype layer…'
                    : '输入针对该原型层级的修改批注…'
                }
              />
              <div className="wb-pending-pin-actions">
                <button
                  type="button"
                  className="wb-btn wb-btn--ghost wb-btn--xs"
                  disabled={pinPending}
                  onClick={() => {
                    setPinInput(null);
                    onCancelPendingPin();
                  }}
                >
                  {locale === 'en' ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  className="wb-btn wb-btn--primary wb-btn--xs"
                  disabled={pinPending || !pendingPinBody.trim()}
                >
                  {locale === 'en' ? 'Save Pin' : '保存标点'}
                </button>
              </div>
            </form>
          )}

          <div className="wb-annotations-feed">
            {commentsLoading && (
              <p role="status" className="wb-review-card-muted">
                {locale === 'en' ? 'Reading Feishu comments…' : '正在读取飞书评论…'}
              </p>
            )}
            {commentsUnavailable && (
              <div className="wb-review-comments-body">
                <p role="status" className="wb-review-card-muted">
                  {locale === 'en' ? 'Feishu comments could not be read.' : '暂时无法读取飞书评论。'}
                </p>
                {onRefreshFeishuComments && (
                  <button type="button" className="wb-review-jump-btn" onClick={onRefreshFeishuComments}>
                    {locale === 'en' ? 'Reload Feishu comments' : '重新读取飞书评论'}
                  </button>
                )}
              </div>
            )}
            {visiblePins.length === 0 && visibleComments.length === 0 ? !commentsLoading && !commentsUnavailable && (
              <div className="wb-empty-state wb-empty-state--compact">
                <p className="wb-empty-title">
                  {locale === 'en' ? 'No matching comments or pins' : '暂无匹配的评论或原型标点'}
                </p>
                <p className="wb-empty-desc">
                  {locale === 'en'
                    ? 'Toggle "Pin on Canvas" to annotate any prototype layer.'
                    : '点击上方「在画布标记」，即可在任意原型层级放置可追溯标点。'}
                </p>
              </div>
            ) : (
              <>
                {visiblePins.map((pin) => {
                  const isActive = pin.id === activePinId;
                  const replyKey = `pin:${pin.id}`;
                  const isReplying = replyDraft?.targetId === replyKey;
                  return (
                    <article
                      key={pin.id}
                      className={`wb-annotation-card wb-annotation-card--pin ${
                        isActive ? 'wb-annotation-card--active' : ''
                      } ${pin.resolved ? 'wb-annotation-card--resolved' : ''}`}
                      onClick={() => onJumpToPin(pin)}
                    >
                      <header className="wb-annotation-card-head">
                        {onBatchSendToAi && !pin.resolved && (
                          <input
                            type="checkbox"
                            className="wb-batch-checkbox"
                            aria-label={
                              locale === 'en'
                                ? `Select pin #${pin.pinNumber}`
                                : `选中标点 #${pin.pinNumber}`
                            }
                            checked={validSelectedPinIds.includes(pin.id)}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              e.stopPropagation();
                              setSelectedPinIds((prev) =>
                                e.target.checked
                                  ? prev.includes(pin.id)
                                    ? prev
                                    : [...prev, pin.id]
                                  : prev.filter((id) => id !== pin.id),
                              );
                            }}
                          />
                        )}
                        <span className="wb-pin-badge">#{pin.pinNumber}</span>
                        <span className="wb-annotation-path">
                          {tr(pin.groupName, locale)} · {tr(pin.screenName, locale)} ·{' '}
                          {tr(pin.layerLabel, locale)}
                        </span>
                        <code className="wb-code-tag">{pin.reqId}</code>
                      </header>

                      <div className="wb-annotation-layer-meta">
                        <span className="wb-chip wb-chip--subtle">
                          {formatUiLayerSummary(pin.uiState, locale)}
                        </span>
                        <span className="wb-annotation-author">
                          {pin.author} · {pin.createdAt}
                        </span>
                      </div>

                      <p className="wb-annotation-body">{pin.body}</p>
                      {pin.replies?.map((reply) => (
                        <div key={reply.id} className="wb-annotation-layer-meta">
                          <span className="wb-annotation-author">{reply.author}</span>
                          <p className="wb-annotation-body">{reply.body}</p>
                        </div>
                      ))}

                      <div
                        className="wb-annotation-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="wb-btn wb-btn--ghost wb-btn--xs"
                          onClick={() => onToggleResolvePin(pin.id)}
                        >
                          {pin.resolved
                            ? locale === 'en'
                              ? 'Reopen'
                              : '重新打开'
                            : locale === 'en'
                              ? 'Resolve'
                              : '标记已解决'}
                        </button>
                        {onReplyPin && (
                          <button
                            type="button"
                            className="wb-btn wb-btn--ghost wb-btn--xs"
                            disabled={replyPending}
                            onClick={() => toggleReply(replyKey)}
                          >
                            {locale === 'en' ? 'Reply' : '回复'}
                          </button>
                        )}
                        {onFixPinWithAi && (
                          <button
                            type="button"
                            className="wb-btn wb-btn--xs wb-btn-brand"
                            onClick={() => onFixPinWithAi(pin)}
                          >
                            {locale === 'en' ? '✨ Fix with AI' : '✨ 让 AI 按此修改'}
                          </button>
                        )}
                        {onDeletePin && (
                          <button
                            type="button"
                            className="wb-btn wb-btn--ghost wb-btn--xs"
                            onClick={() => void onDeletePin(pin.id)}
                          >
                            {locale === 'en' ? 'Delete' : '删除'}
                          </button>
                        )}
                      </div>

                      {isReplying && onReplyPin && (
                        <div
                          className="wb-inline-reply"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="text"
                            className="wb-input wb-input--sm"
                            value={replyDraft?.text ?? ''}
                            disabled={replyPending}
                            onChange={(e) => changeReplyText(e.target.value)}
                            placeholder={locale === 'en' ? 'Write a reply…' : '输入回复内容…'}
                          />
                          <button
                            type="button"
                            className="wb-btn wb-btn--primary wb-btn--xs"
                            disabled={replyPending || !replyDraft?.text.trim()}
                            onClick={() => handleSubmitReply('pin', pin.id)}
                          >
                            {locale === 'en' ? 'Send' : '发送'}
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}

                {visibleComments.map((comment) => {
                  const replyKey = `comment:${comment.id}`;
                  const isReplying = replyDraft?.targetId === replyKey;
                  return (
                    <article
                      key={comment.id}
                      className={`wb-annotation-card wb-annotation-card--doc ${
                        comment.resolved ? 'wb-annotation-card--resolved' : ''
                      }`}
                      onClick={() => onJumpToComment(comment)}
                    >
                      <header className="wb-annotation-card-head">
                        {onBatchSendToAi && !comment.resolved && (
                          <input
                            type="checkbox"
                            className="wb-batch-checkbox"
                            aria-label={
                              locale === 'en'
                                ? `Select comment by ${comment.author}`
                                : `选中 ${comment.author} 的评论`
                            }
                            checked={validSelectedCommentIds.includes(comment.id)}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              e.stopPropagation();
                              setSelectedCommentIds((prev) =>
                                e.target.checked
                                  ? prev.includes(comment.id)
                                    ? prev
                                    : [...prev, comment.id]
                                  : prev.filter((id) => id !== comment.id),
                              );
                            }}
                          />
                        )}
                        <span className="wb-chip wb-chip--doc">
                          {locale === 'en' ? 'Feishu Doc' : '飞书文档评论'}
                        </span>
                        <span className="wb-annotation-path">
                          {comment.sectionTitle
                            ? tr(comment.sectionTitle, locale)
                            : comment.reqId}
                        </span>
                        <code className="wb-code-tag">{comment.reqId}</code>
                      </header>

                      {comment.quote && (
                        <blockquote className="wb-annotation-quote">{comment.quote}</blockquote>
                      )}

                      <p className="wb-annotation-body">{comment.body}</p>

                      <div className="wb-annotation-layer-meta">
                        <span className="wb-annotation-author">
                          {comment.author} · {comment.createdAt}
                        </span>
                      </div>

                      {comment.replies.length > 0 && (
                        <div className="wb-annotation-replies">
                          {comment.replies.map((reply) => (
                            <div key={reply.id} className="wb-annotation-reply">
                              <strong>{reply.author}</strong>
                              <span>{reply.body}</span>
                              <time>{reply.createdAt}</time>
                            </div>
                          ))}
                        </div>
                      )}

                      <div
                        className="wb-annotation-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="wb-btn wb-btn--ghost wb-btn--xs"
                          onClick={() => onToggleResolveComment(comment.id)}
                        >
                          {comment.resolved
                            ? locale === 'en'
                              ? 'Reopen'
                              : '重新打开'
                            : locale === 'en'
                              ? 'Resolve'
                              : '标记已解决'}
                        </button>
                        <button
                          type="button"
                          className="wb-btn wb-btn--ghost wb-btn--xs"
                          disabled={replyPending}
                          onClick={() => toggleReply(replyKey)}
                        >
                          {locale === 'en' ? 'Reply' : '回复'}
                        </button>
                      </div>

                      {isReplying && (
                        <div
                          className="wb-inline-reply"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="text"
                            className="wb-input wb-input--sm"
                            value={replyDraft?.text ?? ''}
                            disabled={replyPending}
                            onChange={(e) => changeReplyText(e.target.value)}
                            placeholder={locale === 'en' ? 'Reply to comment…' : '输入评论回复…'}
                          />
                          <button
                            type="button"
                            className="wb-btn wb-btn--primary wb-btn--xs"
                            disabled={replyPending || !replyDraft?.text.trim()}
                            onClick={() => handleSubmitReply('comment', comment.id)}
                          >
                            {locale === 'en' ? 'Send' : '发送'}
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};
