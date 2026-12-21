import type { DevTicketImportRequest, DevTicketImportResponse } from '@open-design/contracts';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  parseFeishuGroupImport,
  parseGitLabIssueImport,
} from '../wave2-engines';
import { buildIntakeProposal } from '../checkpoint-store';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
import { readIntakeAttachmentDraft, rememberIntakeAttachmentDraft } from '../intake-attachment-draft';
import type {
  FeatureGroup,
  FeishuGateSummary,
  ImportSourceKind,
  IntakePlacementStrategy,
  IntakeProposal,
  LocalizedText,
  ProjectSummary,
  PrototypeScreen,
  RequirementItem,
  WorkbenchLocale,
} from '../types';

export interface ConversationalIntakeConfirmPayload {
  proposal: IntakeProposal;
  discussFirst?: boolean;
  strategy: IntakePlacementStrategy;
  targetGroupId: string;
  targetReqId?: string;
  newGroupName?: LocalizedText;
  proposedTitle: LocalizedText;
  feishuFolder: string;
  selectedReferenceIds: string[];
  attachmentPaths: string[];
}

export interface ConversationalIntakeViewProps {
  locale: WorkbenchLocale;
  project: ProjectSummary;
  featureGroups: FeatureGroup[];
  requirements: RequirementItem[];
  screens: PrototypeScreen[];
  initialPrompt?: string;
  initialFiles?: readonly File[];
  expectsFiles?: boolean;
  onStageAttachment?: (file: File) => Promise<string>;
  attachmentScope?: string;
  proposal?: IntakeProposal | null;
  feishuGate?: FeishuGateSummary;
  onGenerateProposal?: (
    prompt: string,
    feishuFolder: string,
    attachments: string[],
  ) => IntakeProposal | Promise<IntakeProposal>;
  onImportSource?: (input: DevTicketImportRequest) => Promise<DevTicketImportResponse>;
  onConfirmPlacement: (payload: ConversationalIntakeConfirmPayload) => void;
  liveActions?: {
    ready: boolean;
    saving: boolean;
    canGenerate: boolean;
    canCreateFeishuDoc: boolean;
    renderFolderPicker: (onClose: () => void) => ReactNode;
  };
  onCreateEmptyFeishuDoc?: (title: string, groupId: string) => void;
  onOpenRequirement?: (reqId: string) => void;
  onBackToProject?: () => void;
}

interface IntakeChatMessage {
  id: string;
  text: string;
  attachments?: string[];
}

export function ConversationalIntakeView({
  locale,
  project,
  featureGroups,
  requirements,
  screens,
  initialPrompt,
  initialFiles,
  expectsFiles,
  onStageAttachment,
  attachmentScope,
  proposal: externalProposal,
  feishuGate,
  onGenerateProposal,
  onConfirmPlacement,
  onImportSource,
  liveActions,
  onCreateEmptyFeishuDoc,
  onOpenRequirement,
  onBackToProject,
}: ConversationalIntakeViewProps) {
  const isZh = locale === 'zh';
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sketchInputRef = useRef<HTMLInputElement | null>(null);
  const autoSubmittedPromptRef = useRef<string | null>(null);
  const stagedFiles = useRef(new Map<File, string>());
  const draftFiles = useRef(new Map<string, string>());
  const restoreAttempted = useRef(false);
  const mounted = useRef(true);
  const generating = useRef(false);
  const placementEdited = useRef(false);

  const defaultFolder =
    project.feishuTarget?.folderLabel ??
    (isZh ? '/产研需求库/未归档' : '/Product/Inbox');

  const [promptInput, setPromptInput] = useState(initialPrompt ?? '');
  const [attachments, setAttachments] = useState<File[]>(() => [...(initialFiles ?? [])]);
  const [attachmentPaths, setAttachmentPaths] = useState<string[]>([]);
  const [reattachOnReload, setReattachOnReload] = useState(Boolean(expectsFiles && !initialFiles?.length));
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [demoFolder, setDemoFolder] = useState(defaultFolder);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const feishuFolder = liveActions ? project.feishuTarget?.folderLabel ?? '' : demoFolder;
  const [emptyDocTitle, setEmptyDocTitle] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [feishuChatId, setFeishuChatId] = useState('');
  const [importMode, setImportMode] = useState<ImportSourceKind | null>(null);
  const [issueRefInput, setIssueRefInput] = useState('');
  const [issueBodyInput, setIssueBodyInput] = useState('');
  const [feishuGroupInput, setFeishuGroupInput] = useState('');
  const [feishuMessagesInput, setFeishuMessagesInput] = useState('');

  const [messages, setMessages] = useState<IntakeChatMessage[]>([]);
  const [localProposal, setLocalProposal] = useState<IntakeProposal | null>(
    externalProposal ?? null,
  );

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const activeProposal = externalProposal ?? localProposal;

  const [strategy, setStrategy] = useState<IntakePlacementStrategy>(
    activeProposal?.recommendedStrategy ?? 'new_in_group',
  );
  const [targetGroupId, setTargetGroupId] = useState<string>(
    activeProposal?.targetGroupId ?? featureGroups[0]?.id ?? '',
  );
  const [targetReqId, setTargetReqId] = useState<string>(
    activeProposal?.targetReqId ?? requirements[0]?.id ?? '',
  );
  const [newGroupName, setNewGroupName] = useState<string>(
    activeProposal?.newGroupName?.[locale] ?? '',
  );
  const [proposedTitle, setProposedTitle] = useState<string>(
    activeProposal?.proposedTitle[locale] ?? '',
  );
  const [selectedRefIds, setSelectedRefIds] = useState<string[]>(() =>
    (activeProposal?.references ?? [])
      .filter((r) => r.selected)
      .map((r) => r.id),
  );

  useEffect(() => {
    if (!activeProposal || placementEdited.current) return;
    setStrategy(activeProposal.recommendedStrategy);
    setTargetGroupId(activeProposal.targetGroupId || featureGroups[0]?.id || '');
    setTargetReqId(activeProposal.targetReqId ?? requirements[0]?.id ?? '');
    setNewGroupName(activeProposal.newGroupName?.[locale] ?? '');
    setProposedTitle(activeProposal.proposedTitle[locale]);
    setSelectedRefIds(
      activeProposal.references.filter((r) => r.selected).map((r) => r.id),
    );
  }, [activeProposal, featureGroups, locale, requirements]);

  const sortedGroups = useMemo(
    () => [...featureGroups].sort((a, b) => a.order - b.order),
    [featureGroups],
  );

  const starterPrompts = useMemo(
    () =>
      isZh
        ? [
            '为集群告警列表增加静默窗口配置与批量确认操作',
            '补充 RBAC 角色权限矩阵导出与审批流二次确认',
            '在已有工作负载详情抽屉中新增事件时间线筛选',
          ]
        : [
            'Add alert silence window config and batch acknowledge action',
            'Add RBAC permission matrix export with approval confirmation',
            'Add event timeline filter inside workload detail drawer',
          ],
    [isZh],
  );

  const submitIdea = async (rawPrompt: string, files = attachments, sourceLabel?: string, restoring = false) => {
    const trimmed = rawPrompt.trim();
    if (generating.current || (reattachOnReload && files.length === 0 && !restoring) || (!trimmed && files.length === 0)) return;
    const attachedNames = restoring ? [...draftFiles.current.values()] : files.map((file) => file.name);
    if (sourceLabel) attachedNames.push(sourceLabel);

    const effectivePrompt =
      trimmed ||
      (isZh
        ? `基于 ${attachedNames.join('、')} 梳理需求`
        : `Draft requirement from ${attachedNames.join(', ')}`);

    const userMsg: IntakeChatMessage = {
      id: `msg-u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: effectivePrompt,
      attachments: attachedNames.length > 0 ? [...attachedNames] : undefined,
    };

    generating.current = true;
    const intakePath = window.location.pathname;
    setIsGenerating(true);
    setProposalError(null);

    try {
      if (onStageAttachment) {
        for (const file of files) {
          let path = stagedFiles.current.get(file);
          if (!path) {
            path = await onStageAttachment(file);
            if (!mounted.current || window.location.pathname !== intakePath) return;
            stagedFiles.current.set(file, path);
          }
          draftFiles.current.set(path, file.name);
        }
      }
      const previousPrompt = restoring ? undefined : activeProposal?.prompt;
      const description = previousPrompt ? [previousPrompt, effectivePrompt].join('\n\n') : effectivePrompt;
      const nextProposal = onGenerateProposal
        ? await onGenerateProposal(description, feishuFolder, attachedNames)
        : { ...buildIntakeProposal(description, project, featureGroups, requirements, screens), feishuFolder };

      if (!mounted.current || window.location.pathname !== intakePath) return;
      const retainedReferences = placementEdited.current
        ? activeProposal?.references.filter((item) => selectedRefIds.includes(item.id)
          && !nextProposal.references.some((candidate) => candidate.id === item.id)) ?? []
        : [];
      setLocalProposal({ ...nextProposal, references: [...nextProposal.references, ...retainedReferences] });
      const savedFiles = [...draftFiles.current].map(([path, name]) => ({ path, name }));
      setAttachmentPaths(savedFiles.map(({ path }) => path));
      if (attachmentScope && !restoring) {
        rememberIntakeAttachmentDraft(attachmentScope, project.id, { prompt: description, files: savedFiles });
      }
      setReattachOnReload(false);
      setPromptInput('');
      setAttachments([]);
      setMessages((prev) => [...prev, userMsg]);
      return true;
    } catch (error) {
      setProposalError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      generating.current = false;
      setIsGenerating(false);
    }
  };

  useEffect(() => {
    if (!expectsFiles || initialFiles?.length || !attachmentScope || restoreAttempted.current) return;
    restoreAttempted.current = true;
    const restored = readIntakeAttachmentDraft(attachmentScope, project.id);
    if (!restored) return;
    draftFiles.current = new Map(restored.files.map(({ path, name }) => [path, name]));
    autoSubmittedPromptRef.current = initialPrompt ?? null;
    void submitIdea(restored.prompt, [], undefined, true);
    // The route's initial attachment consumes the saved selection only once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachmentScope, expectsFiles, initialFiles, initialPrompt, project.id]);

  useEffect(() => {
    if (
      initialPrompt &&
      initialPrompt.trim() &&
      !reattachOnReload &&
      !externalProposal &&
      autoSubmittedPromptRef.current !== initialPrompt
    ) {
      autoSubmittedPromptRef.current = initialPrompt;
      void submitIdea(initialPrompt, attachments);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt, externalProposal]);

  async function importSource(input: DevTicketImportRequest) {
    if (isImporting) return;
    if (onImportSource) setIsImporting(true);
    setImportError(null);
    try {
      const draft = onImportSource
        ? await onImportSource(input)
        : input.sourceKind === 'gitlab_issue'
          ? parseGitLabIssueImport(input)
          : parseFeishuGroupImport({ ...input, messagesText: input.messagesText ?? '' });
      const source = input.sourceKind === 'feishu_group' && !onImportSource ? `飞书群 · ${draft.sourceRef}` : draft.sourceRef;
      if (await submitIdea(draft.distilledPrompt, attachments, source)) setImportMode(null);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsImporting(false);
    }
  }

  const hasStartedChat = messages.length > 0 || activeProposal !== null;

  const toggleReference = (refId: string) => {
    placementEdited.current = true;
    setSelectedRefIds((prev) =>
      prev.includes(refId) ? prev.filter((id) => id !== refId) : [...prev, refId],
    );
  };

  function chooseStrategy(next: IntakePlacementStrategy) {
    placementEdited.current = true;
    setStrategy(next);
  }

  const canWriteFeishu = Boolean(liveActions?.canCreateFeishuDoc || (
    feishuGate?.allowedWrite && strategy === 'merge_existing'
    && requirements.some((requirement) => requirement.id === targetReqId && requirement.feishuDocToken)
  ));
  const saveBusy = Boolean(liveActions?.saving || folderPickerOpen || isGenerating || isImporting);
  const placementActions = [
    isZh ? '确认归位' : 'Confirm Placement',
    ...(canWriteFeishu ? [isZh ? '同步飞书' : 'Sync to Feishu'] : []),
    ...(liveActions?.canGenerate ? [isZh ? '生成原型' : 'Generate Prototype'] : []),
  ].join(isZh ? '、' : ' · ');

  const handleConfirm = async (discussFirst = false) => {
    if (!activeProposal || saveBusy || liveActions?.ready === false) return;

    let resolvedAttachmentPaths = attachmentPaths;
    if (attachments.length > 0 && onStageAttachment) {
      const intakePath = window.location.pathname;
      setIsGenerating(true);
      setProposalError(null);
      try {
        for (const file of attachments) {
          let path = stagedFiles.current.get(file);
          if (!path) {
            path = await onStageAttachment(file);
            if (!mounted.current || window.location.pathname !== intakePath) return;
            stagedFiles.current.set(file, path);
          }
          draftFiles.current.set(path, file.name);
        }
        const savedFiles = [...draftFiles.current].map(([path, name]) => ({ path, name }));
        resolvedAttachmentPaths = savedFiles.map(({ path }) => path);
        setAttachmentPaths(resolvedAttachmentPaths);
        setAttachments([]);
        if (attachmentScope) {
          rememberIntakeAttachmentDraft(attachmentScope, project.id, {
            prompt: activeProposal.prompt,
            files: savedFiles,
          });
        }
      } catch (error) {
        setProposalError(error instanceof Error ? error.message : String(error));
        return;
      } finally {
        if (mounted.current) setIsGenerating(false);
      }
    }

    const resolvedTitle: LocalizedText = {
      zh: isZh
        ? proposedTitle.trim() || activeProposal.proposedTitle.zh
        : activeProposal.proposedTitle.zh,
      en: !isZh
        ? proposedTitle.trim() || activeProposal.proposedTitle.en
        : activeProposal.proposedTitle.en,
    };

    const resolvedNewGroup: LocalizedText | undefined =
      strategy === 'new_group'
        ? {
            zh: newGroupName.trim() || activeProposal.newGroupName?.zh || '新功能分组',
            en: newGroupName.trim() || activeProposal.newGroupName?.en || 'New Feature Group',
          }
        : undefined;

    onConfirmPlacement({
      proposal: activeProposal,
      ...(discussFirst ? { discussFirst } : {}),
      strategy,
      targetGroupId: targetGroupId || activeProposal.targetGroupId,
      targetReqId: strategy === 'merge_existing' ? targetReqId || activeProposal.targetReqId : undefined,
      newGroupName: resolvedNewGroup,
      proposedTitle: resolvedTitle,
      feishuFolder,
      selectedReferenceIds: selectedRefIds,
      attachmentPaths: resolvedAttachmentPaths,
    });
  };

  return (
    <div className="wb-3col">
      {/* Left column: existing feature groups, requirements & Incubating preview chip */}
      <aside className="wb-tree-col">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-strong)' }}>
            {project.name[locale]}
          </span>
          {onBackToProject ? (
            <button
              type="button"
              className="wb-btn-ghost wb-btn-sm"
              onClick={onBackToProject}
            >
              {isZh ? '返回概览' : 'Overview'}
            </button>
          ) : null}
        </div>

        {hasStartedChat ? (
          <div className="wb-tree-group">
            <div className="wb-tree-group-label">
              <span>{isZh ? '正在孵化' : 'Incubating'}</span>
              <span className="wb-badge is-brand">
                {isZh ? '孵化中' : 'Incubating'}
              </span>
            </div>
            <div className="wb-tree-list">
              <div className="wb-tree-item is-selected">
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {proposedTitle || activeProposal?.proposedTitle[locale] || (isZh ? '新需求草案' : 'New Draft')}
                </span>
                <span className="wb-link-dot" />
              </div>
            </div>
          </div>
        ) : null}

        {sortedGroups.map((group) => {
          const groupReqs = requirements.filter((r) => r.groupId === group.id);
          const isGroupTarget =
            activeProposal !== null &&
            strategy !== 'new_group' &&
            targetGroupId === group.id;

          return (
            <div key={group.id} className="wb-tree-group">
              <div className="wb-tree-group-label">
                <span>{group.name[locale]}</span>
                {isGroupTarget ? <span className="wb-link-dot" /> : null}
              </div>
              <div className="wb-tree-list">
                {groupReqs.map((req) => {
                  const isLinkedTarget =
                    activeProposal !== null &&
                    strategy === 'merge_existing' &&
                    targetReqId === req.id;

                  return (
                    <button
                      key={req.id}
                      type="button"
                      className={`wb-tree-item ${isLinkedTarget ? 'is-linked-highlight' : ''}`}
                      onClick={() => onOpenRequirement?.(req.id)}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {req.title[locale]}
                      </span>
                      {isLinkedTarget ? <span className="wb-link-dot" /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </aside>

      {/* Center column: direct conversational prompt box + starters + collapsed Feishu disclosure */}
      <section className="wb-stage-col">
        <div>
          <h1 className="wb-page-title">
            {isZh ? '对话式梳理需求' : 'Conversational Intake'}
          </h1>
          <p className="wb-home-subtitle" style={{ marginTop: 4 }}>
            {isZh
              ? '根据描述给出分组建议。确认后可保存需求，并在服务就绪时同步飞书或生成原型。'
              : 'Get a placement suggestion from your description. Confirm to save the draft and use connected services to sync or generate a prototype.'}
          </p>
        </div>

        {messages.length > 0 ? (
          <div className="wb-chat-thread">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className="wb-chat-bubble is-user"
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11 }} className="wb-soft">
                  <span>{isZh ? '你' : 'You'}</span>
                  {msg.attachments && msg.attachments.length > 0 ? (
                    <span>{msg.attachments.join(', ')}</span>
                  ) : null}
                </div>
                <div style={{ color: 'var(--text-strong)' }}>{msg.text}</div>
              </div>
            ))}
          </div>
        ) : null}

        <div className="wb-import-bar" role="group" aria-label={isZh ? '协同来源导入' : 'Import from external context'}>
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${importMode === 'gitlab_issue' ? 'wb-btn-primary' : ''}`}
            aria-expanded={importMode === 'gitlab_issue'}
            onClick={() => setImportMode((prev) => (prev === 'gitlab_issue' ? null : 'gitlab_issue'))}
          >
            {isZh ? '从 GitLab Issue 导入' : 'Import GitLab Issue'}
          </button>
          <button
            type="button"
            className={`wb-btn wb-btn-sm ${importMode === 'feishu_group' ? 'wb-btn-primary' : ''}`}
            aria-expanded={importMode === 'feishu_group'}
            onClick={() => setImportMode((prev) => (prev === 'feishu_group' ? null : 'feishu_group'))}
          >
            {isZh ? '从飞书群聊导入' : 'Import Feishu Group'}
          </button>
        </div>

        {importMode && importError ? <p role="alert" className="wb-import-card">{importError}</p> : null}
        {importMode === 'gitlab_issue' ? (
          <div className="wb-import-card" data-testid="wb-import-gitlab-card">
            <div className="wb-section-head">
              <span className="wb-section-title">
                {isZh ? '导入 GitLab Issue 上下文' : 'Import GitLab Issue Context'}
              </span>
              <button
                type="button"
                className="wb-btn-ghost wb-btn-sm"
                onClick={() => {
                  setIssueRefInput('https://gitlab.example.test/example-org/sample-serving-console/-/issues/1042');
                  setIssueBodyInput('推理实例连续 3 次健康检查失败自动摘除并告警，恢复后一键重新纳管。');
                }}
              >
                {isZh ? '填入示例' : 'Fill sample'}
              </button>
            </div>
            <input
              className="wb-input"
              value={issueRefInput}
              onChange={(event) => setIssueRefInput(event.target.value)}
              placeholder={isZh ? '输入 GitLab Issue 链接或编号（如 #1042）' : 'GitLab Issue URL or #1042'}
            />
            <textarea
              className="wb-textarea"
              rows={2}
              value={issueBodyInput}
              onChange={(event) => setIssueBodyInput(event.target.value)}
              placeholder={isZh ? '补充 Issue 描述或关键验收条件（可选）' : 'Optional Issue summary or criteria'}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => setImportMode(null)}
              >
                {isZh ? '收起' : 'Close'}
              </button>
              <button
                type="button"
                className="wb-btn-primary wb-btn-sm"
                disabled={isImporting || Boolean(onImportSource && !issueRefInput.trim())}
                onClick={() => void importSource({
                  sourceKind: 'gitlab_issue',
                  issueRefOrUrl: issueRefInput || '#1042',
                  ...(issueBodyInput.trim() ? { body: issueBodyInput } : {}),
                })}
              >
                {isZh ? '解析并生成归位方案' : 'Parse & Propose'}
              </button>
            </div>
          </div>
        ) : null}

        {importMode === 'feishu_group' ? (
          <div className="wb-import-card" data-testid="wb-import-feishu-card">
            <div className="wb-section-head">
              <span className="wb-section-title">
                {isZh ? '导入飞书群聊需求上下文' : 'Import Feishu Group Discussion'}
              </span>
              <button
                type="button"
                className="wb-btn-ghost wb-btn-sm"
                onClick={() => {
                  setFeishuGroupInput('Example 产研协同群');
                  setFeishuMessagesInput('林舟：需要支持模型灰度切流按比例分配流量\n陈楠：切流失败时保留旧版本并秒级回切');
                }}
              >
                {isZh ? '填入示例' : 'Fill sample'}
              </button>
            </div>
            <input
              className="wb-input"
              value={feishuGroupInput}
              onChange={(event) => setFeishuGroupInput(event.target.value)}
              placeholder={isZh ? '飞书群名称（如 Example 产研协同群）' : 'Feishu group name'}
            />
            {onImportSource ? (
              <input className="wb-input" value={feishuChatId} onChange={(event) => setFeishuChatId(event.target.value)}
                placeholder={isZh ? '飞书群 ID（可选）' : 'Feishu chat ID (optional)'} />
            ) : null}
            <textarea
              className="wb-textarea"
              rows={3}
              value={feishuMessagesInput}
              onChange={(event) => setFeishuMessagesInput(event.target.value)}
              placeholder={isZh ? '粘贴群内关键消息（支持 发言人：内容 格式）' : 'Paste group messages (Speaker: content)'}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => setImportMode(null)}
              >
                {isZh ? '收起' : 'Close'}
              </button>
              <button
                type="button"
                className="wb-btn-primary wb-btn-sm"
                disabled={isImporting || Boolean(onImportSource && !feishuChatId.trim() && !feishuMessagesInput.trim())}
                onClick={() => void importSource({
                  sourceKind: 'feishu_group',
                  groupName: feishuGroupInput || (onImportSource ? '' : 'Example 产研协同群'),
                  ...(feishuChatId.trim() ? { chatId: feishuChatId.trim() } : {}),
                  ...(feishuMessagesInput.trim() ? { messagesText: feishuMessagesInput } : {}),
                })}
              >
                {isZh ? '解析群聊并梳理需求' : 'Distill Chat & Propose'}
              </button>
            </div>
          </div>
        ) : null}

        <div className="wb-composer">
          <textarea
            className="wb-composer-textarea"
            value={promptInput}
            disabled={isGenerating || isImporting}
            onChange={(event) => setPromptInput(event.target.value)}
            onKeyDown={(event) => {
              if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void submitIdea(promptInput);
              }
            }}
            placeholder={
              isZh
                ? '描述新功能想法、用户痛点或要修改的流程…'
                : 'Describe a new feature idea, user flow, or adjustment…'
            }
          />

          {attachments.length > 0 ? (
            <div className="wb-composer-attachments">
              {attachments.map((file, idx) => (
                <span key={`${file.name}-${idx}`} className="wb-attachment-chip">
                  <span>{file.name}</span>
                  <button
                    type="button"
                    className="wb-btn-ghost wb-btn-sm"
                    style={{ height: 18, padding: '0 4px' }}
                    disabled={isGenerating}
                    aria-label={isZh ? `移除 ${file.name}` : `Remove ${file.name}`}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {proposalError && <p role="alert" className="wb-muted">{proposalError}</p>}
          {reattachOnReload && <p role="status" className="wb-muted">{isZh
            ? '页面已刷新，请重新选择附件后继续。'
            : 'The page was refreshed. Select your attachments again to continue.'}</p>}

          <div className="wb-composer-actions">
            <div className="wb-composer-tools">
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={isGenerating}
                onClick={() => sketchInputRef.current?.click()}
              >
                {isZh ? '附带草图' : 'Attach Sketch'}
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={isGenerating}
                onClick={() => fileInputRef.current?.click()}
              >
                {isZh ? '上传文件' : 'Attach File'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    setAttachments((prev) => [...prev, file]);
                  }
                  event.target.value = '';
                }}
              />
              <input
                ref={sketchInputRef}
                type="file"
                accept=".excalidraw,.svg,image/*"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) setAttachments((prev) => [...prev, file]);
                  event.target.value = '';
                }}
              />
            </div>

            <button
              type="button"
              className="wb-btn-primary"
              disabled={isGenerating || isImporting || (reattachOnReload && attachments.length === 0)
                || (!promptInput.trim() && attachments.length === 0)}
              onClick={() => void submitIdea(promptInput)}
            >
              {isGenerating
                ? isZh
                  ? '分析归位中…'
                  : 'Analyzing…'
                : hasStartedChat
                  ? isZh
                    ? '继续补充'
                    : 'Send Follow-up'
                  : isZh
                    ? '生成归位方案'
                    : 'Propose Placement'}
            </button>
          </div>
        </div>

        {!hasStartedChat ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span className="wb-field-label">
              {isZh ? '快速起步示例' : 'Starter Prompts'}
            </span>
            <div className="wb-starter-list">
              {starterPrompts.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="wb-starter-btn"
                  onClick={() => void submitIdea(starter, [])}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <details className="wb-disclosure">
          <summary className="wb-disclosure-summary">
            <span>
              {isZh
                ? '高级：飞书目录 / 创建空飞书文档'
                : 'Advanced: Feishu Folder / Create Empty Feishu Doc'}
            </span>
            <span className="wb-soft">{feishuFolder || (isZh ? '未配置飞书写入目录' : 'No Feishu target folder')}</span>
          </summary>

          <div className="wb-disclosure-body">
            {liveActions ? (
              <>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={!liveActions.ready || liveActions.saving}
                  onClick={() => setFolderPickerOpen((open) => !open)}
                >
                  {folderPickerOpen ? (isZh ? '取消选择' : 'Cancel Selection') : (isZh ? '选择飞书目录' : 'Choose Feishu Folder')}
                </button>
                {folderPickerOpen ? liveActions.renderFolderPicker(() => setFolderPickerOpen(false)) : null}
              </>
            ) : (
              <label className="wb-field">
                <span className="wb-field-label">
                  {isZh ? '飞书写入目录' : 'Feishu Target Folder'}
                </span>
                <input className="wb-input" value={demoFolder} onChange={(event) => setDemoFolder(event.target.value)} />
              </label>
            )}

            {onCreateEmptyFeishuDoc ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  className="wb-input"
                  aria-label={isZh ? '空文档标题' : 'Empty document title'}
                  placeholder={isZh ? '空文档标题（可选）' : 'Empty doc title (optional)'}
                  disabled={saveBusy}
                  value={emptyDocTitle}
                  onChange={(event) => setEmptyDocTitle(event.target.value)}
                />
                <button
                  type="button"
                  className="wb-btn"
                  style={{ flexShrink: 0 }}
                  disabled={saveBusy || !liveActions?.canCreateFeishuDoc}
                  onClick={() => onCreateEmptyFeishuDoc(
                    emptyDocTitle.trim() || (isZh ? '未命名需求文档' : 'Untitled Requirement'),
                    sortedGroups.find((group) => group.id === targetGroupId)?.id ?? sortedGroups[0]?.id ?? '',
                  )}
                >
                  {isZh ? '创建空飞书文档' : 'Create Empty Feishu Doc'}
                </button>
              </div>
            ) : null}
          </div>
        </details>

        {activeProposal ? (
          <section className="wb-panel-card" aria-labelledby="wb-intake-draft-title">
            <div className="wb-section-head">
              <h2 id="wb-intake-draft-title" className="wb-section-title">
                {isZh ? '需求草稿预览' : 'Requirement draft preview'}
              </h2>
            </div>
            {activeProposal.draftSections.map((sec) => (
              <div
                key={sec.id}
                style={{
                  paddingTop: 8,
                  borderTop: '1px solid var(--border-soft)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-strong)' }}>
                  {sec.title[locale]}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {sec.body[locale]}
                </div>
              </div>
            ))}
          </section>
        ) : null}
      </section>

      {/* Right column: requirement placement, reference selection, and draft actions */}
      <aside className="wb-context-col">
        {!activeProposal ? (
          <div className="wb-panel-card">
            <span className="wb-badge">
              {isZh ? '等待输入' : 'Awaiting Idea'}
            </span>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-strong)' }}>
              {isZh ? '需求归属建议' : 'Requirement placement'}
            </div>
            <p className="wb-muted" style={{ margin: 0, fontSize: 12, lineHeight: 1.55 }}>
              {isZh
                ? '描述要改的页面或流程、遇到的问题，以及期望的结果。工作台会按关键词匹配已有需求和分组。'
                : 'Describe the page or workflow to change, the problem, and the expected result. Workbench matches your description to existing requirements and groups by keyword.'}
            </p>
            <div className="wb-row-meta">
              <span>
                {isZh
                  ? `现有分组 ${sortedGroups.length} 个`
                  : `${sortedGroups.length} groups`}
              </span>
              <span>·</span>
              <span>
                {isZh
                  ? `已有原型 ${screens.length} 页`
                  : `${screens.length} screens`}
              </span>
            </div>
          </div>
        ) : (
          <>
            <div className="wb-card">
              <div className="wb-section-head">
                <span className="wb-section-title">
                  {isZh ? '需求归属建议' : 'Requirement placement'}
                </span>
                <span className="wb-badge is-brand">
                  {strategy === activeProposal.recommendedStrategy
                    ? isZh
                      ? '推荐方案'
                      : 'Recommended'
                    : isZh
                      ? '已调整'
                      : 'Custom'}
                </span>
              </div>

              <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5 }} className="wb-muted">
                {activeProposal.rationale[locale]}
              </p>

              <div className="wb-intake-strategies">
                <button
                  type="button"
                  className={`wb-strategy-card ${strategy === 'merge_existing' ? 'is-selected' : ''}`}
                  onClick={() => chooseStrategy('merge_existing')}
                >
                  <span style={{ fontSize: 12, fontWeight: 700 }}>
                    {isZh ? '归入已有需求' : 'Merge Existing'}
                  </span>
                  <span style={{ fontSize: 11 }} className="wb-muted">
                    {isZh ? '合并更新现有文档' : 'Update existing PRD'}
                  </span>
                </button>

                <button
                  type="button"
                  className={`wb-strategy-card ${strategy === 'new_in_group' ? 'is-selected' : ''}`}
                  onClick={() => chooseStrategy('new_in_group')}
                >
                  <span style={{ fontSize: 12, fontWeight: 700 }}>
                    {isZh ? '现有分组新开需求' : 'New in Group'}
                  </span>
                  <span style={{ fontSize: 11 }} className="wb-muted">
                    {isZh ? '归入匹配功能域' : 'Place in feature group'}
                  </span>
                </button>

                <button
                  type="button"
                  className={`wb-strategy-card ${strategy === 'new_group' ? 'is-selected' : ''}`}
                  onClick={() => chooseStrategy('new_group')}
                >
                  <span style={{ fontSize: 12, fontWeight: 700 }}>
                    {isZh ? '新开功能分组' : 'New Group'}
                  </span>
                  <span style={{ fontSize: 11 }} className="wb-muted">
                    {isZh ? '建立独立模块分组' : 'Create feature group'}
                  </span>
                </button>
              </div>

              {strategy === 'merge_existing' ? (
                <div className="wb-field">
                  <span className="wb-field-label">
                    {isZh ? '目标已有需求' : 'Target Requirement'}
                  </span>
                  <WorkbenchDropdown
                    ariaLabel={isZh ? '目标已有需求' : 'Target Requirement'}
                    size="sm"
                    value={targetReqId}
                    options={requirements.map((req) => ({
                      value: req.id,
                      label: req.title[locale],
                    }))}
                    onChange={(nextId) => {
                      placementEdited.current = true;
                      setTargetReqId(nextId);
                      const found = requirements.find((r) => r.id === nextId);
                      if (found) {
                        setTargetGroupId(found.groupId);
                      }
                    }}
                  />
                </div>
              ) : strategy === 'new_in_group' ? (
                <>
                  <div className="wb-field">
                    <span className="wb-field-label">
                      {isZh ? '所属功能分组' : 'Feature Group'}
                    </span>
                    <WorkbenchDropdown
                      ariaLabel={isZh ? '所属功能分组' : 'Feature Group'}
                      size="sm"
                      value={targetGroupId}
                      options={sortedGroups.map((group) => ({
                        value: group.id,
                        label: group.name[locale],
                      }))}
                      onChange={(nextId) => {
                        placementEdited.current = true;
                        setTargetGroupId(nextId);
                      }}
                    />
                  </div>
                  <label className="wb-field">
                    <span className="wb-field-label">
                      {isZh ? '新需求标题' : 'Requirement Title'}
                    </span>
                    <input
                      className="wb-input"
                      value={proposedTitle}
                      onChange={(event) => {
                        placementEdited.current = true;
                        setProposedTitle(event.target.value);
                      }}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="wb-field">
                    <span className="wb-field-label">
                      {isZh ? '新功能分组名称' : 'New Group Name'}
                    </span>
                    <input
                      className="wb-input"
                      value={newGroupName}
                      placeholder={isZh ? '输入新功能分组名称' : 'Enter new group name'}
                      onChange={(event) => {
                        placementEdited.current = true;
                        setNewGroupName(event.target.value);
                      }}
                    />
                  </label>
                  <label className="wb-field">
                    <span className="wb-field-label">
                      {isZh ? '新需求标题' : 'Requirement Title'}
                    </span>
                    <input
                      className="wb-input"
                      value={proposedTitle}
                      onChange={(event) => {
                        placementEdited.current = true;
                        setProposedTitle(event.target.value);
                      }}
                    />
                  </label>
                </>
              )}
            </div>

            <div className="wb-card">
              <div className="wb-section-head">
                <span className="wb-section-title">
                  {isZh ? '智能原型参考选择' : 'Smart Prototype References'}
                </span>
                <span className="wb-badge">
                  {selectedRefIds.length}/{activeProposal.references.length}
                </span>
              </div>

              <div className="wb-ref-grid">
                {activeProposal.references.map((ref) => {
                  const isSelected = selectedRefIds.includes(ref.id);
                  return (
                    <button
                      key={ref.id}
                      type="button"
                      className={`wb-ref-card ${isSelected ? 'is-selected' : ''}`}
                      disabled={isGenerating}
                      onClick={() => toggleReference(ref.id)}
                    >
                      <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-strong)' }}>
                          {ref.title[locale]}
                        </span>
                        <span className={`wb-badge ${isSelected ? 'is-brand' : ''}`}>
                          {ref.sourceScope === 'cross_project'
                            ? isZh
                              ? `跨项目 · ${ref.sourceProjectName?.zh ?? ''}`
                              : `Cross-project · ${ref.sourceProjectName?.en ?? ''}`
                            : ref.kind === 'existing_screen'
                              ? isZh
                                ? '本项目页面'
                                : 'Project Screen'
                              : isZh
                                ? 'dce6 样板'
                                : 'dce6 Template'}
                        </span>
                      </div>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                        {ref.matchReason[locale]}
                      </span>
                    </button>
                  );
                })}
              </div>

              {liveActions && !canWriteFeishu ? (
                <div className="wb-notice-bar is-warning">
                  <span>{feishuGate?.allowedWrite
                    ? (isZh ? '选择飞书目录后可同步草稿。' : 'Choose a Feishu folder to sync the draft.')
                    : (isZh ? '授予飞书写入权限后可同步草稿。' : 'Grant Feishu write access to sync the draft.')}</span>
                </div>
              ) : null}

              {liveActions?.canGenerate && (
                <button type="button" className="wb-btn wb-btn-primary" style={{ width: '100%' }}
                  disabled={saveBusy || !liveActions.ready || (strategy === 'merge_existing' && !targetReqId)}
                  onClick={() => void handleConfirm(true)}>
                  {liveActions.saving ? (isZh ? '正在保存需求…' : 'Saving requirement…') :
                    canWriteFeishu ? (isZh ? '保存并同步飞书，进入研讨' : 'Save, sync to Feishu and discuss')
                      : (isZh ? '保存需求，进入研讨' : 'Save and discuss')}
                </button>
              )}
              <button
                type="button"
                className={liveActions?.canGenerate ? 'wb-btn' : 'wb-btn-primary'}
                style={{ width: '100%' }}
                disabled={saveBusy || liveActions?.ready === false || (strategy === 'merge_existing' && !targetReqId)}
                onClick={() => void handleConfirm()}
              >
                {liveActions ? liveActions.saving ? (isZh ? '正在保存需求…' : 'Saving requirement…') : placementActions
                  : (isZh ? '确认归位、直写飞书并同步生成原型' : 'Confirm Placement, Write to Feishu & Sync Prototype')}
              </button>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
