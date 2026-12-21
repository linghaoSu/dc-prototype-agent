import type { OkResponse } from '../common.js';
import type { RequirementsStatusResponse, RequirementSummary } from './requirements-doc.js';

export interface LocalizedTextDto {
  zh: string;
  en: string;
}

export interface RepoTargetEntry {
  projectId: number;
  label: string;
}

export type QaRepoMode = 'custom' | 'reuse_frontend' | 'reuse_backend';

export interface ProjectRepoMapping {
  frontend: RepoTargetEntry | null;
  backend: RepoTargetEntry | null;
  qaMode: QaRepoMode;
  qa: RepoTargetEntry | null;
}

export interface ProjectRepoMappingResponse {
  mapping: ProjectRepoMapping | null;
}

export interface ProjectRepoMappingUpdate {
  mapping: ProjectRepoMapping;
}

// ---- Feature Groups ----

export interface FeatureGroupRecord {
  id: string;
  projectId: string;
  name: LocalizedTextDto;
  order: number;
  updatedAt: string;
}

export interface FeatureGroupCreateRequest {
  id?: string;
  name: LocalizedTextDto;
  order?: number;
}

export interface FeatureGroupUpdateRequest {
  name?: LocalizedTextDto;
  order?: number;
}

export interface FeatureGroupsBulkPutRequest {
  groups: Array<{
    id: string;
    name: LocalizedTextDto;
    order: number;
  }>;
}

export interface FeatureGroupsListResponse {
  groups: FeatureGroupRecord[];
}

export interface FeatureGroupResponse {
  group: FeatureGroupRecord;
}

// ---- Requirement Rich Draft Metadata & Feishu Doc Link ----

export interface WorkbenchRequirementSectionDto {
  id: string;
  key: string;
  title: LocalizedTextDto;
  body: LocalizedTextDto;
  keywords?: string[];
}

export type RequirementFeishuSyncState = 'synced' | 'drifted' | 'readonly';

export interface RequirementFeishuDocMetaDto {
  token: string;
  url: string;
  title?: string | null;
  spaceId?: string;
  syncedAt?: string;
  syncState?: RequirementFeishuSyncState;
}

export interface RequirementsDraftSaveRequest {
  /** Raw Markdown draft; if omitted when `sections` is provided, daemon renders Markdown from `sections`. */
  content?: string;
  /** Optimistic concurrency check against current `contentSha256` (null when draft does not exist yet). */
  expectedContentSha256?: string | null;
  titleI18n?: LocalizedTextDto;
  groupId?: string | null;
  sections?: WorkbenchRequirementSectionDto[];
  draftPrototypeData?: Record<string, Record<string, unknown>>;
  feishuDoc?: RequirementFeishuDocMetaDto | null;
}

// ---- Draft Checkpoints ----

export type DraftCheckpointTrigger = 'ai_chat' | 'manual_edit' | 'rollback' | 'lock';

export interface DraftCheckpointDto {
  id: string;
  projectId: string;
  reqId: string;
  label: string;
  summary: string;
  trigger: DraftCheckpointTrigger;
  sectionsSnapshot: WorkbenchRequirementSectionDto[];
  prototypeDataSnapshot: Record<string, Record<string, unknown>>;
  pinsSnapshot: WorkbenchPinDto[];
  draftMarkdown?: string | null;
  feishuSynced: boolean;
  rolledBack?: boolean;
  createdAt: string;
}

export interface DraftCheckpointCreateRequest {
  label: string;
  summary?: string;
  trigger?: DraftCheckpointTrigger;
  sectionsSnapshot: WorkbenchRequirementSectionDto[];
  prototypeDataSnapshot?: Record<string, Record<string, unknown>>;
  /** Defaults to the current pins of this requirement. */
  pinsSnapshot?: WorkbenchPinDto[];
  draftMarkdown?: string | null;
  feishuSynced?: boolean;
}

export interface DraftCheckpointsListResponse {
  checkpoints: DraftCheckpointDto[];
}

export interface DraftCheckpointResponse {
  checkpoint: DraftCheckpointDto;
}

export interface DraftCheckpointRollbackRequest {
  expectedContentSha256?: string | null;
}

export interface DraftCheckpointRollbackResponse {
  checkpoint: DraftCheckpointDto;
  rollbackCheckpoint?: DraftCheckpointDto;
  status: RequirementsStatusResponse;
}

// ---- Workbench Project Memory ----

export interface WorkbenchMemoryCreateRequest {
  title: LocalizedTextDto;
  description: LocalizedTextDto;
}

export interface WorkbenchMemoryDto extends WorkbenchMemoryCreateRequest {
  id: string;
  projectId: string;
  source: 'manual';
  updatedAt: string;
}

export interface WorkbenchMemoryListResponse {
  memories: WorkbenchMemoryDto[];
}

export interface WorkbenchMemoryResponse {
  memory: WorkbenchMemoryDto;
}

// ---- Workbench Pins & Reply Threads ----

export interface PinReplyDto {
  id: string;
  pinId: string;
  author: string;
  authorMemberId?: string;
  body: string;
  createdAt: string;
}

export interface WorkbenchPinUiStateDto {
  tab?: 'list' | 'config';
  openRowIndex?: number | null;
  variantOpen?: boolean;
  anchor?: WorkbenchPinAnchorDto;
  [key: string]: unknown;
}

export interface WorkbenchPinAnchorDto {
  path: number[];
  tag: string;
  elementId?: string;
  signature?: string;
  x: number;
  y: number;
}

export function readWorkbenchPinAnchor(value: unknown): WorkbenchPinAnchorDto | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { path, tag, elementId, signature, x, y } = value as Partial<WorkbenchPinAnchorDto>;
  if (!Array.isArray(path) || path.length > 48 || !Array.from(path).every((part) => Number.isInteger(part) && part >= 0)
    || typeof tag !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/u.test(tag)
    || (elementId !== undefined && (typeof elementId !== 'string' || elementId.length > 128))
    || (signature !== undefined && (typeof signature !== 'string' || !/^[a-f0-9]{1,8}$/u.test(signature)))
    || typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1
    || typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 1) return undefined;
  return { path, tag, ...(elementId === undefined ? {} : { elementId }), ...(signature === undefined ? {} : { signature }), x, y };
}

export interface WorkbenchPinDto {
  id: string;
  projectId: string;
  reqId: string;
  screenId: string;
  pinNumber: number;
  layerId: string;
  layerLabel: LocalizedTextDto | string;
  groupName?: LocalizedTextDto;
  screenName?: LocalizedTextDto;
  uiState: WorkbenchPinUiStateDto | string;
  xPct: number;
  yPct: number;
  body: string;
  author: string;
  authorMemberId?: string;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: PinReplyDto[];
}

export interface WorkbenchPinCreateRequest {
  id?: string;
  reqId: string;
  screenId: string;
  layerId?: string;
  layerLabel: LocalizedTextDto | string;
  groupName?: LocalizedTextDto;
  screenName?: LocalizedTextDto;
  uiState?: WorkbenchPinUiStateDto | string;
  xPct: number;
  yPct: number;
  body: string;
  author?: string;
}

export interface WorkbenchPinUpdateRequest {
  resolved?: boolean;
  body?: string;
  xPct?: number;
  yPct?: number;
  layerId?: string;
  layerLabel?: LocalizedTextDto | string;
  uiState?: WorkbenchPinUiStateDto | string;
}

export interface PinReplyCreateRequest {
  body: string;
  author?: string;
}

export interface WorkbenchPinsListResponse {
  pins: WorkbenchPinDto[];
}

export interface WorkbenchPinResponse {
  pin: WorkbenchPinDto;
}

export interface PinReplyResponse {
  reply: PinReplyDto;
  pin: WorkbenchPinDto;
}

export interface WorkbenchPinDeleteResponse extends OkResponse {}

// ---- Share Links ----

export type ShareLinkAccess = 'team' | 'public';

export type ShareLinkVersionMode = 'latest' | 'locked';

export interface ShareLinkDto {
  fig?: boolean;
  /** No file previews, including on future updates. Public links only show confirmed text. */
  documentOnly?: boolean;
  /** No document or prototype was published. */
  overviewOnly?: boolean;
  id: string;
  token: string;
  projectId: string;
  reqId?: string;
  screenId?: string;
  access: ShareLinkAccess;
  versionMode?: ShareLinkVersionMode;
  lockedVersion?: number | null;
  url: string;
  expiresAt: string;
  createdAt: string;
  createdBy?: string;
}

export interface ShareLinkCreateRequest {
  fig?: boolean;
  /** Share just the requirement, excluding project files. Only confirmed text can be public. */
  documentOnly?: boolean;
  /** Omit for a team link that shares only project prototypes. */
  reqId?: string;
  screenId?: string;
  access: ShareLinkAccess;
  /** Choose whether the link dynamically follows latest updates ('latest') or freezes a snapshot ('locked'). */
  versionMode?: ShareLinkVersionMode;
  /** Optional confirmed requirement version number to freeze when `versionMode` is 'locked'. */
  lockedVersion?: number | null;
  /** Explicitly publish the confirmed requirement and selected prototype from one saved project version. */
  publishPreview?: boolean;
  /** TTL in hours (server-bounded, e.g. default 168h = 7d) or explicit ISO timestamp `expiresAt`. */
  ttlHours?: number;
  expiresAt?: string;
}

export interface ShareLinksListResponse {
  shareLinks: ShareLinkDto[];
}

export interface ShareLinkResponse {
  shareLink: ShareLinkDto;
}

export interface ShareLinkResolveResponse {
  fig?: Pick<import('./fig-prototype.js').FigPrototype, 'screens' | 'states' | 'revision' | 'source'>;
  /** Visual overrides for the selected page of a live team link only. */
  previewChanges?: import('./fig-prototype.js').FigChange[];
  shareLink: ShareLinkDto;
  project: { id: string; name: string };
  requirement: RequirementSummary | null;
  status: RequirementsStatusResponse | null;
  previewUrl: string | null;
  pages: string[];
  /** Selected preview page. Team links may include pins for this requirement and page. */
  selectedPage?: string;
  pins?: WorkbenchPinDto[];
  /** A frozen public requirement document. The live status and discussion are excluded. */
  publicRequirement?: { title: string; version: number; markdown: string };
  /** The saved document a team member chose to share. A null version is a saved draft. */
  teamRequirement?: { title: string; version: number | null; markdown: string };
}

// ---- Workbench SSE Events (multiplexed onto /api/projects/:id/events) ----

export interface WorkbenchFeatureGroupsChangedSsePayload {
  type: 'feature-groups-changed';
  projectId: string;
  at: number;
}

export interface WorkbenchCheckpointChangedSsePayload {
  type: 'checkpoint-changed';
  projectId: string;
  reqId: string;
  checkpointId?: string;
  action: 'created' | 'rolled_back';
  at: number;
}

export interface WorkbenchPinChangedSsePayload {
  type: 'pin-changed';
  projectId: string;
  reqId?: string;
  screenId?: string;
  pinId?: string;
  action: 'created' | 'updated' | 'replied' | 'deleted';
  at: number;
}

export interface WorkbenchShareLinkChangedSsePayload {
  type: 'share-link-changed';
  projectId: string;
  shareLinkId?: string;
  action: 'created' | 'deleted';
  at: number;
}

export type WorkbenchProjectSsePayload =
  | WorkbenchFeatureGroupsChangedSsePayload
  | WorkbenchCheckpointChangedSsePayload
  | WorkbenchPinChangedSsePayload
  | WorkbenchShareLinkChangedSsePayload;

export const WORKBENCH_PROJECT_EVENTS = [
  'requirements-changed',
  'feature-groups-changed',
  'checkpoint-changed',
  'pin-changed',
  'share-link-changed',
] as const;

export type WorkbenchProjectEventName = (typeof WORKBENCH_PROJECT_EVENTS)[number];

// ---- Pure Type Guards & Markdown Synthesis ----

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isLocalizedTextDto(value: unknown): value is LocalizedTextDto {
  if (!isPlainRecord(value)) return false;
  return typeof value.zh === 'string' && typeof value.en === 'string';
}

export function isWorkbenchRequirementSectionDto(value: unknown): value is WorkbenchRequirementSectionDto {
  if (!isPlainRecord(value)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (typeof value.key !== 'string' || value.key.length === 0) return false;
  if (!isLocalizedTextDto(value.title) || !isLocalizedTextDto(value.body)) return false;
  if (value.keywords !== undefined && (!Array.isArray(value.keywords) || !value.keywords.every((k) => typeof k === 'string'))) {
    return false;
  }
  return true;
}

export function isRequirementFeishuDocMetaDto(value: unknown): value is RequirementFeishuDocMetaDto {
  if (!isPlainRecord(value)) return false;
  if (typeof value.token !== 'string' || value.token.length === 0) return false;
  if (typeof value.url !== 'string' || value.url.length === 0) return false;
  if (value.title !== undefined && value.title !== null && typeof value.title !== 'string') return false;
  if (value.spaceId !== undefined && typeof value.spaceId !== 'string') return false;
  if (value.syncedAt !== undefined && typeof value.syncedAt !== 'string') return false;
  if (value.syncState !== undefined && value.syncState !== 'synced' && value.syncState !== 'drifted' && value.syncState !== 'readonly') {
    return false;
  }
  return true;
}

export function isDraftPrototypeData(value: unknown): value is Record<string, Record<string, unknown>> {
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((entry) => isPlainRecord(entry));
}

export function renderWorkbenchSectionsToMarkdown(
  title: string,
  sections: readonly WorkbenchRequirementSectionDto[],
): string {
  const cleanTitle = title.trim() || 'Requirements';
  const parts: string[] = [`# ${cleanTitle}`];
  for (const sec of sections) {
    const secTitle = (sec.title.zh || sec.title.en || sec.key || sec.id).trim();
    const secBody = (sec.body.zh || sec.body.en || '').trim();
    parts.push(`## ${secTitle}\n${secBody}`);
  }
  return `${parts.join('\n\n')}\n`;
}
