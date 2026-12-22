/**
 * Shared TypeScript contracts for the unified Design Loom `next` Requirement Workbench.
 * Covers M1 (v3 UI + AI-Native checkpoint/rollback + unified Workspace) and M3
 * (Feishu docs/comments/refs/gate + data-driven prototypes).
 */

import type { RequirementSummary, WorkbenchPinAnchorDto } from '@open-design/contracts';

export type WorkbenchLocale = 'zh' | 'en';
export type WorkbenchTheme = 'light' | 'dark';

export type WorkspaceStageMode = 'document' | 'prototype' | 'compare' | 'review';
export type VersionSelector = 'draft' | number;
export type ContextPanelTab = 'ai' | 'annotations';
export type AnnotationScopeFilter = 'all' | 'document' | 'prototype';
export type AnnotationStatusFilter = 'open' | 'all';

export type AgentProviderId = 'codex' | 'claude' | 'cursor' | 'antigravity';
export type AgentConnectionStatus = 'unconnected' | 'connected' | 'expired';

export type WorkbenchRoute =
  | { page: 'workbench' }
  | { page: 'project'; projectId: string; view?: 'prototype'; screenId?: string }
  | { page: 'intake'; projectId: string; initialPrompt?: string; initialFiles?: readonly File[]; expectsFiles?: boolean }
  | {
      page: 'requirement';
      projectId: string;
      reqId: string;
      mode: WorkspaceStageMode;
      version: VersionSelector;
      screenId?: string;
      contextTab: ContextPanelTab;
    }
  | { page: 'memory'; projectId?: string }
  | { page: 'automation'; projectId?: string }
  | { page: 'settings'; section?: 'agents' | 'feishu' | 'design-system'; projectId?: string };

export interface LocalizedText {
  zh: string;
  en: string;
}

export interface DepartmentInfo {
  id: string;
  name: LocalizedText;
}

export interface ProjectSummary {
  id: string;
  name: LocalizedText;
  deptId: string;
  repoSlug: string;
  designSystemId?: string | null;
  feishuTarget?: {
    spaceId: string;
    spaceName: string;
    parentNodeToken: string;
    folderLabel: string;
  } | null;
  reviewingCount: number;
  outdatedScreensCount: number;
  generatingCount: number;
  updatedAt: string;
}

export interface FeatureGroup {
  id: string;
  projectId: string;
  name: LocalizedText;
  order: number;
}

export interface RequirementSection {
  id: string;
  key: string;
  title: LocalizedText;
  body: LocalizedText;
  /** Semantic keywords linking this PRD section to prototype controls/rows. */
  keywords?: string[];
}

export interface RequirementVersionSnapshot {
  version: number;
  status: 'confirmed' | 'in_review';
  confirmedAt: string;
  confirmedBy: string;
  sections: RequirementSection[];
  /** Bound prototype fixture/data overrides per screen for this locked version. */
  prototypeData?: Record<string, Record<string, unknown>>;
}

export type RequirementLifecycleStatus = 'draft' | 'in_review' | 'confirmed' | 'drifted';

export interface RequirementItem {
  id: string;
  projectId: string;
  groupId: string;
  title: LocalizedText;
  status: RequirementLifecycleStatus;
  currentVersion: number | null;
  feishuDocToken: string | null;
  feishuUrl: string | null;
  feishuTitle: string | null;
  feishuSnapshot?: { version: number; url: string | null };
  fig?: RequirementSummary['fig'];
  confirmedDigest?: string;
  updatedAt: string;
  draftSections: RequirementSection[];
  contentSha256?: string | null;
  draftPrototypeData: Record<string, Record<string, unknown>>;
  versions: RequirementVersionSnapshot[];
}

export interface PrototypeUiState {
  tab: 'list' | 'config';
  openRowIndex: number | null;
  variantOpen: boolean;
  anchor?: WorkbenchPinAnchorDto;
}

export type PrototypeScreenStatus = 'aligned' | 'outdated' | 'pending' | 'generating';

export interface PrototypeDependencyRef {
  reqId: string;
  appliedVersion: number | null;
  appliedVersionAvailable?: boolean;
  sectionIds: string[];
}

export interface PrototypeScreen {
  id: string;
  /** Project-wide lists qualify IDs by requirement. Only the board ID enters the FIG player. */
  figBoard?: { id: string; links: Array<{ target: string; label: string }> };
  projectId: string;
  reqId: string;
  parentId?: string | null;
  name: LocalizedText;
  description: LocalizedText;
  status: PrototypeScreenStatus;
  kind: 'screen' | 'drawer' | 'dialog';
  previewMtime?: number;
  dependencies: PrototypeDependencyRef[];
  changedSections?: Array<{ reqId: string; toVersion: number; sectionTitles: string[] }>;
  /** Data-driven schema rows separated from template markup. */
  dataSchema: {
    columns: [LocalizedText, LocalizedText, LocalizedText];
    rows: Array<{
      id: string;
      label: LocalizedText;
      value: LocalizedText;
      reqId: string;
      sectionId: string;
      detail: LocalizedText;
    }>;
  };
}

export interface LayerPinAnnotation {
  id: string;
  pinNumber: number;
  projectId: string;
  screenId: string;
  reqId: string;
  groupName: LocalizedText;
  screenName: LocalizedText;
  layerLabel: LocalizedText;
  uiState: PrototypeUiState;
  xPct: number;
  yPct: number;
  body: string;
  author: string;
  createdAt: string;
  resolved: boolean;
  replies?: Array<{ id: string; author: string; body: string; createdAt: string }>;
}

export type FeishuCommentsStatus = 'unbound' | 'loading' | 'unavailable' | 'ready';

export interface FeishuCommentItem {
  id: string;
  reqId: string;
  sectionId?: string;
  sectionTitle?: LocalizedText;
  quote?: string;
  author: string;
  body: string;
  createdAt: string;
  resolved: boolean;
  replies: Array<{ id: string; author: string; body: string; createdAt: string }>;
}

export interface DraftCheckpoint {
  id: string;
  projectId: string;
  reqId: string;
  label: string;
  createdAt: string;
  sections: RequirementSection[];
  prototypeData: Record<string, Record<string, unknown>>;
  feishuSynced: boolean;
  rolledBack?: boolean;
}

export type SmartReferenceScope = 'current_project' | 'cross_project' | 'team_template';

export interface SmartReferenceItem {
  id: string;
  kind: 'template' | 'existing_screen';
  sourceScope?: SmartReferenceScope;
  sourceProjectId?: string;
  sourceProjectName?: LocalizedText;
  departmentName?: LocalizedText;
  title: LocalizedText;
  description: LocalizedText;
  matchReason: LocalizedText;
  layoutHint: string;
  screenId?: string;
  selected: boolean;
}

export type IntakePlacementStrategy = 'merge_existing' | 'new_in_group' | 'new_group';

export interface IntakeProposal {
  prompt: string;
  recommendedStrategy: IntakePlacementStrategy;
  targetReqId?: string;
  targetGroupId: string;
  newGroupName?: LocalizedText;
  proposedTitle: LocalizedText;
  proposedReqId: string;
  feishuFolder: string;
  rationale: LocalizedText;
  draftSections: RequirementSection[];
  references: SmartReferenceItem[];
}

export interface PrdCompletenessResult {
  score: number;
  passed: boolean;
  missingChecks: Array<{
    key: 'goal' | 'rules' | 'edge_cases' | 'permissions' | 'acceptance';
    label: LocalizedText;
  }>;
}

export interface MemoryEntry {
  id: string;
  projectId: string;
  title: LocalizedText;
  description: LocalizedText;
  source: 'implicit_chat' | 'manual';
  updatedAt: string;
}

export interface AutomationRule {
  id: string;
  projectId: string;
  name: LocalizedText;
  description: LocalizedText;
  triggerLabel: LocalizedText;
  active: boolean;
  lastRunAt: string | null;
  lastRunResult?: LocalizedText;
  sourcePrompt?: string;
}

export interface PendingJobItem {
  id: string;
  projectId: string;
  reqId: string;
  title: LocalizedText;
  status: 'running' | 'needs_attention';
  updatedAt: string;
}

export interface ShareLinkConfig {
  id: string;
  projectId: string;
  token: string;
  access: 'team' | 'public';
  expiresAt: string;
  url: string;
}

export interface TurnDiffLine {
  kind: 'add' | 'del';
  text: string;
}

export interface TurnSectionDiff {
  sectionId: string;
  sectionKey: string;
  title: string;
  status: 'added' | 'updated' | 'removed';
  lines: TurnDiffLine[];
  truncatedLines?: number;
}

export interface TurnDiffSummary {
  added: number;
  updated: number;
  removed: number;
  sections: TurnSectionDiff[];
}

export interface AgentStepItem {
  id: string;
  verb: string;
  target: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
}

export interface RequirementChatSession {
  id: string;
  title: string;
  conversationId: string | null;
  createdAt: string;
}

export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  author: string;
  text: string;
  createdAt: string;
  thinking?: string;
  agentSteps?: AgentStepItem[];
  checkpointId?: string;
  changeSummary?: { added: number; updated: number; removed: number; targetVersion: 'draft' | number };
  turnDiff?: TurnDiffSummary;
  /** Reopened daemon revision. Exists only after a successful FIG write. */
  figRevision?: number;
  feishuSynced?: boolean;
  feishuReceipt?: string;
  prototypeSynced?: boolean;
  implicitMemoryNote?: string;
}

export interface FeishuGateSummary {
  configured: boolean;
  step: 0 | 1 | 2;
  allowedWrite: boolean;
  allowedConfirm: boolean;
  accountName: string | null;
  reauthReason?: string | null;
  missingScopes: string[];
}

export interface LinkedHighlightState {
  reqId: string;
  screenId?: string;
  sectionId?: string;
  sourceLabel: string;
}

export interface WorkbenchNotice {
  id: string;
  tone: 'info' | 'success' | 'warning';
  text: string;
}

export type ImportSourceKind = 'gitlab_issue' | 'feishu_group';

export interface ImportedRequirementDraft {
  sourceKind: ImportSourceKind;
  sourceRef: string;
  sourceUrl?: string;
  title: string;
  summary: string;
  participants: string[];
  labels: string[];
  distilledPrompt: string;
}

export type DevTicketProvider = 'gitlab_issue' | 'feishu_project';

export type DevTicketStatus = 'todo' | 'in_progress' | 'in_review' | 'done';

export interface DevTicketDraft {
  id: string;
  reqId: string;
  version: 'draft' | number;
  moduleTag: 'frontend' | 'backend' | 'qa';
  title: LocalizedText;
  description: LocalizedText;
}

export interface DevTicketItem {
  id: string;
  reqId: string;
  projectId: string;
  version: 'draft' | number;
  provider: DevTicketProvider;
  moduleTag: 'frontend' | 'backend' | 'qa';
  title: LocalizedText;
  externalId: string;
  externalUrl: string;
  status: DevTicketStatus;
  externalStatus: string;
  syncDirection: 'pushed' | 'pulled' | 'synced';
  lastSyncedAt: string;
}

export type FeishuNotificationChannel =
  | 'review_ready'
  | 'prototype_outdated'
  | 'comment_mention'
  | 'bot_intake'
  | 'test';

export interface FeishuNotificationEvent {
  id: string;
  channel: FeishuNotificationChannel;
  title: LocalizedText;
  summary: LocalizedText;
  status: 'sent' | 'simulated' | 'disabled' | 'failed' | 'unconfigured';
  createdAt: string;
}

export interface UserFlowNode {
  id: string;
  screenId: string;
  reqId: string;
  title: LocalizedText;
  groupName: LocalizedText;
  kind: PrototypeScreen['kind'];
  status: PrototypeScreen['status'];
}

export interface UserFlowEdge {
  id: string;
  fromScreenId: string;
  toScreenId: string;
  label: LocalizedText;
  kind?: 'primary' | 'back' | 'state' | 'global' | 'external';
}

export interface UserFlowGraph {
  nodes: UserFlowNode[];
  edges: UserFlowEdge[];
}

export interface VerificationCheckItem {
  id: string;
  category: 'coverage' | 'data_alignment' | 'acceptance' | 'annotations';
  passed: boolean;
  title: LocalizedText;
  detail: LocalizedText;
  sectionId?: string;
  screenId?: string;
}

export interface VerificationReport {
  score: number;
  passed: boolean;
  items: VerificationCheckItem[];
  summary: LocalizedText;
}

export interface SketchStyleOverride {
  density: 'compact' | 'comfortable' | 'spacious';
  radius: 'sm' | 'md' | 'lg';
  emphasis: 'neutral' | 'brand' | 'subtle';
  layoutVariant: 'table' | 'split_drawer' | 'metric_cards';
}

export interface PromotedDesignComponent {
  id: string;
  name: LocalizedText;
  designSystem: 'dce6';
  sourceScreenId: string;
  override: SketchStyleOverride;
  createdAt: string;
}
