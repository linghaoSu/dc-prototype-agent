import { createHash } from 'node:crypto';

/**
 * Format a deterministic RFC 4122 v4-shaped UUID from arbitrary inputs.
 * Feishu `docx/v1` write endpoints strictly require `client_token` to be a 36-char UUID.
 */
function deterministicUuid(...parts: unknown[]): string {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

import type { FeishuConfig } from './config.js';
import { createFeishuHttp, FeishuUnavailableError, type FeishuHttp, type FeishuHttpMethod } from './feishu-client.js';
import {
  BLOCK,
  bodyFingerprint,
  COPYABLE_TYPES,
  fingerprint,
  headingMatchKey,
  indexBlocks,
  insertable,
  markdownToBlocks,
  placeholderTextBlock,
  PREAMBLE_KEY,
  renderBlocks,
  sectionize,
  STATUS_MARKER,
  textElements,
  type ConvertedBlocks,
  type FeishuBlock,
  type Section,
} from './feishu-doc-markdown.js';
import type { FeishuLinkService } from './feishu-link-service.js';
import type { FeishuDocRegistration, FeishuDocSectionBase, FeishuDocState, FeishuLinkStore, FeishuProjectTarget, FeishuTenantBrand } from './feishu-link-store.js';
import { feishuHostsFor } from './feishu-user-auth.js';
import type { AuditInput } from './store.js';

/**
 * Hub document service (specs/current/feishu-requirements.md §3, §5, §9).
 * Every Feishu document call happens here, as the authenticated user; the
 * daemon names an operation and receives content. No token leaves this file
 * except in the `Authorization` header of a Feishu request.
 */

export type FeishuDocErrorCode =
  | 'feishu_not_linked'
  | 'feishu_needs_auth'
  | 'feishu_doc_not_found'
  | 'feishu_doc_forbidden'
  | 'feishu_rate_limited'
  | 'feishu_unavailable'
  | 'feishu_invalid_request'
  | 'feishu_doc_too_large'
  | 'feishu_write_not_allowed'
  | 'feishu_project_target_missing';

const ERROR_STATUS: Record<FeishuDocErrorCode, number> = {
  feishu_not_linked: 409,
  feishu_needs_auth: 409,
  feishu_doc_not_found: 404,
  feishu_doc_forbidden: 403,
  feishu_rate_limited: 429,
  feishu_unavailable: 503,
  feishu_invalid_request: 400,
  feishu_doc_too_large: 413,
  feishu_write_not_allowed: 403,
  feishu_project_target_missing: 409,
};

export class FeishuDocError extends Error {
  readonly status: number;
  constructor(
    readonly code: FeishuDocErrorCode,
    readonly detail: { feishuCode?: number | null; reason?: string; missing?: string[]; retryAfterSec?: number } = {},
  ) {
    super(code);
    this.name = 'FeishuDocError';
    this.status = ERROR_STATUS[code];
  }
}

/** Feishu error codes by meaning (official error-code pages; see spec §10 — partly assumed). */
const RATE_LIMIT_CODES = new Set([99991400, 1770031]);
const TOKEN_INVALID_CODES = new Set([99991663, 99991668, 99991677, 99991661]);
const MISSING_SCOPE_CODES = new Set([99991672, 99991679, 99991676]);
const FORBIDDEN_CODES = new Set([1770032, 131006, 1063002, 1069902, 91204, 1254302]);
const NOT_FOUND_CODES = new Set([1770002, 131005, 1063005, 1061007, 1254040]);

const DOC_TIMEOUT_MS = 10_000;
const CONVERT_TIMEOUT_MS = 60_000;
const MAX_DOC_BODY_BYTES = 8 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
/** Blocks one read may return (20 pages of 500). */
export const MAX_DOC_BLOCKS = 10_000;
/** `…/descendant` accepts at most this many blocks per call (official limit 1000; kept under). */
const MAX_DESCENDANTS_PER_CALL = 500;
/** Per-user budget towards Feishu: requests per rolling second. */
export const FEISHU_DOC_RATE_PER_SEC = 8;

export interface DocRef {
  spaceId: string | null;
  nodeToken: string | null;
  docToken: string;
  title: string;
  url: string | null;
  revision: number | null;
  hasChild: boolean;
}

export interface WikiSpace {
  spaceId: string;
  name: string;
  description: string;
}

export interface WikiNode {
  spaceId: string;
  nodeToken: string;
  objToken: string;
  objType: string;
  title: string;
  hasChild: boolean;
  parentNodeToken: string | null;
}

export interface SectionView {
  key: string;
  headingBlockId: string | null;
  heading: string;
  level: number | null;
  fp: string;
}

export interface DocRead {
  doc: DocRef;
  revision: number | null;
  markdown: string;
  sections: SectionView[];
  statusBlockId: string | null;
  blockCount: number;
}

export interface WriteInput {
  doc: string;
  markdown: string;
  dryRun?: boolean;
  /** Idempotency seed (retries of the same write reuse it). What was last written is kept by the hub. */
  writeId?: string;
}

/** `human_edit`: changed in Feishu since our last write; `lossy`: holds content Markdown cannot carry; `no_base`: we never wrote it; `moved`: blocks moved while writing. */
export type WriteConflictReason = 'human_edit' | 'lossy' | 'no_base' | 'moved';

export interface SectionOutcome {
  key: string;
  heading: string;
  action: 'unchanged' | 'replaced' | 'inserted' | 'deleted' | 'kept_human' | 'conflict' | 'kept';
}

export interface WriteResult {
  /** True when nothing was sent to Feishu (`plan` says what would have been). */
  dryRun?: boolean;
  plan?: PlanStep[];
  doc: DocRef;
  revision: number | null;
  /** The document's sections after the write (informational; the hub keeps the write base). */
  sections: SectionView[];
  outcomes: SectionOutcome[];
  conflicts: Array<{ key: string; heading: string; reason: WriteConflictReason; agentMarkdown: string; docMarkdown: string }>;
  warnings: string[];
  /** A step failed; `error` names it. Applied steps stay applied; re-run to converge. */
  partial: boolean;
  error: FeishuDocErrorCode | null;
}

export interface CommentView {
  commentId: string;
  solved: boolean;
  quote: string | null;
  createdAt: string | null;
  replies: Array<{ replyId: string; userId: string | null; text: string; createdAt: string | null }>;
}

export type DocStatusState = 'draft' | 'confirmed' | 'changed';

/** What a write would do (spec §3a dry run); never contains document text. */
export interface PlanStep {
  action: 'create_node' | 'reuse_node' | 'insert_blocks' | 'delete_blocks' | 'rename_heading' | 'update_block' | 'create_status' | 'replace_status' | 'comment' | 'reply' | 'resolve_comment' | 'copy_blocks';
  section?: string;
  blocks?: number;
  spaceId?: string;
  parentNodeToken?: string | null;
  title?: string;
}

export interface DryRunResult {
  dryRun: true;
  plan: PlanStep[];
}

/** Why a write is refused by the hard guards (spec §3a). */
export type WriteRefusal = 'allowlist_empty' | 'outside_allowlist' | 'unregistered_doc' | 'personal_library';

/** Project + requirement a write is made for (audit; product create). */
export interface WriteContext {
  dryRun?: boolean;
}

export interface FeishuDocServiceDeps {
  config: FeishuConfig;
  links: FeishuLinkService;
  /** Per-document writer memory (spec §4); null → nothing remembered (every changed section is a conflict). */
  store?: FeishuLinkStore | null;
  http?: FeishuHttp;
  appendAudit: (entry: AuditInput) => Promise<void>;
  now: () => Date;
  /** Backoff / rate-limit waits; tests inject an immediate one. */
  sleep?: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** Scopes each operation needs (a token missing unrelated scopes still works). */
const SCOPES = {
  wikiRead: ['wiki:space:read', 'wiki:node:read'],
  create: ['wiki:node:create', 'docx:document:readonly'],
  read: ['docx:document:readonly'],
  write: ['docx:document:readonly', 'docx:document:write_only'],
  comments: ['docs:document.comment:read'],
  commentWrite: ['docs:document.comment:create'],
  commentResolve: ['docs:document.comment:update'],
  snapshot: ['docx:document:readonly', 'docx:document:write_only', 'wiki:node:create'],
  children: ['wiki:node:retrieve'],
} as const satisfies Record<string, readonly string[]>;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

interface Session {
  userId: string;
  token: string;
  openUrl: string;
  brand: FeishuTenantBrand;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Accept a wiki node token, a docx token, or a Feishu URL to either. */
export function parseDocRef(raw: string): { kind: 'node' | 'doc' | 'unknown'; token: string } {
  const value = raw.trim();
  try {
    const url = new URL(value);
    const match = /\/(wiki|docx|docs)\/([A-Za-z0-9]+)/.exec(url.pathname);
    if (match) return { kind: match[1] === 'wiki' ? 'node' : 'doc', token: match[2]! };
  } catch {
    // not a URL
  }
  if (!/^[A-Za-z0-9]{8,64}$/.test(value)) throw new FeishuDocError('feishu_invalid_request', { reason: 'bad_doc_ref' });
  return { kind: 'unknown', token: value };
}

export class FeishuDocService {
  private readonly http: FeishuHttp;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly recent = new Map<string, number[]>();
  private readonly tenantTokens = new Map<string, { token: string; expiresAtMs: number }>();
  /** One mutation per document at a time in this hub (spec §5). */
  private readonly docLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: FeishuDocServiceDeps) {
    this.http = deps.http ?? createFeishuHttp(deps.config.httpsProxy, deps.config.proxyToken);
    this.sleep = deps.sleep ?? defaultSleep;
  }

  // ---- identity ------------------------------------------------------------------------

  private async session(userId: string, scopes: readonly string[]): Promise<Session> {
    const result = await this.deps.links.userAccessToken(userId, scopes);
    switch (result.kind) {
      case 'ok':
        return { userId, token: result.accessToken, brand: result.tenantBrand, openUrl: feishuHostsFor(this.deps.config, result.tenantBrand).openUrl };
      case 'not_linked':
      case 'not_configured':
        throw new FeishuDocError('feishu_not_linked');
      case 'no_user_authorization':
        throw new FeishuDocError('feishu_needs_auth', { reason: 'not_authorized' });
      case 'needs_reauth':
        throw new FeishuDocError('feishu_needs_auth', { reason: result.reason ?? 'needs_reauth' });
      case 'missing_scope':
        throw new FeishuDocError('feishu_needs_auth', { reason: 'missing_scope', missing: result.missing });
      case 'unavailable':
        throw new FeishuDocError('feishu_unavailable');
    }
  }

  /** The tenant token of the app that may call `blocks/convert` (the user's own app, or the deployment app). */
  private async tenantToken(userId: string, openUrl: string): Promise<string | null> {
    const creds = await this.deps.links.appCredentials(userId);
    let app: { appId: string; appSecret: string } | null = null;
    if (creds.kind === 'ok') app = { appId: creds.appId, appSecret: creds.appSecret };
    else if (creds.kind === 'not_app_link' && this.deps.config.oauth) app = this.deps.config.oauth;
    if (!app) return null;
    const cached = this.tenantTokens.get(app.appId);
    if (cached && cached.expiresAtMs - this.deps.now().getTime() > 5 * 60_000) return cached.token;
    try {
      const response = await this.http(new URL('/open-apis/auth/v3/tenant_access_token/internal', openUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
        body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
        timeoutMs: DOC_TIMEOUT_MS,
      });
      const body = asRecord(response.body);
      const token = str(body?.tenant_access_token);
      if (!token || body?.code !== 0) return null;
      const expire = typeof body.expire === 'number' && body.expire > 0 ? body.expire : 7200;
      this.tenantTokens.set(app.appId, { token, expiresAtMs: this.deps.now().getTime() + expire * 1000 });
      return token;
    } catch {
      return null;
    }
  }

  // ---- transport -----------------------------------------------------------------------

  private async budget(userId: string): Promise<void> {
    for (let waited = 0; ; ) {
      const nowMs = this.deps.now().getTime();
      const recent = (this.recent.get(userId) ?? []).filter((at) => nowMs - at < 1000);
      if (recent.length < FEISHU_DOC_RATE_PER_SEC) {
        recent.push(nowMs);
        this.recent.set(userId, recent);
        return;
      }
      if (waited >= 5_000) throw new FeishuDocError('feishu_rate_limited', { retryAfterSec: 1 });
      const ms = Math.max(50, 1000 - (nowMs - recent[0]!));
      waited += ms;
      this.recent.set(userId, recent);
      await this.sleep(ms);
    }
  }

  /**
   * One OpenAPI call with retry/backoff for 429/5xx/network. Returns `data`.
   * @throws FeishuDocError
   */
  private async call(s: Session, method: FeishuHttpMethod, path: string, options: { query?: Record<string, string | number | undefined>; body?: unknown; token?: string; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const url = new URL(path, s.openUrl);
    for (const [k, v] of Object.entries(options.query ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    let lastError: FeishuDocError = new FeishuDocError('feishu_unavailable');
    let tokenRefreshed = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await this.budget(s.userId);
      let response;
      try {
        response = await this.http(url.toString(), {
          method,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${options.token ?? s.token}`,
            ...(options.body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
          },
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
          timeoutMs: options.timeoutMs ?? DOC_TIMEOUT_MS,
          maxBodyBytes: MAX_DOC_BODY_BYTES,
        });
      } catch (error) {
        const reason = error instanceof FeishuUnavailableError ? error.reason : error instanceof Error ? error.name : 'network';
        if (reason === 'response too large') throw new FeishuDocError('feishu_doc_too_large');
        lastError = new FeishuDocError('feishu_unavailable', { reason });
        if (attempt < MAX_ATTEMPTS) await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      const body = asRecord(response.body);
      const code = typeof body?.code === 'number' ? body.code : null;
      if (response.status >= 200 && response.status < 300 && code === 0) return asRecord(body?.data) ?? {};
      if (response.status === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
        lastError = new FeishuDocError('feishu_rate_limited', { feishuCode: code, retryAfterSec: 2 ** attempt });
        if (attempt < MAX_ATTEMPTS) await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      if (response.status >= 500) {
        lastError = new FeishuDocError('feishu_unavailable', { feishuCode: code });
        if (attempt < MAX_ATTEMPTS) await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      if (!options.token && !tokenRefreshed && code !== null && TOKEN_INVALID_CODES.has(code)) {
        // Feishu refused the user token before its expiry (revoked, rotated
        // elsewhere): never reuse it — refresh once and retry this call.
        tokenRefreshed = true;
        this.deps.links.rejectAccessToken(s.userId, s.token);
        const fresh = await this.session(s.userId, []);
        s.token = fresh.token;
        attempt -= 1;
        continue;
      }
      throw this.classify(response.status, code);
    }
    throw lastError;
  }

  private classify(status: number, code: number | null): FeishuDocError {
    if (code !== null && TOKEN_INVALID_CODES.has(code)) return new FeishuDocError('feishu_needs_auth', { feishuCode: code, reason: 'token_rejected' });
    if (code !== null && MISSING_SCOPE_CODES.has(code)) return new FeishuDocError('feishu_needs_auth', { feishuCode: code, reason: 'missing_scope' });
    if ((code !== null && NOT_FOUND_CODES.has(code)) || status === 404) return new FeishuDocError('feishu_doc_not_found', { feishuCode: code });
    if ((code !== null && FORBIDDEN_CODES.has(code)) || status === 403) return new FeishuDocError('feishu_doc_forbidden', { feishuCode: code });
    return new FeishuDocError('feishu_invalid_request', { feishuCode: code });
  }

  /** Every write (and dry run): who, which project/requirement, which document, what, how many blocks. Never content or tokens. */
  private async audit(userId: string, op: string, details: Record<string, unknown>, reg?: FeishuDocRegistration | null): Promise<void> {
    await this.deps.appendAudit({
      actorUserId: userId,
      workspaceId: null,
      ip: null,
      userAgent: null,
      action: 'feishu_doc_write',
      target: userId,
      details: { op, ...(reg ? { projectKey: reg.projectKey, reqId: reg.reqId } : {}), ...details },
    });
  }

  // ---- hard write guards (spec §3a) ----------------------------------------------------

  private isDry(input: { dryRun?: boolean }): boolean {
    return input.dryRun === true || this.deps.config.writeDryRun;
  }

  /** Configuration entries + the ones an admin manages. */
  async allowlist(): Promise<Array<{ spaceId: string; parentNodeToken: string | null; source: 'config' | 'admin'; addedBy: string | null; addedAt: string | null }>> {
    const stored = this.deps.store ? await this.deps.store.listFeishuWriteAllow() : [];
    return [
      ...this.deps.config.writeAllowlist.map((e) => ({ ...e, source: 'config' as const, addedBy: null, addedAt: null })),
      ...stored.map((e) => ({ spaceId: e.spaceId, parentNodeToken: e.parentNodeToken, source: 'admin' as const, addedBy: e.addedBy, addedAt: e.addedAt })),
    ];
  }

  private refuse(reason: WriteRefusal): never {
    throw new FeishuDocError('feishu_write_not_allowed', { reason });
  }

  /** `nodeToken` and its ancestors (Feishu's own parent links, read as the user). */
  private async ancestors(s: Session, nodeToken: string): Promise<string[]> {
    const chain: string[] = [];
    let current: string | null = nodeToken;
    for (let depth = 0; current && depth < 25 && !chain.includes(current); depth += 1) {
      chain.push(current);
      const data = await this.call(s, 'GET', '/open-apis/wiki/v2/spaces/get_node', { query: { token: current } });
      current = this.node(data.node)?.parentNodeToken ?? null;
    }
    return chain;
  }

  /**
   * Is (`spaceId`, under `nodeToken`) inside the allow-list? `my_library`
   * entries match only locations created as `my_library` (a personal library
   * has a per-user space id). Throws the refusal.
   */
  private async assertAllowed(s: Session, spaceId: string, nodeToken: string | null, libraryRealSpaceId: string | null = null): Promise<void> {
    const entries = await this.allowlist();
    if (entries.length === 0) this.refuse('allowlist_empty');
    // `my_library` matches a creation in `my_library`, or a document created there that is
    // STILL in that same library (its real space id, recorded at creation). Moved elsewhere,
    // it must match an entry for where it is now.
    const spaceMatches = (e: { spaceId: string }) => e.spaceId === spaceId || (e.spaceId === 'my_library' && (spaceId === 'my_library' || (libraryRealSpaceId !== null && spaceId === libraryRealSpaceId)));
    const candidates = entries.filter(spaceMatches);
    if (candidates.length === 0) this.refuse('outside_allowlist');
    if (candidates.some((e) => e.parentNodeToken === null)) return;
    const chain = nodeToken ? await this.ancestors(s, nodeToken) : [];
    if (!candidates.some((e) => e.parentNodeToken !== null && chain.includes(e.parentNodeToken))) this.refuse('outside_allowlist');
  }

  /** A document this system created and that still sits inside the allow-list. */
  private async guardDoc(s: Session, doc: DocRef): Promise<FeishuDocRegistration> {
    if ((await this.allowlist()).length === 0) this.refuse('allowlist_empty');
    const reg = this.deps.store ? await this.deps.store.getFeishuDocRegistration(doc.docToken) : null;
    if (!reg) this.refuse('unregistered_doc');
    if (!doc.spaceId) this.refuse('outside_allowlist');
    await this.assertAllowed(s, doc.spaceId, doc.nodeToken, reg.createdIn === 'my_library' ? reg.spaceId : null);
    return reg;
  }

  /** Records the REAL space id Feishu returned (a personal library has one per user), and whether it was created as `my_library`. */
  private async register(userId: string, node: WikiNode, createdIn: string, parentNodeToken: string | null, projectKey: string | null, reqId: string | null): Promise<FeishuDocRegistration> {
    const reg: FeishuDocRegistration = { docToken: node.objToken, nodeToken: node.nodeToken, spaceId: node.spaceId || createdIn, createdIn: createdIn === 'my_library' ? 'my_library' : null, parentNodeToken, projectKey, reqId, createdBy: userId, createdAt: this.deps.now().toISOString() };
    if (this.deps.store) await this.deps.store.putFeishuDocRegistration(reg);
    return reg;
  }

  // ---- project location (spec §4) ------------------------------------------------------

  async projectTarget(projectKey: string): Promise<FeishuProjectTarget | null> {
    return this.deps.store ? this.deps.store.getFeishuProjectTarget(projectKey) : null;
  }

  /** Names belong to the reader's wiki session. Never cache a writer's labels in project data. */
  async projectTargetLabels(userId: string, target: FeishuProjectTarget): Promise<{ spaceName?: string; folderLabel?: string }> {
    const session = await this.session(userId, SCOPES.wikiRead);
    const data = await this.call(session, 'GET', '/open-apis/wiki/v2/spaces/get_node', {
      query: { token: target.parentNodeToken },
    });
    const node = this.node(data.node);
    if (!node || node.spaceId !== target.spaceId || node.nodeToken !== target.parentNodeToken) return {};
    // Being able to open a shared folder does not imply permission to list all spaces.
    const labels: { spaceName?: string; folderLabel?: string } = {};
    if (node.title) labels.folderLabel = node.title;
    let cursor: string | undefined;
    do {
      const page = await this.spaces(userId, cursor).catch(() => null);
      if (!page) break;
      const entry = page.items.find(space => space.spaceId === target.spaceId);
      if (entry) {
        labels.spaceName = entry.name;
        break;
      }
      if (!page.pageToken || page.pageToken === cursor) break;
      cursor = page.pageToken;
    } while (cursor);
    return labels;
  }

  /**
   * A team wiki space + parent node for a project's requirement documents.
   * Must be inside the allow-list, never a personal library, and the node
   * must exist in that space as the caller sees it.
   */
  async setProjectTarget(userId: string, projectKey: string, input: { spaceId: string; parentNodeToken: string }): Promise<FeishuProjectTarget> {
    if (input.spaceId === 'my_library') this.refuse('personal_library');
    const s = await this.session(userId, SCOPES.wikiRead);
    const data = await this.call(s, 'GET', '/open-apis/wiki/v2/spaces/get_node', { query: { token: input.parentNodeToken } });
    const node = this.node(data.node);
    if (!node || node.spaceId !== input.spaceId) throw new FeishuDocError('feishu_invalid_request', { reason: 'node_not_in_space' });
    await this.assertAllowed(s, input.spaceId, input.parentNodeToken);
    const target: FeishuProjectTarget = { projectKey, spaceId: input.spaceId, parentNodeToken: input.parentNodeToken, setBy: userId, setAt: this.deps.now().toISOString() };
    if (!this.deps.store) throw new FeishuDocError('feishu_unavailable', { reason: 'no_store' });
    await this.deps.store.putFeishuProjectTarget(target);
    await this.deps.appendAudit({ actorUserId: userId, workspaceId: null, ip: null, userAgent: null, action: 'feishu_project_target_set', target: projectKey, details: { projectKey, spaceId: input.spaceId, parentNodeToken: input.parentNodeToken } });
    return target;
  }

  // ---- wiki ----------------------------------------------------------------------------

  async spaces(userId: string, pageToken?: string): Promise<{ items: WikiSpace[]; pageToken: string | null }> {
    const s = await this.session(userId, SCOPES.wikiRead);
    const data = await this.call(s, 'GET', '/open-apis/wiki/v2/spaces', { query: { page_size: 50, page_token: pageToken } });
    const items: WikiSpace[] = pageToken ? [] : [{ spaceId: 'my_library', name: '我的文档库', description: '' }];
    for (const raw of (data.items as unknown[] | undefined) ?? []) {
      const r = asRecord(raw);
      const spaceId = str(r?.space_id);
      if (spaceId) items.push({ spaceId, name: str(r?.name) ?? spaceId, description: str(r?.description) ?? '' });
    }
    return { items, pageToken: data.has_more === true ? str(data.page_token) : null };
  }

  async nodes(userId: string, input: { spaceId: string; parentNodeToken?: string | null; pageToken?: string }): Promise<{ items: WikiNode[]; pageToken: string | null }> {
    const s = await this.session(userId, SCOPES.wikiRead);
    const data = await this.call(s, 'GET', `/open-apis/wiki/v2/spaces/${encodeURIComponent(input.spaceId)}/nodes`, {
      query: { page_size: 50, page_token: input.pageToken, parent_node_token: input.parentNodeToken ?? undefined },
    });
    return { items: ((data.items as unknown[] | undefined) ?? []).map((raw) => this.node(raw)).filter((n): n is WikiNode => n !== null), pageToken: data.has_more === true ? str(data.page_token) : null };
  }

  private node(raw: unknown): WikiNode | null {
    const r = asRecord(raw);
    const nodeToken = str(r?.node_token);
    const objToken = str(r?.obj_token);
    if (!r || !nodeToken || !objToken) return null;
    return { spaceId: str(r.space_id) ?? '', nodeToken, objToken, objType: str(r.obj_type) ?? '', title: str(r.title) ?? '', hasChild: r.has_child === true, parentNodeToken: str(r.parent_node_token) };
  }

  /**
   * A new docx wiki node, registered as ours (spec §3a). Product path:
   * `projectKey` (+ `reqId`) → under the project's configured parent node
   * (`feishu_project_target_missing` when none). Debug path: an explicit
   * `spaceId` (+ parent). Either way the location must be in the allow-list.
   */
  async create(userId: string, input: { spaceId?: string | null; parentNodeToken?: string | null; projectKey?: string | null; reqId?: string | null; title: string; dryRun?: boolean }): Promise<DocRef | DryRunResult> {
    let spaceId = input.spaceId ?? null;
    let parent = input.parentNodeToken ?? null;
    if (input.projectKey) {
      const target = await this.projectTarget(input.projectKey);
      if (!target) throw new FeishuDocError('feishu_project_target_missing', { reason: 'project_target_missing' });
      spaceId = target.spaceId;
      parent = target.parentNodeToken;
    }
    if (!spaceId) throw new FeishuDocError('feishu_invalid_request', { reason: 'spaceId_required' });
    const s = await this.session(userId, SCOPES.create);
    await this.assertAllowed(s, spaceId, parent);
    const title = input.title.slice(0, 200);
    const reg0 = { projectKey: input.projectKey ?? null, reqId: input.reqId ?? null } as FeishuDocRegistration;
    if (this.isDry(input)) {
      await this.audit(userId, 'create', { dryRun: true, spaceId, parentNodeToken: parent }, reg0);
      return { dryRun: true, plan: [{ action: 'create_node', spaceId, parentNodeToken: parent, title }] };
    }
    const data = await this.call(s, 'POST', `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes`, {
      body: { obj_type: 'docx', node_type: 'origin', title, ...(parent ? { parent_node_token: parent } : {}) },
    });
    const node = this.node(data.node);
    if (!node) throw new FeishuDocError('feishu_unavailable', { reason: 'create_without_node' });
    const reg = await this.register(userId, node, spaceId, parent, input.projectKey ?? null, input.reqId ?? null);
    await this.audit(userId, 'create', { spaceId: node.spaceId, nodeToken: node.nodeToken, docToken: node.objToken }, reg);
    return this.refFor(s, node);
  }

  private async url(s: Session, docToken: string): Promise<string | null> {
    try {
      const data = await this.call(s, 'POST', '/open-apis/drive/v1/metas/batch_query', { body: { request_docs: [{ doc_token: docToken, doc_type: 'docx' }], with_url: true } });
      return str(asRecord((data.metas as unknown[] | undefined)?.[0])?.url);
    } catch (error) {
      if (error instanceof FeishuDocError && (error.code === 'feishu_invalid_request' || error.code === 'feishu_needs_auth')) return null;
      throw error;
    }
  }

  private async revision(s: Session, docToken: string): Promise<{ revision: number | null; title: string | null }> {
    const data = await this.call(s, 'GET', `/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}`);
    const document = asRecord(data.document);
    return { revision: typeof document?.revision_id === 'number' ? document.revision_id : null, title: str(document?.title) };
  }

  private async refFor(s: Session, node: WikiNode): Promise<DocRef> {
    if (node.objType && node.objType !== 'docx') throw new FeishuDocError('feishu_invalid_request', { reason: 'not_a_docx' });
    const [{ revision }, url] = await Promise.all([this.revision(s, node.objToken), this.url(s, node.objToken)]);
    return { spaceId: node.spaceId || null, nodeToken: node.nodeToken, docToken: node.objToken, title: node.title, url, revision, hasChild: node.hasChild };
  }

  private async resolve(s: Session, ref: string): Promise<DocRef> {
    const parsed = parseDocRef(ref);
    const tryNode = async (query: Record<string, string>) => {
      const data = await this.call(s, 'GET', '/open-apis/wiki/v2/spaces/get_node', { query });
      return this.node(data.node);
    };
    let node: WikiNode | null = null;
    try {
      node = parsed.kind === 'doc' ? await tryNode({ token: parsed.token, obj_type: 'docx' }) : await tryNode({ token: parsed.token });
    } catch (error) {
      if (!(error instanceof FeishuDocError) || (error.code !== 'feishu_doc_not_found' && error.code !== 'feishu_invalid_request')) throw error;
      if (parsed.kind === 'unknown') node = await tryNode({ token: parsed.token, obj_type: 'docx' }).catch(() => null);
    }
    if (node) return this.refFor(s, node);
    if (parsed.kind === 'node') throw new FeishuDocError('feishu_doc_not_found');
    // A docx that is not in a wiki space.
    const { revision, title } = await this.revision(s, parsed.token);
    return { spaceId: null, nodeToken: null, docToken: parsed.token, title: title ?? '', url: await this.url(s, parsed.token), revision, hasChild: false };
  }

  async meta(userId: string, ref: string): Promise<DocRef> {
    return this.resolve(await this.session(userId, SCOPES.read), ref);
  }

  // ---- read ----------------------------------------------------------------------------

  private async blocks(s: Session, docToken: string, revision = -1): Promise<FeishuBlock[]> {
    const out: FeishuBlock[] = [];
    let pageToken: string | undefined;
    for (let page = 0; ; page += 1) {
      if (out.length >= MAX_DOC_BLOCKS) throw new FeishuDocError('feishu_doc_too_large');
      const data = await this.call(s, 'GET', `/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}/blocks`, { query: { page_size: 500, page_token: pageToken, document_revision_id: revision } });
      for (const raw of (data.items as unknown[] | undefined) ?? []) {
        const r = asRecord(raw);
        if (r && typeof r.block_id === 'string' && typeof r.block_type === 'number') out.push(r as FeishuBlock);
      }
      pageToken = data.has_more === true ? (str(data.page_token) ?? undefined) : undefined;
      if (!pageToken) return out;
    }
  }

  private readView(doc: DocRef, blocks: FeishuBlock[]): DocRead & { index: Map<string, FeishuBlock>; top: string[]; full: Section[]; duplicateStatusIds: string[] } {
    const index = indexBlocks(blocks);
    const root = index.get(doc.docToken) ?? blocks.find((b) => b.block_type === BLOCK.page);
    const top = root?.children ?? [];
    const { sections, statusId, duplicateStatusIds } = sectionize(index, top);
    const ignoredStatusIds = new Set<string>([...(statusId ? [statusId] : []), ...duplicateStatusIds]);
    return {
      doc,
      revision: doc.revision,
      markdown: renderBlocks(index, top.filter((id) => !ignoredStatusIds.has(id))),
      sections: sections.map(({ key, headingBlockId, heading, level, fp }) => ({ key, headingBlockId, heading, level, fp })),
      statusBlockId: statusId,
      blockCount: blocks.length,
      index,
      top,
      full: sections,
      duplicateStatusIds,
    };
  }

  async read(userId: string, input: { doc: string }): Promise<DocRead> {
    const s = await this.session(userId, SCOPES.read);
    const doc = await this.resolve(s, input.doc);
    const view = this.readView(doc, await this.blocks(s, doc.docToken));
    const { index: _i, top: _t, full: _f, ...wire } = view;
    return wire;
  }

  // ---- write ---------------------------------------------------------------------------

  private async convert(s: Session, markdown: string, warnings: string[]): Promise<ConvertedBlocks> {
    const tenant = await this.tenantToken(s.userId, s.openUrl);
    if (tenant) {
      try {
        const data = await this.call(s, 'POST', '/open-apis/docx/v1/documents/blocks/convert', { token: tenant, body: { content_type: 'markdown', content: markdown }, timeoutMs: CONVERT_TIMEOUT_MS });
        const blocks = ((data.blocks as unknown[] | undefined) ?? []).filter((b): b is FeishuBlock => Boolean(asRecord(b)?.block_id));
        const first = ((data.first_level_block_ids as unknown[] | undefined) ?? []).filter((id): id is string => typeof id === 'string');
        if (blocks.length > 0 || markdown.trim() === '') return { firstLevelBlockIds: first, blocks };
        warnings.push('convert_empty_used_local');
      } catch (error) {
        if (!(error instanceof FeishuDocError) || error.code === 'feishu_rate_limited' || error.code === 'feishu_unavailable') throw error;
        warnings.push(`convert_refused_used_local:${error.code}`);
      }
    } else {
      warnings.push('convert_no_app_token_used_local');
    }
    return markdownToBlocks(markdown);
  }

  /**
   * Insert `top` (and subtrees) at `index` of `parentId`. With `revision`
   * (not -1) the index means the position in THAT revision: Feishu transforms
   * it through every change made since (live probe 2026-11-20), so a human
   * edit after our read cannot shift where the blocks land.
   */
  private async insert(s: Session, docToken: string, parentId: string, index: number, top: string[], all: Map<string, FeishuBlock>, clientToken: string, revision = -1): Promise<void> {
    // Chunk by top-level block so every chunk stays under the per-call limit.
    let chunk: string[] = [];
    let chunkBlocks: FeishuBlock[] = [];
    let curRev = revision;
    let at = index;
    let part = 0;
    let lastRealId: string | null = null;
    const subtree = (id: string): FeishuBlock[] => {
      const block = all.get(id);
      if (!block) return [];
      return [insertable(block), ...(block.children ?? []).flatMap(subtree)];
    };
    const flush = async () => {
      if (chunk.length === 0) return;
      if (part > 0 && curRev > 0) {
        // Re-pin to the post-chunk revision and anchor right after the previous
        // chunk's last block; the initial `revision` cannot name blocks we just added.
        const fresh = await this.pinnedRead(s, docToken);
        const children = fresh.index.get(parentId)?.children ?? [];
        const pos = lastRealId ? children.indexOf(lastRealId) : -1;
        if (lastRealId && pos < 0) throw new FeishuDocError('feishu_unavailable', { reason: 'insert_anchor_missing' });
        at = pos >= 0 ? pos + 1 : children.length;
        curRev = fresh.revision;
      }
      const data = await this.call(s, 'POST', `/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}/blocks/${encodeURIComponent(parentId)}/descendant`, {
        query: { document_revision_id: curRev, client_token: deterministicUuid('chunk', docToken, clientToken, part) },
        body: { children_id: chunk, descendants: chunkBlocks, index: at },
      });
      const lastTmpId = chunk[chunk.length - 1];
      const relations = (data.block_id_relations as Array<{ temporary_block_id?: string; block_id?: string }> | undefined) ?? [];
      lastRealId = (lastTmpId && relations.find((r) => r.temporary_block_id === lastTmpId)?.block_id) || null;
      at += chunk.length;
      part += 1;
      chunk = [];
      chunkBlocks = [];
    };
    for (const id of top) {
      const blocks = subtree(id);
      if (chunkBlocks.length + blocks.length > MAX_DESCENDANTS_PER_CALL) await flush();
      chunk.push(id);
      chunkBlocks.push(...blocks);
    }
    await flush();
  }

  /**
   * Delete children [start, end) of `parentId` AS THEY WERE IN `revision`:
   * Feishu maps the range onto those blocks whatever was inserted or moved
   * since (live probe: with -1 the same call deletes a human's new block).
   * Never called with -1.
   */
  private async deleteRange(s: Session, docToken: string, parentId: string, start: number, end: number, revision: number): Promise<void> {
    if (end <= start) return;
    if (!(revision > 0)) throw new Error('deleteRange needs the revision the positions were read at');
    await this.call(s, 'DELETE', `/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}/blocks/${encodeURIComponent(parentId)}/children/batch_delete`, {
      query: { document_revision_id: revision },
      body: { start_index: start, end_index: end },
    });
  }

  /**
   * Write Markdown into the doc section by section (spec §5). Never deletes
   * or overwrites text a human changed since our last write, nor a section
   * holding content Markdown cannot carry; such sections are kept and
   * reported. One write per document at a time in this hub; every deletion
   * re-reads the document and removes exactly the block ids it planned to.
   * Order per section: insert the new content, then delete the old, then
   * rename the heading — so a failure at any point loses nothing and the
   * next write recognises the half-applied state and finishes it.
   */
  async write(userId: string, input: WriteInput): Promise<WriteResult> {
    const s = await this.session(userId, SCOPES.write);
    const doc = await this.resolve(s, input.doc);
    const reg = await this.guardDoc(s, doc);
    return this.withDocLock(doc.docToken, () => this.writeLocked(s, userId, doc, input, reg));
  }

  private async withDocLock<T>(docToken: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.docLocks.get(docToken) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.docLocks.set(docToken, tail);
    try {
      return await run;
    } finally {
      if (this.docLocks.get(docToken) === tail) this.docLocks.delete(docToken);
    }
  }

  private async docState(docToken: string): Promise<FeishuDocState> {
    const stored = this.deps.store ? await this.deps.store.getFeishuDocState(docToken) : null;
    return stored ?? { docToken, sections: {}, snapshots: {}, updatedBy: null, updatedAt: this.deps.now().toISOString() };
  }

  private async saveDocState(state: FeishuDocState, userId: string): Promise<void> {
    if (!this.deps.store) return;
    await this.deps.store.putFeishuDocState({ ...state, updatedBy: userId, updatedAt: this.deps.now().toISOString() });
  }

  /**
   * The document as it is at one revision: read the current revision, then
   * the blocks AT that revision. Every positional write that follows is sent
   * with this revision, so positions are interpreted against this read.
   */
  private async pinnedRead(s: Session, docToken: string): Promise<{ revision: number; index: Map<string, FeishuBlock>; top: string[] }> {
    const { revision } = await this.revision(s, docToken);
    if (revision === null || !(revision > 0)) throw new FeishuDocError('feishu_unavailable', { reason: 'no_revision' });
    const blocks = await this.blocks(s, docToken, revision);
    const index = indexBlocks(blocks);
    const root = index.get(docToken) ?? blocks.find((b) => b.block_type === BLOCK.page);
    return { revision, index, top: root?.children ?? [] };
  }

  private async writeLocked(s: Session, userId: string, doc: DocRef, input: WriteInput, reg: FeishuDocRegistration): Promise<WriteResult> {
    const warnings: string[] = [];
    // Convert first (slow): the plan below is made from a read taken after it.
    const converted = await this.convert(s, input.markdown, warnings);
    const convIndex = indexBlocks(converted.blocks);
    const incoming = sectionize(convIndex, converted.firstLevelBlockIds).sections;
    const state = await this.docState(doc.docToken);
    const base = state.sections;
    const before = this.readView(doc, await this.blocks(s, doc.docToken));
    // Idempotency tokens come from WHAT is written WHERE at which revision
    // (never from a write id + step number: a retry with a different plan
    // would reuse a token and Feishu would silently skip the new insert).
    // Feishu docx OpenAPI strictly requires `client_token` to be a 36-char UUID.
    const contentToken = (...parts: unknown[]) => deterministicUuid(doc.docToken, ...parts);
    const subtreeOf = (id: string): unknown => {
      const block = convIndex.get(id);
      return block ? [insertable(block), ...(block.children ?? []).map(subtreeOf)] : null;
    };
    const pairs = pairSections(before.full, incoming, base);
    const pairedDoc = new Set([...pairs.values()].filter((d): d is Section => d !== null).map((d) => d.key));

    interface Op {
      /** Existing block the new content goes after; null = top of the document (after the status callout). */
      anchor: string | null;
      insert: string[];
      /** Existing, contiguous top-level ids to delete after the insert. */
      remove: string[];
      heading?: { blockId: string; elements: unknown };
      /** Fingerprint of `remove` in the plan's read: a human edit inside them since then is a conflict. */
      removeFp?: string;
      labels: SectionOutcome[];
      conflict?: WriteResult['conflicts'][number];
    }
    const ops: Op[] = [];
    const outcomes: SectionOutcome[] = [];
    const conflicts: WriteResult['conflicts'] = [];
    const conflict = (d: Section, n: Section, reason: WriteConflictReason) => {
      outcomes.push({ key: d.key, heading: n.heading, action: 'conflict' });
      conflicts.push({ key: d.key, heading: d.heading, reason, agentMarkdown: n.markdown, docMarkdown: d.markdown });
    };
    const headingElements = (n: Section) => {
      const block = convIndex.get(n.headingBlockId ?? '');
      const key = Object.keys(block ?? {}).find((k) => /^heading\d$/.test(k));
      return (key ? (block![key] as { elements?: unknown }).elements : undefined) ?? textElements(n.heading);
    };
    let cursor: string | null = null;
    /** Doc sections a resumed level-change already accounts for (not "kept"). */
    const consumed = new Set<string>();
    for (const n of incoming) {
      const d = pairs.get(n) ?? null;
      if (!d) {
        const last = ops[ops.length - 1];
        if (last && last.anchor === cursor && last.remove.length === 0 && !last.heading) {
          last.insert.push(...n.blockIds);
          last.labels.push({ key: n.key, heading: n.heading, action: 'inserted' });
        } else {
          ops.push({ anchor: cursor, insert: [...n.blockIds], remove: [], labels: [{ key: n.key, heading: n.heading, action: 'inserted' }] });
        }
        continue;
      }
      cursor = d.blockIds[d.blockIds.length - 1]!;
      const b = base[d.key];
      const label = (action: SectionOutcome['action']): SectionOutcome => ({ key: d.key, heading: n.heading, action });
      if (d.fp === n.fp || n.fp === echoFingerprint(d)) {
        outcomes.push(label('unchanged'));
        continue;
      }
      if (b && n.fp === b.fp) {
        outcomes.push(label('kept_human'));
        continue;
      }
      if (d.lossy) {
        conflict(d, n, 'lossy');
        continue;
      }
      const sameLevel = d.headingBlockId !== null && n.headingBlockId !== null && d.level === n.level;
      const renamed = d.headingBlockId !== null && headingMatchKey(d.heading) !== headingMatchKey(n.heading);
      if (b && d.fp === b.fp) {
        if (sameLevel) {
          ops.push({ anchor: cursor, insert: n.blockIds.slice(1), remove: d.blockIds.slice(1), removeFp: bodyFingerprint(before.index, d.blockIds.slice(1)), ...(renamed ? { heading: { blockId: d.headingBlockId!, elements: headingElements(n) } } : {}), labels: [label('replaced')] });
          continue;
        }
        // Heading level changes: the whole section is re-inserted, then the old one deleted.
        // A previous attempt that stopped between the two left the new section right after
        // the old one: finish by deleting the old one only (no duplicate section).
        const next = before.full[before.full.indexOf(d) + 1];
        if (next && !pairedDoc.has(next.key) && next.fp === n.fp) {
          consumed.add(next.key);
          cursor = next.blockIds[next.blockIds.length - 1]!;
          ops.push({ anchor: null, insert: [], remove: [...d.blockIds], removeFp: bodyFingerprint(before.index, d.blockIds), labels: [label('replaced')] });
          warnings.push(`resumed:${d.key}`);
          continue;
        }
        ops.push({ anchor: cursor, insert: [...n.blockIds], remove: [...d.blockIds], removeFp: bodyFingerprint(before.index, d.blockIds), labels: [label('replaced')] });
        continue;
      }
      // A write that stopped half-way (spec §5): recognise and finish it.
      const recovered = b ? recoverHalfWrite(before.index, d, n, b) : null;
      if (recovered) {
        ops.push({ anchor: cursor, insert: [], remove: recovered.remove, removeFp: bodyFingerprint(before.index, recovered.remove), ...(recovered.rename ? { heading: { blockId: d.headingBlockId!, elements: headingElements(n) } } : {}), labels: [label('replaced')] });
        warnings.push(`resumed:${d.key}`);
        continue;
      }
      conflict(d, n, b ? 'human_edit' : 'no_base');
    }
    for (const d of before.full) {
      if (pairedDoc.has(d.key) || consumed.has(d.key)) continue;
      const b = base[d.key];
      if (b && b.fp === d.fp && !d.lossy) ops.push({ anchor: null, insert: [], remove: [...d.blockIds], removeFp: bodyFingerprint(before.index, d.blockIds), labels: [{ key: d.key, heading: d.heading, action: 'deleted' }] });
      else outcomes.push({ key: d.key, heading: d.heading, action: 'kept' });
    }

    if (this.isDry(input)) {
      // Dry run: read, compare and convert happened; nothing is sent to Feishu.
      const size = (id: string): number => 1 + (convIndex.get(id)?.children ?? []).reduce((n, c) => n + size(c), 0);
      const plan: PlanStep[] = [];
      for (const op of ops) {
        const section = op.labels.map((l) => l.heading || l.key).join(', ');
        if (op.insert.length) plan.push({ action: 'insert_blocks', section, blocks: op.insert.reduce((n, id) => n + size(id), 0) });
        if (op.remove.length) plan.push({ action: 'delete_blocks', section, blocks: op.remove.length });
        if (op.heading) plan.push({ action: 'rename_heading', section });
        outcomes.push(...op.labels);
      }
      await this.audit(userId, 'write', { dryRun: true, docToken: doc.docToken, steps: plan.length, conflicts: conflicts.length }, reg);
      return { dryRun: true, plan, doc: before.doc, revision: before.revision, sections: before.sections, outcomes, conflicts, warnings, partial: false, error: null };
    }

    // Bottom-up by anchor; at one anchor, pure inserts first so replaced
    // content lands before the new sections that follow it.
    const at = (op: Op) => (op.remove.length && !op.insert.length ? before.top.indexOf(op.remove[0]!) : op.anchor === null ? -1 : before.top.indexOf(op.anchor));
    ops.sort((x, y) => at(y) - at(x) || (x.remove.length === 0 ? -1 : 0) - (y.remove.length === 0 ? -1 : 0));
    let error: FeishuDocErrorCode | null = null;
    for (const op of ops) {
      try {
        // One read pinned to a revision; the insert and the delete below are
        // both sent with it, so Feishu interprets their positions against
        // exactly this read whatever a human changes meanwhile.
        const pinned = await this.pinnedRead(s, doc.docToken);
        const contiguous = (ids: string[]) => {
          const start = pinned.top.indexOf(ids[0]!);
          return start >= 0 && ids.every((id, k) => pinned.top[start + k] === id) ? start : -1;
        };
        const removeAt = op.remove.length ? contiguous(op.remove) : -1;
        // Same ids AND same content as planned: a human may have typed into one of them.
        if (op.remove.length && (removeAt < 0 || bodyFingerprint(pinned.index, op.remove) !== op.removeFp)) {
          this.moved(op, before, conflicts, outcomes);
          continue;
        }
        if (op.insert.length) {
          const anchorAt = op.anchor === null ? (pinned.top[0] && pinned.top[0] === before.statusBlockId ? 0 : -1) : pinned.top.indexOf(op.anchor);
          if (op.anchor !== null && anchorAt < 0) {
            this.moved(op, before, conflicts, outcomes);
            continue;
          }
          await this.insert(s, doc.docToken, doc.docToken, anchorAt + 1, op.insert, convIndex, contentToken('insert', pinned.revision, op.anchor, op.insert.map(subtreeOf)), pinned.revision);
        }
        // Our own insert went after the removed range, so the pinned range still names them.
        if (op.remove.length) await this.deleteRange(s, doc.docToken, doc.docToken, removeAt, removeAt + op.remove.length, pinned.revision);
        if (op.heading) {
          await this.call(s, 'PATCH', `/open-apis/docx/v1/documents/${encodeURIComponent(doc.docToken)}/blocks/${encodeURIComponent(op.heading.blockId)}`, {
            query: { document_revision_id: -1, client_token: contentToken('heading', op.heading.blockId, op.heading.elements) },
            body: { update_text_elements: { elements: op.heading.elements } },
          });
        }
        outcomes.push(...op.labels);
      } catch (err) {
        if (!(err instanceof FeishuDocError)) throw err;
        error = err.code;
        warnings.push(`stopped_at:${op.labels[0]!.key}:${err.code}`);
        break;
      }
    }

    // Re-read: the new base is what we can now see of our own text in the document.
    let after = before;
    try {
      const refreshed = await this.resolve(s, doc.docToken);
      after = this.readView(refreshed, await this.blocks(s, refreshed.docToken));
    } catch (err) {
      if (!(err instanceof FeishuDocError)) throw err;
      error ??= err.code;
      warnings.push(`reread_failed:${err.code}`);
    }
    const nextBase: Record<string, FeishuDocSectionBase> = {};
    for (const [n, d] of pairSections(after.full, incoming, base)) {
      if (!d) continue;
      if (d.fp === n.fp || n.fp === echoFingerprint(d)) nextBase[d.key] = { heading: d.heading, fp: d.fp, bodyFp: d.bodyFp };
      else if (base[d.key]) nextBase[d.key] = base[d.key]!;
    }
    await this.saveDocState({ ...state, sections: nextBase }, userId);
    const changed = outcomes.filter((o) => o.action === 'replaced' || o.action === 'inserted' || o.action === 'deleted').length;
    await this.audit(userId, 'write', { docToken: doc.docToken, changed, inserted: ops.reduce((n, op) => n + op.insert.length, 0), removed: ops.reduce((n, op) => n + op.remove.length, 0), conflicts: conflicts.length, partial: error !== null }, reg);
    return {
      doc: after.doc,
      revision: after.revision,
      sections: after.sections,
      outcomes,
      conflicts,
      warnings,
      partial: error !== null,
      error,
    };
  }

  /** The blocks an op planned to touch moved or vanished meanwhile: a conflict, nothing deleted. */
  private moved(op: { labels: SectionOutcome[] }, before: { full: Section[] }, conflicts: WriteResult['conflicts'], outcomes: SectionOutcome[]): void {
    for (const label of op.labels) {
      const d = before.full.find((x) => x.key === label.key);
      outcomes.push({ ...label, action: 'conflict' });
      conflicts.push({ key: label.key, heading: label.heading, reason: 'moved', agentMarkdown: '', docMarkdown: d?.markdown ?? '' });
    }
  }

  /** Debug / targeted edit: replace one text-bearing block's text. */
  async updateBlock(userId: string, input: { doc: string; blockId: string; text: string; dryRun?: boolean }): Promise<{ revision: number | null } | DryRunResult> {
    const s = await this.session(userId, SCOPES.write);
    const doc = await this.resolve(s, input.doc);
    const reg = await this.guardDoc(s, doc);
    if (this.isDry(input)) {
      await this.audit(userId, 'update-block', { dryRun: true, docToken: doc.docToken, blocks: 1 }, reg);
      return { dryRun: true, plan: [{ action: 'update_block', blocks: 1 }] };
    }
    const data = await this.withDocLock(doc.docToken, () => this.call(s, 'PATCH', `/open-apis/docx/v1/documents/${encodeURIComponent(doc.docToken)}/blocks/${encodeURIComponent(input.blockId)}`, {
      query: { document_revision_id: -1 },
      body: { update_text_elements: { elements: textElements(input.text) } },
    }));
    await this.audit(userId, 'update-block', { docToken: doc.docToken, blockId: input.blockId, blocks: 1 }, reg);
    return { revision: typeof data.document_revision_id === 'number' ? data.document_revision_id : null };
  }

  /** The system status callout at the top (spec §5): created when missing, its lines replaced otherwise. */
  async status(userId: string, input: { doc: string; state: DocStatusState; version?: number | null; confirmUrl?: string | null; dryRun?: boolean }): Promise<{ statusBlockId: string; revision: number | null } | DryRunResult> {
    const s = await this.session(userId, SCOPES.write);
    const doc = await this.resolve(s, input.doc);
    const reg = await this.guardDoc(s, doc);
    return this.withDocLock(doc.docToken, () => this.statusLocked(s, userId, doc, input, reg));
  }

  private async statusLocked(s: Session, userId: string, doc: DocRef, input: { state: DocStatusState; version?: number | null; confirmUrl?: string | null; dryRun?: boolean }, reg: FeishuDocRegistration): Promise<{ statusBlockId: string; revision: number | null } | DryRunResult> {
    // Only a callout at the very top whose first line carries the marker is ours (review item 4).
    // Read pinned to a revision: the line replacement below is positional.
    const pinned = await this.pinnedRead(s, doc.docToken);
    const view = this.readView({ ...doc, revision: pinned.revision }, [...pinned.index.values()]);
    const label = input.state === 'draft' ? '草稿，尚未确认' : input.state === 'confirmed' ? `已确认 v${input.version ?? '?'}` : `自 v${input.version ?? '?'} 起已修改，尚未重新确认`;
    const lines: FeishuBlock[] = [{ block_id: 'st_line', block_type: BLOCK.text, text: { elements: textElements(`${STATUS_MARKER}状态：${label}`, { bold: true }) } }];
    if (input.confirmUrl && input.state !== 'confirmed') {
      if (!/^https?:\/\//.test(input.confirmUrl)) throw new FeishuDocError('feishu_invalid_request', { reason: 'confirm_url' });
      lines.push({ block_id: 'st_link', block_type: BLOCK.text, text: { elements: textElements('✅ 确认并锁定，继续生成原型', { bold: true, link: { url: encodeURIComponent(input.confirmUrl) } }) } });
    }
    if (this.isDry(input)) {
      await this.audit(userId, 'status', { dryRun: true, docToken: doc.docToken, state: input.state, blocks: lines.length }, reg);
      return { dryRun: true, plan: [{ action: view.statusBlockId ? 'replace_status' : 'create_status', blocks: lines.length }] };
    }
    const all = new Map(lines.map((b) => [b.block_id, b]));
    const token = deterministicUuid(doc.docToken, pinned.revision, label, input.confirmUrl ?? '');
    let statusBlockId = view.statusBlockId;
    if (statusBlockId) {
      // New lines first, then the old ones (by count, inside our own callout only).
      const existing = view.index.get(statusBlockId)!;
      const old = existing.children?.length ?? 0;
      await this.insert(s, doc.docToken, statusBlockId, old, lines.map((b) => b.block_id), all, token, pinned.revision);
      await this.deleteRange(s, doc.docToken, statusBlockId, 0, old, pinned.revision);
      if (view.duplicateStatusIds.length > 0) {
        await this.deleteRange(s, doc.docToken, doc.docToken, 1, 1 + view.duplicateStatusIds.length, pinned.revision);
      }
    } else {
      const callout: FeishuBlock = { block_id: 'st_callout', block_type: BLOCK.callout, callout: { background_color: input.state === 'confirmed' ? 4 : 5, emoji_id: input.state === 'confirmed' ? 'white_check_mark' : 'memo' }, children: lines.map((b) => b.block_id) };
      all.set(callout.block_id, callout);
      const data = await this.call(s, 'POST', `/open-apis/docx/v1/documents/${encodeURIComponent(doc.docToken)}/blocks/${encodeURIComponent(doc.docToken)}/descendant`, {
        query: { document_revision_id: pinned.revision, client_token: token },
        body: { children_id: [callout.block_id], descendants: [insertable(callout), ...lines.map(insertable)], index: 0 },
      });
      const relations = (data.block_id_relations as Array<{ temporary_block_id?: string; block_id?: string }> | undefined) ?? [];
      const created = ((data.children as unknown[] | undefined) ?? []).map(asRecord).find((b) => b?.block_type === BLOCK.callout);
      statusBlockId = relations.find((r) => r.temporary_block_id === callout.block_id)?.block_id ?? str(created?.block_id) ?? null;
      if (!statusBlockId) {
        const reread = this.readView(doc, await this.blocks(s, doc.docToken));
        statusBlockId = reread.statusBlockId;
      }
    }
    if (!statusBlockId) throw new FeishuDocError('feishu_unavailable', { reason: 'status_not_found' });
    await this.audit(userId, 'status', { docToken: doc.docToken, state: input.state, version: input.version ?? null, blocks: lines.length }, reg);
    const { revision } = await this.revision(s, doc.docToken);
    return { statusBlockId, revision };
  }

  // ---- comments ------------------------------------------------------------------------

  async comments(userId: string, input: { doc: string; includeSolved?: boolean }): Promise<{ items: CommentView[] }> {
    const s = await this.session(userId, SCOPES.comments);
    const doc = await this.resolve(s, input.doc);
    const items: CommentView[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const data = await this.call(s, 'GET', `/open-apis/drive/v1/files/${encodeURIComponent(doc.docToken)}/comments`, { query: { file_type: 'docx', page_size: 50, page_token: pageToken, ...(input.includeSolved ? {} : { is_solved: 'false' }) } });
      for (const raw of (data.items as unknown[] | undefined) ?? []) {
        const r = asRecord(raw);
        const commentId = str(r?.comment_id);
        if (!r || !commentId) continue;
        const replies = ((asRecord(r.reply_list)?.replies as unknown[] | undefined) ?? []).map((rep) => {
          const rr = asRecord(rep) ?? {};
          const elements = (asRecord(rr.content)?.elements as unknown[] | undefined) ?? [];
          const text = elements.map((e) => {
            const er = asRecord(e) ?? {};
            return str(asRecord(er.text_run)?.text) ?? str(asRecord(er.docs_link)?.url) ?? (asRecord(er.person)?.user_id ? `@${String(asRecord(er.person)!.user_id)}` : '');
          }).join('');
          return { replyId: str(rr.reply_id) ?? '', userId: str(rr.user_id), text, createdAt: typeof rr.create_time === 'number' ? new Date(rr.create_time * 1000).toISOString() : null };
        });
        items.push({ commentId, solved: r.is_solved === true, quote: str(r.quote), createdAt: typeof r.create_time === 'number' ? new Date(r.create_time * 1000).toISOString() : null, replies });
      }
      pageToken = data.has_more === true ? (str(data.page_token) ?? undefined) : undefined;
      if (!pageToken) break;
    }
    return { items };
  }

  private replyContent(text: string) {
    return { elements: [{ type: 'text_run', text_run: { text: text.slice(0, 4000) } }] };
  }

  async commentCreate(userId: string, input: { doc: string; text: string; dryRun?: boolean }): Promise<{ commentId: string } | DryRunResult> {
    const s = await this.session(userId, SCOPES.commentWrite);
    const doc = await this.resolve(s, input.doc);
    const reg = await this.guardDoc(s, doc);
    if (this.isDry(input)) {
      await this.audit(userId, 'comment-create', { dryRun: true, docToken: doc.docToken }, reg);
      return { dryRun: true, plan: [{ action: 'comment' }] };
    }
    const data = await this.call(s, 'POST', `/open-apis/drive/v1/files/${encodeURIComponent(doc.docToken)}/comments`, { query: { file_type: 'docx' }, body: { reply_list: { replies: [{ content: this.replyContent(input.text) }] } } });
    const commentId = str(data.comment_id);
    if (!commentId) throw new FeishuDocError('feishu_unavailable', { reason: 'comment_without_id' });
    await this.audit(userId, 'comment-create', { docToken: doc.docToken, commentId }, reg);
    return { commentId };
  }

  async commentReply(userId: string, input: { doc: string; commentId: string; text: string; dryRun?: boolean }): Promise<{ replyId: string } | DryRunResult> {
    const s = await this.session(userId, SCOPES.commentWrite);
    const doc = await this.resolve(s, input.doc);
    const reg = await this.guardDoc(s, doc);
    if (this.isDry(input)) {
      await this.audit(userId, 'comment-reply', { dryRun: true, docToken: doc.docToken }, reg);
      return { dryRun: true, plan: [{ action: 'reply' }] };
    }
    const data = await this.call(s, 'POST', `/open-apis/drive/v1/files/${encodeURIComponent(doc.docToken)}/comments/${encodeURIComponent(input.commentId)}/replies`, { query: { file_type: 'docx' }, body: { content: this.replyContent(input.text) } });
    await this.audit(userId, 'comment-reply', { docToken: doc.docToken, commentId: input.commentId }, reg);
    return { replyId: str(data.reply_id) ?? '' };
  }

  async commentResolve(userId: string, input: { doc: string; commentId: string; solved: boolean; dryRun?: boolean }): Promise<{ solved: boolean } | DryRunResult> {
    const s = await this.session(userId, SCOPES.commentResolve);
    const doc = await this.resolve(s, input.doc);
    const reg = await this.guardDoc(s, doc);
    if (this.isDry(input)) {
      await this.audit(userId, 'comment-resolve', { dryRun: true, docToken: doc.docToken }, reg);
      return { dryRun: true, plan: [{ action: 'resolve_comment' }] };
    }
    await this.call(s, 'PATCH', `/open-apis/drive/v1/files/${encodeURIComponent(doc.docToken)}/comments/${encodeURIComponent(input.commentId)}`, { query: { file_type: 'docx' }, body: { is_solved: input.solved } });
    await this.audit(userId, 'comment-resolve', { docToken: doc.docToken, commentId: input.commentId, solved: input.solved }, reg);
    return { solved: input.solved };
  }

  // ---- versions ------------------------------------------------------------------------

  /**
   * A child node under the requirement's doc node holding a copy of its block
   * tree (spec §7, step 3's readable locked copy). The status callout becomes
   * a "locked" line; blocks that cannot be recreated become visible
   * placeholders (never dropped silently).
   */
  async snapshot(userId: string, input: { doc: string; title: string; lockedLine?: string | null; dryRun?: boolean }): Promise<{ node: DocRef; copied: number; placeholders: number; reused: boolean } | DryRunResult> {
    const s = await this.session(userId, SCOPES.snapshot);
    const source = await this.resolve(s, input.doc);
    if (!source.nodeToken || !source.spaceId) throw new FeishuDocError('feishu_invalid_request', { reason: 'not_a_wiki_node' });
    const reg = await this.guardDoc(s, source);
    if (this.isDry(input)) {
      const view = this.readView(source, await this.blocks(s, source.docToken));
      const record = (await this.docState(source.docToken)).snapshots[input.title.slice(0, 200)];
      await this.audit(userId, 'snapshot', { dryRun: true, docToken: source.docToken, blocks: view.blockCount }, reg);
      return { dryRun: true, plan: [
        { action: record ? 'reuse_node' : 'create_node', spaceId: source.spaceId, parentNodeToken: source.nodeToken, title: input.title.slice(0, 200) },
        { action: 'copy_blocks', blocks: Math.max(0, view.blockCount - 1) },
      ] };
    }
    return this.withDocLock(source.docToken, () => this.snapshotLocked(s, userId, source, input, reg));
  }

  /**
   * Idempotent per (document, title): the hub remembers the child node it
   * created; a retry after a failed copy reuses that node (clearing whatever
   * half-copy it holds) instead of creating another "vN 已确认" node, and a
   * completed one is returned as it is.
   */
  private async snapshotLocked(s: Session, userId: string, source: DocRef, input: { title: string; lockedLine?: string | null }, reg: FeishuDocRegistration): Promise<{ node: DocRef; copied: number; placeholders: number; reused: boolean }> {
    const title = input.title.slice(0, 200);
    const state = await this.docState(source.docToken);
    const record = state.snapshots[title];
    if (record?.complete) {
      try {
        return { node: await this.resolve(s, record.nodeToken), copied: 0, placeholders: 0, reused: true };
      } catch (error) {
        if (!(error instanceof FeishuDocError) || error.code !== 'feishu_doc_not_found') throw error;
        // Deleted in Feishu: make a new one below.
      }
    }
    let node: WikiNode | null = null;
    if (record && !record.complete) {
      node = { spaceId: source.spaceId!, nodeToken: record.nodeToken, objToken: record.docToken, objType: 'docx', title, hasChild: false, parentNodeToken: source.nodeToken };
      // Clear a half-copy: the node is ours (we created it and never finished it).
      const leftover = await this.pinnedRead(s, node.objToken).catch((error: unknown) => {
        if (error instanceof FeishuDocError && error.code === 'feishu_doc_not_found') return null;
        throw error;
      });
      if (leftover === null) node = null;
      else if (leftover.top.length) await this.deleteRange(s, node.objToken, node.objToken, 0, leftover.top.length, leftover.revision);
    }
    if (!node) {
      const data = await this.call(s, 'POST', `/open-apis/wiki/v2/spaces/${encodeURIComponent(source.spaceId!)}/nodes`, {
        body: { obj_type: 'docx', node_type: 'origin', parent_node_token: source.nodeToken, title },
      });
      node = this.node(data.node);
      if (!node) throw new FeishuDocError('feishu_unavailable', { reason: 'create_without_node' });
      // The locked copy is ours too (same project/requirement as its source).
      await this.register(userId, node, reg.createdIn ?? reg.spaceId, source.nodeToken, reg.projectKey, reg.reqId);
      state.snapshots[title] = { nodeToken: node.nodeToken, docToken: node.objToken, complete: false };
      await this.saveDocState(state, userId);
    }
    const view = this.readView(source, await this.blocks(s, source.docToken));
    const all = new Map<string, FeishuBlock>();
    let placeholders = 0;
    const take = (id: string): boolean => {
      const block = view.index.get(id);
      if (!block) return false;
      if (!COPYABLE_TYPES.has(block.block_type)) {
        all.set(id, placeholderTextBlock(block));
        placeholders += 1;
        return true;
      }
      const kids = (block.children ?? []).filter(take);
      all.set(id, { ...block, children: kids });
      return true;
    };
    const top: string[] = [];
    if (input.lockedLine) {
      all.set('locked_line', { block_id: 'locked_line', block_type: BLOCK.text, text: { elements: textElements(input.lockedLine, { bold: true }) } });
      top.push('locked_line');
    }
    for (const id of view.top) if (id !== view.statusBlockId && take(id)) top.push(id);
    // Token from what is copied where, at the child's current revision: a network retry of
    // this call is applied once, while a copy after clearing a half-copy (new revision) is not skipped.
    const child = await this.pinnedRead(s, node.objToken);
    await this.insert(s, node.objToken, node.objToken, 0, top, all, createHash('sha256').update(JSON.stringify(['snapshot', node.objToken, child.revision, top.map((id) => all.get(id))])).digest('hex').slice(0, 32), child.revision);
    state.snapshots[title] = { nodeToken: node.nodeToken, docToken: node.objToken, complete: true };
    await this.saveDocState(state, userId);
    await this.audit(userId, 'snapshot', { docToken: source.docToken, childNodeToken: node.nodeToken, childDocToken: node.objToken, blocks: all.size, placeholders, resumed: Boolean(record) }, reg);
    return { node: await this.refFor(s, { ...node, spaceId: node.spaceId || source.spaceId! }), copied: all.size, placeholders, reused: false };
  }

  async children(userId: string, input: { doc: string }): Promise<{ items: WikiNode[] }> {
    const s = await this.session(userId, SCOPES.children);
    const doc = await this.resolve(s, input.doc);
    if (!doc.nodeToken || !doc.spaceId) return { items: [] };
    const items: WikiNode[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const data = await this.call(s, 'GET', `/open-apis/wiki/v2/spaces/${encodeURIComponent(doc.spaceId)}/nodes`, { query: { page_size: 50, page_token: pageToken, parent_node_token: doc.nodeToken } });
      items.push(...((data.items as unknown[] | undefined) ?? []).map((raw) => this.node(raw)).filter((n): n is WikiNode => n !== null));
      pageToken = data.has_more === true ? (str(data.page_token) ?? undefined) : undefined;
      if (!pageToken) break;
    }
    return { items };
  }
}

/**
 * Pair the agent's sections with the document's (spec §5): preamble with
 * preamble; a heading with the first unused document section of the same
 * text, in order (so duplicate headings pair one to one and never share a
 * base entry), else with the section whose heading WE last wrote under that
 * text (a human renamed it: no duplicate section appears).
 */
export function pairSections(docs: readonly Section[], incoming: readonly Section[], base: Record<string, FeishuDocSectionBase>): Map<Section, Section | null> {
  const used = new Set<string>();
  const out = new Map<Section, Section | null>();
  for (const n of incoming) {
    let d: Section | null = null;
    if (n.key === PREAMBLE_KEY) {
      d = docs.find((c) => !used.has(c.key) && c.key === PREAMBLE_KEY) ?? null;
    } else {
      const k = headingMatchKey(n.heading);
      d = docs.find((c) => !used.has(c.key) && c.key !== PREAMBLE_KEY && headingMatchKey(c.heading) === k)
        ?? docs.find((c) => !used.has(c.key) && c.key !== PREAMBLE_KEY && base[c.key] !== undefined && headingMatchKey(base[c.key]!.heading) === k)
        ?? null;
    }
    if (d) used.add(d.key);
    out.set(n, d);
  }
  return out;
}

/**
 * What the agent produces when it echoes section `d` unchanged: content that
 * Markdown cannot carry (an image, an embedded sheet) comes back as its
 * placeholder, so "unchanged" is judged against this, not against `d.fp`.
 */
export function echoFingerprint(d: Section): string {
  const converted = markdownToBlocks(d.markdown);
  return fingerprint(renderBlocks(indexBlocks(converted.blocks), converted.firstLevelBlockIds));
}

/**
 * A write that stopped after inserting and before deleting (or renaming):
 * the section is [heading][old body][new body], or [old heading][new body].
 * Returns the old blocks to delete and whether the heading still needs its
 * new text, or null when the section does not have that shape.
 */
export function recoverHalfWrite(index: ReadonlyMap<string, FeishuBlock>, d: Section, n: Section, b: FeishuDocSectionBase): { remove: string[]; rename: boolean } | null {
  if (d.headingBlockId && n.headingBlockId && d.level !== n.level) return null;
  const current = headingMatchKey(d.heading);
  if (d.headingBlockId && current !== headingMatchKey(b.heading) && current !== headingMatchKey(n.heading)) return null;
  const rename = d.headingBlockId !== null && current !== headingMatchKey(n.heading);
  const bodyIds = d.headingBlockId ? d.blockIds.slice(1) : d.blockIds;
  if (d.bodyFp === n.bodyFp) return rename ? { remove: [], rename } : null;
  for (let k = 1; k < bodyIds.length; k += 1) {
    if (bodyFingerprint(index, bodyIds.slice(0, k)) === b.bodyFp && bodyFingerprint(index, bodyIds.slice(k)) === n.bodyFp) return { remove: bodyIds.slice(0, k), rename };
  }
  return null;
}
