// ---------------------------------------------------------------------------
// Feishu documents as the requirement store — Step 3 product routes:
// preview-before-write, confirmed write, doc read + drift, and confirm freeze
// (specs/current/feishu-requirements.md §3a, §4, §5, §7).
//
// `RequirementFeishuBinding` lives in `requirement.json` (git-tracked, agent-
// readable) and NEVER carries tokens, open_ids/union_ids, write fingerprints,
// status block ids, comment bodies, or document text.
// ---------------------------------------------------------------------------

import type {
  FeishuDocRef,
  FeishuDocSection,
  FeishuDocWriteResult,
  FeishuPlanStep,
  FeishuSectionAction,
} from './feishu-docs.js';
import type { RequirementsSection } from './requirements-doc.js';

export interface RequirementFeishuVersionBinding {
  version: number;
  nodeToken: string;
  docToken: string;
  url: string | null;
}

/**
 * Non-sensitive Feishu document binding persisted in `requirement.json.feishu` (§4).
 * Never carries tokens, open_ids/union_ids, fingerprints, status block ids, or doc text.
 */
export interface RequirementFeishuBinding {
  spaceId: string;
  nodeToken: string;
  docToken: string;
  url: string | null;
  title: string;
  versions: RequirementFeishuVersionBinding[];
}

const FORBIDDEN_BINDING_KEYS = new Set([
  'accessToken', 'refreshToken', 'appSecret', 'deviceCode', 'token',
  'openId', 'open_id', 'unionId', 'union_id',
  'fingerprints', 'sections', 'statusBlockId', 'status_block_id',
  'markdown', 'comments', 'content',
]);

function isVersionBinding(value: unknown): value is RequirementFeishuVersionBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (FORBIDDEN_BINDING_KEYS.has(key)) return false;
  }
  return Number.isInteger(r.version) && (r.version as number) > 0
    && typeof r.nodeToken === 'string' && r.nodeToken.length > 0
    && typeof r.docToken === 'string' && r.docToken.length > 0
    && (r.url === null || typeof r.url === 'string');
}

export function isRequirementFeishuBinding(value: unknown): value is RequirementFeishuBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (FORBIDDEN_BINDING_KEYS.has(key)) return false;
  }
  return typeof r.spaceId === 'string' && r.spaceId.length > 0
    && typeof r.nodeToken === 'string' && r.nodeToken.length > 0
    && typeof r.docToken === 'string' && r.docToken.length > 0
    && (r.url === null || typeof r.url === 'string')
    && typeof r.title === 'string'
    && Array.isArray(r.versions) && r.versions.every(isVersionBinding);
}

/** Strips any unexpected fields so only the non-sensitive §4 binding is persisted. */
export function pickRequirementFeishuBinding(raw: unknown): RequirementFeishuBinding | null {
  if (!isRequirementFeishuBinding(raw)) return null;
  return {
    spaceId: raw.spaceId,
    nodeToken: raw.nodeToken,
    docToken: raw.docToken,
    url: raw.url,
    title: raw.title,
    versions: raw.versions.map((v) => ({
      version: v.version,
      nodeToken: v.nodeToken,
      docToken: v.docToken,
      url: v.url,
    })),
  };
}

/** Extended header metadata recorded in frozen `v<n>.md` files when confirming a Feishu-backed requirement (§7). */
export interface RequirementsVersionFeishuMeta {
  docToken: string;
  revision: number | null;
  sections: Record<string, string>;
}

export function isRequirementsVersionFeishuMeta(value: unknown): value is RequirementsVersionFeishuMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (typeof r.docToken !== 'string' || r.docToken.length === 0) return false;
  if (!(r.revision === null || (typeof r.revision === 'number' && Number.isFinite(r.revision)))) return false;
  if (!r.sections || typeof r.sections !== 'object' || Array.isArray(r.sections)) return false;
  return Object.values(r.sections as Record<string, unknown>).every((v) => typeof v === 'string');
}

/** Retryable warning surfaced when Git confirmation succeeded but Feishu snapshot or status update failed (§7). */
export interface RequirementsFeishuWarning {
  code: string;
  message: string;
  retryable: boolean;
  failedOps: Array<'snapshot' | 'status'>;
}

export function projectRequirementFeishuPreviewPath(projectId: string, reqId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/requirements/${encodeURIComponent(reqId)}/feishu/preview`;
}

export function projectRequirementFeishuWritePath(projectId: string, reqId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/requirements/${encodeURIComponent(reqId)}/feishu/write`;
}

export function projectRequirementFeishuDocPath(projectId: string, reqId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/requirements/${encodeURIComponent(reqId)}/feishu/doc`;
}

/** `POST /api/projects/:id/requirements/:reqId/feishu/preview` */
export interface FeishuRequirementPreviewRequest {
  markdown?: string;
  fromDraft?: boolean;
}

export interface FeishuRequirementPreviewResponse {
  willCreateDoc: boolean;
  doc: FeishuDocRef | null;
  target: { spaceId: string; parentNodeToken: string } | null;
  revision: number | null;
  plan: FeishuPlanStep[];
  outcomes: Array<{ key: string; heading: string; action: FeishuSectionAction }>;
  conflicts: FeishuDocWriteResult['conflicts'];
  warnings: string[];
  proposedSections: RequirementsSection[];
  currentSections: FeishuDocSection[];
}

/** `POST /api/projects/:id/requirements/:reqId/feishu/write` */
export interface FeishuRequirementWriteRequest {
  markdown?: string;
  fromDraft?: boolean;
  writeId?: string;
}

export interface FeishuRequirementWriteResponse {
  created: boolean;
  feishu: RequirementFeishuBinding;
  doc: FeishuDocRef;
  revision: number | null;
  sections: FeishuDocSection[];
  outcomes: Array<{ key: string; heading: string; action: FeishuSectionAction }>;
  conflicts: FeishuDocWriteResult['conflicts'];
  warnings: string[];
  partial: boolean;
  error: string | null;
  statusBlockId: string | null;
  contentSha256: string;
}

export interface FeishuRequirementDriftSection {
  key: string;
  heading: string;
  change: 'added' | 'removed' | 'changed';
}

export interface FeishuRequirementDrift {
  /** Whether the confirmed version contains Feishu fingerprints to compare. */
  checked?: boolean;
  drifted: boolean;
  confirmedVersion: number | null;
  changedSections: FeishuRequirementDriftSection[];
}

export interface FeishuRequirementSnapshotDrift {
  version: number;
  checked: boolean;
  missing: boolean;
  drifted: boolean;
  changedSections: FeishuRequirementDriftSection[];
  error?: string;
}

/** `GET /api/projects/:id/requirements/:reqId/feishu/doc` */
export interface FeishuRequirementDocResponse {
  /** A paired development project can record a local version without any upstream write. */
  localConfirmationOnly?: true;
  feishu: RequirementFeishuBinding;
  doc: FeishuDocRef;
  revision: number | null;
  markdown: string;
  contentSha256: string;
  sections: FeishuDocSection[];
  statusBlockId: string | null;
  blockCount: number;
  drift: FeishuRequirementDrift;
  snapshotDrift: FeishuRequirementSnapshotDrift | null;
}
