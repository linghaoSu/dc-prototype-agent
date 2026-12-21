// ---------------------------------------------------------------------------
// Feishu documents as the requirement store — specs/current/feishu-requirements.md.
//
// Step 1: user authorization (the second scan) → `FeishuAuthorizeSession`.
// Step 2: named document operations the hub runs as the signed-in user →
// `POST /api/user/feishu/docs/:op`. No shape here carries a Feishu token,
// app secret or device code. The hub cannot import this package; its
// `feishu-doc-ops.ts` / `feishu-docs.ts` mirror these names and shapes.
// ---------------------------------------------------------------------------

import type { ApiErrorCode } from '../errors.js';

/** `POST` starts the second scan; `GET|DELETE …/:id` reads or cancels it. */
export const USER_FEISHU_AUTHORIZE_PATH = '/api/user/feishu/authorize';
export const FEISHU_WORKBENCH_EXTENSION_SCOPES = {
  tickets: ['task:task:read', 'task:task:write'],
  intake: ['im:chat:readonly', 'im:message:readonly'],
} as const;

export type FeishuAuthorizationExtension = keyof typeof FEISHU_WORKBENCH_EXTENSION_SCOPES;

export function isFeishuAuthorizationExtension(value: unknown): value is FeishuAuthorizationExtension {
  return value === 'tickets' || value === 'intake';
}

/** `POST /api/user/feishu/docs/:op` — one of `FEISHU_DOC_OPS` (the `od feishu doc` debug surface). */
export const USER_FEISHU_DOCS_PATH = '/api/user/feishu/docs';
/** Hub admins: `GET` lists, `POST` adds, `DELETE` removes a `{ spaceId, parentNodeToken? }` entry. */
export const ADMIN_FEISHU_WRITE_ALLOWLIST_PATH = '/api/admin/feishu/write-allowlist';
/** `GET|PUT /api/projects/:id/feishu/target` — the project's requirement-document location. */
export function projectFeishuTargetPath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/feishu/target`;
}

/** Where this environment may write (spec §3a). Empty = every write refused. `parentNodeToken: null` = the whole space. */
export interface FeishuWriteAllowEntry {
  spaceId: string;
  parentNodeToken: string | null;
  /** `config`: `FEISHU_WRITE_ALLOWLIST` (read-only); `admin`: added through the admin API. */
  source: 'config' | 'admin';
  addedBy: string | null;
  addedAt: string | null;
}

export interface FeishuWriteAllowlist {
  entries: FeishuWriteAllowEntry[];
  /** `FEISHU_WRITE_DRY_RUN=1`: every write is a dry run. */
  dryRunForced: boolean;
}

/** A team wiki space + parent node (never `my_library`), inside the allow-list. */
export interface FeishuProjectTargetResponse {
  projectKey: string;
  target: {
    spaceId: string;
    parentNodeToken: string;
    setAt: string;
    /** Optional display metadata resolved with the reader's Feishu identity. */
    spaceName?: string;
    folderLabel?: string;
  } | null;
}

export interface FeishuProjectTargetRequest {
  spaceId: string;
  parentNodeToken: string;
}

/** What a dry run would do; never document text. */
export interface FeishuPlanStep {
  action: 'create_node' | 'reuse_node' | 'insert_blocks' | 'delete_blocks' | 'rename_heading' | 'update_block' | 'create_status' | 'replace_status' | 'comment' | 'reply' | 'resolve_comment' | 'copy_blocks';
  section?: string;
  blocks?: number;
  spaceId?: string;
  parentNodeToken?: string | null;
  title?: string;
}

export interface FeishuDryRunResult {
  dryRun: true;
  plan: FeishuPlanStep[];
}

/** Why the hub refused a write (`FEISHU_WRITE_NOT_ALLOWED` details.reason). */
export type FeishuWriteRefusal = 'allowlist_empty' | 'outside_allowlist' | 'unregistered_doc' | 'personal_library';

export type FeishuAuthorizeStatus = 'pending' | 'completed' | 'expired' | 'failed' | 'cancelled';
/** `wrong_person`: someone other than the linked Feishu user scanned; `linked_elsewhere`: that person is linked to another account. */
export type FeishuAuthorizeFailure = 'denied' | 'wrong_person' | 'linked_elsewhere' | 'feishu_error';

export interface FeishuAuthorizeSession {
  id: string;
  status: FeishuAuthorizeStatus;
  /** While pending: the authorization page to encode in the QR code. */
  qrUrl: string | null;
  expiresAt: string;
  intervalSec: number;
  error: FeishuAuthorizeFailure | null;
}

/** An authorization page: https on a Feishu or Lark host, nothing else. */
export function isFeishuAuthorizeUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (/(^|\.)feishu\.cn$/.test(url.hostname) || /(^|\.)larksuite\.com$/.test(url.hostname));
  } catch {
    return false;
  }
}

export function pickFeishuAuthorizeSession(raw: unknown): FeishuAuthorizeSession | null {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!r || typeof r.id !== 'string') return null;
  const statuses: readonly FeishuAuthorizeStatus[] = ['pending', 'completed', 'expired', 'failed', 'cancelled'];
  const errors: readonly FeishuAuthorizeFailure[] = ['denied', 'wrong_person', 'linked_elsewhere', 'feishu_error'];
  if (!statuses.includes(r.status as FeishuAuthorizeStatus)) return null;
  return {
    id: r.id,
    status: r.status as FeishuAuthorizeStatus,
    qrUrl: isFeishuAuthorizeUrl(r.qrUrl) ? r.qrUrl : null,
    expiresAt: typeof r.expiresAt === 'string' ? r.expiresAt : '',
    intervalSec: typeof r.intervalSec === 'number' && r.intervalSec > 0 ? r.intervalSec : 5,
    error: errors.includes(r.error as FeishuAuthorizeFailure) ? (r.error as FeishuAuthorizeFailure) : null,
  };
}

export const FEISHU_DOC_OPS = [
  'spaces',
  'nodes',
  'create',
  'meta',
  'read',
  'write',
  'update-block',
  'status',
  'comments',
  'comment-create',
  'comment-reply',
  'comment-resolve',
  'snapshot',
  'children',
] as const;

export type FeishuDocOp = (typeof FEISHU_DOC_OPS)[number];

export function isFeishuDocOp(value: unknown): value is FeishuDocOp {
  return typeof value === 'string' && (FEISHU_DOC_OPS as readonly string[]).includes(value);
}

// ---- request bodies ------------------------------------------------------------------

/** A wiki node token, a docx token, or a Feishu URL to either. */
export type FeishuDocRefInput = string;

export interface FeishuDocsRequests {
  spaces: { pageToken?: string };
  nodes: { spaceId: string; parentNodeToken?: string; pageToken?: string };
  /**
   * Product path: `project` (+ `req`) → under the project's configured location.
   * Debug path: an explicit `spaceId` (+ parent). Both must be in the allow-list.
   * Every write op also takes `dryRun?: true`.
   */
  create: ({ project: string; req?: string } | { spaceId: string; parentNodeToken?: string }) & { title: string; dryRun?: boolean };
  meta: { doc: FeishuDocRefInput };
  read: { doc: FeishuDocRefInput };
  /** The hub keeps what it last wrote (spec §4); callers send no base and no status block id. */
  write: { doc: FeishuDocRefInput; markdown: string; writeId?: string; dryRun?: boolean };
  'update-block': { doc: FeishuDocRefInput; blockId: string; text: string };
  status: { doc: FeishuDocRefInput; state: 'draft' | 'confirmed' | 'changed'; version?: number; confirmUrl?: string };
  comments: { doc: FeishuDocRefInput; includeSolved?: boolean };
  'comment-create': { doc: FeishuDocRefInput; text: string };
  'comment-reply': { doc: FeishuDocRefInput; commentId: string; text: string };
  'comment-resolve': { doc: FeishuDocRefInput; commentId: string; solved?: boolean };
  /** Idempotent per (document, title). */
  snapshot: { doc: FeishuDocRefInput; title: string; lockedLine?: string };
  children: { doc: FeishuDocRefInput };
}

// ---- results -------------------------------------------------------------------------

export interface FeishuDocRef {
  spaceId: string | null;
  nodeToken: string | null;
  docToken: string;
  title: string;
  url: string | null;
  revision: number | null;
  hasChild: boolean;
}

export interface FeishuWikiSpace {
  spaceId: string;
  name: string;
  description: string;
}

export interface FeishuWikiNode {
  spaceId: string;
  nodeToken: string;
  objToken: string;
  objType: string;
  title: string;
  hasChild: boolean;
  parentNodeToken: string | null;
}

export interface FeishuDocSection {
  key: string;
  headingBlockId: string | null;
  heading: string;
  level: number | null;
  fp: string;
}

export interface FeishuDocRead {
  doc: FeishuDocRef;
  revision: number | null;
  /** Untrusted content: wrap before handing it to an agent. */
  markdown: string;
  sections: FeishuDocSection[];
  statusBlockId: string | null;
  blockCount: number;
}

export type FeishuSectionAction = 'unchanged' | 'replaced' | 'inserted' | 'deleted' | 'kept_human' | 'conflict' | 'kept';
/** `human_edit`: changed in Feishu since our last write; `lossy`: holds content Markdown cannot carry (image, embedded sheet…); `no_base`: never written by us; `moved`: blocks moved while writing. */
export type FeishuWriteConflictReason = 'human_edit' | 'lossy' | 'no_base' | 'moved';

export interface FeishuDocWriteResult {
  dryRun?: boolean;
  plan?: FeishuPlanStep[];
  doc: FeishuDocRef;
  revision: number | null;
  /** The document's sections after the write (informational; never a base for a later write). */
  sections: FeishuDocSection[];
  outcomes: Array<{ key: string; heading: string; action: FeishuSectionAction }>;
  /** Kept as it is in the document; the agent's text for that section is here. */
  conflicts: Array<{ key: string; heading: string; reason: FeishuWriteConflictReason; agentMarkdown: string; docMarkdown: string }>;
  warnings: string[];
  partial: boolean;
  error: string | null;
}

export interface FeishuDocComment {
  commentId: string;
  solved: boolean;
  quote: string | null;
  createdAt: string | null;
  replies: Array<{ replyId: string; userId: string | null; text: string; createdAt: string | null }>;
}

export interface FeishuDocsResults {
  spaces: { items: FeishuWikiSpace[]; pageToken: string | null };
  nodes: { items: FeishuWikiNode[]; pageToken: string | null };
  create: FeishuDocRef;
  meta: FeishuDocRef;
  read: FeishuDocRead;
  write: FeishuDocWriteResult;
  'update-block': { revision: number | null };
  status: { statusBlockId: string; revision: number | null };
  comments: { items: FeishuDocComment[] };
  'comment-create': { commentId: string };
  'comment-reply': { replyId: string };
  'comment-resolve': { solved: boolean };
  snapshot: { node: FeishuDocRef; copied: number; placeholders: number; reused: boolean };
  children: { items: FeishuWikiNode[] };
}

/** Hub `error` → daemon API error. */
export const FEISHU_DOC_ERROR_CODES = {
  feishu_not_linked: { status: 409, code: 'FEISHU_NOT_LINKED' },
  feishu_needs_auth: { status: 409, code: 'FEISHU_NEEDS_AUTH' },
  feishu_not_app_link: { status: 409, code: 'FEISHU_NOT_APP_LINK' },
  feishu_link_needs_reauth: { status: 409, code: 'FEISHU_NEEDS_AUTH' },
  feishu_doc_not_found: { status: 404, code: 'FEISHU_DOC_NOT_FOUND' },
  feishu_doc_forbidden: { status: 403, code: 'FEISHU_DOC_FORBIDDEN' },
  feishu_rate_limited: { status: 429, code: 'FEISHU_RATE_LIMITED' },
  rate_limited: { status: 429, code: 'FEISHU_RATE_LIMITED' },
  feishu_unavailable: { status: 503, code: 'FEISHU_UNAVAILABLE' },
  feishu_invalid_request: { status: 400, code: 'FEISHU_INVALID_REQUEST' },
  feishu_doc_too_large: { status: 413, code: 'FEISHU_DOC_TOO_LARGE' },
  feishu_write_not_allowed: { status: 403, code: 'FEISHU_WRITE_NOT_ALLOWED' },
  feishu_project_target_missing: { status: 409, code: 'FEISHU_PROJECT_TARGET_MISSING' },
  admin_required: { status: 403, code: 'FORBIDDEN' },
  control_key_required: { status: 403, code: 'FORBIDDEN' },
  feishu_not_configured: { status: 404, code: 'FEISHU_NOT_CONFIGURED' },
  feishu_exchange_failed: { status: 502, code: 'FEISHU_EXCHANGE_FAILED' },
  feishu_onboard_not_found: { status: 404, code: 'FEISHU_ONBOARD_NOT_FOUND' },
} as const satisfies Record<string, { status: number; code: ApiErrorCode }>;

export type FeishuDocHubErrorCode = keyof typeof FEISHU_DOC_ERROR_CODES;
