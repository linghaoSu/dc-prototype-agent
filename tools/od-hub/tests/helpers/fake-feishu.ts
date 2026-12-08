import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { markdownToBlocks, type FeishuBlock } from '../../src/server/feishu-doc-markdown.js';

/**
 * One fake Feishu host for specs/current/feishu-requirements.md tests: the
 * accounts endpoints (device authorization, revoke) and the OpenAPI endpoints
 * the hub calls (token, user_info, tenant token, wiki, docx, comments). Point
 * FEISHU_ACCOUNTS_URL and FEISHU_OPEN_URL at `url`. Documents are in memory;
 * `blocks/convert` uses the hub's own local converter so tests can round-trip.
 */

export interface FakePerson {
  openId: string;
  unionId: string;
  name: string;
}

type Answer = { status?: number; body: Record<string, unknown> };

interface Doc {
  token: string;
  owner: string;
  spaceId: string;
  nodeToken: string;
  parentNodeToken: string | null;
  title: string;
  revision: number;
  blocks: Map<string, FeishuBlock>;
  /**
   * Every revision's full block state. A positional write sent with
   * `document_revision_id=R` is applied to the blocks that sat at those
   * positions in revision R — what the live probe (2026-11-20) showed Feishu
   * does: delete [0,1) at R=2 after a human inserted at the top removed the
   * old first block, not the human one.
   */
  history: Map<number, Map<string, FeishuBlock>>;
}

export class FakeFeishu {
  server: Server | null = null;
  url = '';
  /** Every request, for "no token in the URL" checks and call counts. */
  requests: Array<{ method: string; path: string; auth: string | null }> = [];
  deviceAnswers: Answer[] = [];
  oauthCode: string | null = null;
  /** Per-call overrides for the refresh grant; empty → rotate normally. */
  refreshAnswers: Answer[] = [];
  refreshCalls = 0;
  revoked: string[] = [];
  /** Token → person (user tokens) / app id (tenant tokens). */
  readonly userTokens = new Map<string, FakePerson>();
  readonly refreshTokens = new Map<string, FakePerson>();
  readonly tenantTokens = new Map<string, string>();
  /** The person the next device-code success is issued to. */
  scanner: FakePerson = { openId: 'ou_alice_app', unionId: 'on_alice', name: 'Alice Feishu' };
  /** Remaining forced answers for doc API calls: status/code sequence. */
  docFailures: Answer[] = [];
  convertRefused = false;
  /** Fail mutating document calls number `at` … `at + count - 1` (1-based) with HTTP 503. */
  failMutations: { at: number; count: number } | null = null;
  mutations = 0;
  /** Runs once, right before the next mutating document call is applied (a human editing mid-write). */
  beforeMutation: (() => void) | null = null;
  /** Answer user_info without union_id. */
  omitUnionId = false;
  readonly docs = new Map<string, Doc>();
  readonly comments = new Map<string, Array<{ comment_id: string; is_solved: boolean; reply_list: { replies: Array<Record<string, unknown>> } }>>();
  readonly webhookMessages: Array<{ hookId: string; body: Record<string, unknown> }> = [];
  readonly imMessages: Array<{ messageId: string; chatId: string; msgType: string; content: string; senderId: string; senderType: string; createTime: string }> = [];
  readonly imChats: Array<{ chat_id: string; name: string; description: string; chat_mode: string }> = [
    { chat_id: 'oc_group_alpha', name: '产研需求对齐群', description: 'Demand intake group', chat_mode: 'group' },
  ];
  readonly tasks = new Map<string, { guid: string; task_id: string; summary: string; description: string | null; completed_at: string; url: string; owner: string }>();
  private seq = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res).catch((error) => this.send(res, 500, { code: -1, msg: String(error) })));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  next(prefix: string): string {
    this.seq += 1;
    return `${prefix}${String(this.seq).padStart(6, '0')}`;
  }

  /** When set, tokens are issued with exactly this scope string. */
  scopeOverride: string | null = null;

  issue(person: FakePerson, expiresIn = 7200): Record<string, unknown> {
    const access = this.next('u-ACCESS-SECRET-');
    const refresh = this.next('r-REFRESH-SECRET-');
    this.userTokens.set(access, person);
    this.refreshTokens.set(refresh, person);
    if (this.scopeOverride !== null) return { code: 0, access_token: access, expires_in: expiresIn, refresh_token: refresh, refresh_token_expires_in: 604_800, token_type: 'Bearer', scope: this.scopeOverride };
    return { code: 0, access_token: access, expires_in: expiresIn, refresh_token: refresh, refresh_token_expires_in: 604_800, token_type: 'Bearer', scope: 'offline_access docx:document:readonly docx:document:write_only wiki:node:create wiki:node:read wiki:node:retrieve wiki:node:copy wiki:space:read wiki:space:retrieve docs:document.comment:read docs:document.comment:create docs:document.comment:update drive:drive.metadata:readonly search:docs:read sheets:spreadsheet:read sheets:spreadsheet.meta:read base:app:read base:table:read base:record:retrieve base:field:read base:view:read' };
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private ok(res: ServerResponse, data: unknown): void {
    this.send(res, 200, { code: 0, msg: 'success', data });
  }

  /** Create a doc owned by `owner` directly (a human-made doc). */
  seedDoc(owner: string, title: string, spaceId = 'space_1', parentNodeToken: string | null = null): Doc {
    const token = this.next('Doxcn');
    const nodeToken = this.next('wikcn');
    const root: FeishuBlock = { block_id: token, block_type: 1, page: { elements: [{ text_run: { content: title } }] }, children: [] };
    const doc: Doc = { token, owner, spaceId, nodeToken, parentNodeToken, title, revision: 1, blocks: new Map([[token, root]]), history: new Map() };
    doc.history.set(1, this.cloneBlocks(doc.blocks));
    this.docs.set(token, doc);
    return doc;
  }

  docByNode(nodeToken: string): Doc | undefined {
    return [...this.docs.values()].find((d) => d.nodeToken === nodeToken);
  }

  topIds(doc: Doc): string[] {
    return doc.blocks.get(doc.token)!.children ?? [];
  }

  /** A human adds a paragraph right after `afterId` (top level). */
  humanInsertAfter(doc: Doc, afterId: string | null, text: string, blockType = 2, extra: Record<string, unknown> = {}): string {
    const id = this.next('doxhuman');
    const key = blockType === 2 ? 'text' : blockType === 27 ? 'image' : 'text';
    const block: FeishuBlock = { block_id: id, block_type: blockType, parent_id: doc.token, [key]: blockType === 27 ? { token: 'img_tok' } : { elements: [{ text_run: { content: text } }] }, ...extra };
    doc.blocks.set(id, block);
    const top = doc.blocks.get(doc.token)!.children!;
    top.splice(afterId === null ? 0 : top.indexOf(afterId) + 1, 0, id);
    this.bump(doc);
    return id;
  }

  /** A human callout (with one line) inserted at index `at` of the top level. */
  humanCallout(doc: Doc, at: number, line: string): string {
    const id = this.next('doxcallout');
    const child = this.next('doxline');
    doc.blocks.set(child, { block_id: child, block_type: 2, parent_id: id, text: { elements: [{ text_run: { content: line } }] } });
    doc.blocks.set(id, { block_id: id, block_type: 19, parent_id: doc.token, callout: { emoji_id: 'bulb' }, children: [child] });
    doc.blocks.get(doc.token)!.children!.splice(at, 0, id);
    this.bump(doc);
    return id;
  }

  /** A human deletes top-level blocks. */
  humanDelete(doc: Doc, ids: string[]): void {
    const root = doc.blocks.get(doc.token)!;
    root.children = (root.children ?? []).filter((id) => !ids.includes(id));
    for (const id of ids) this.removeTree(doc, id);
    this.bump(doc);
  }

  /** A human edit: replace a text-bearing block's text. */
  humanEdit(doc: Doc, blockId: string, text: string): void {
    const block = doc.blocks.get(blockId)!;
    const key = Object.keys(block).find((k) => /^(text|heading\d|bullet|ordered|todo)$/.test(k))!;
    (block[key] as { elements: unknown[] }).elements = [{ text_run: { content: text } }];
    this.bump(doc);
  }

  /** Client tokens already applied (Feishu answers a repeat with success and does nothing). */
  readonly appliedTokens = new Map<string, unknown>();
  dedupedTokens = 0;
  /** Every batch_delete: the revision it was pinned to and the blocks it removed. */
  deletes: Array<{ rev: number; start: number; end: number; ids: string[] }> = [];

  private cloneBlocks(blocks: Map<string, FeishuBlock>): Map<string, FeishuBlock> {
    return new Map([...blocks].map(([k, v]) => [k, JSON.parse(JSON.stringify(v)) as FeishuBlock]));
  }

  bump(doc: Doc): void {
    doc.revision += 1;
    doc.history.set(doc.revision, this.cloneBlocks(doc.blocks));
  }

  /** The children of `parentId` as they were at revision `rev` (null = current). */
  childrenAt(doc: Doc, parentId: string, rev: number | null): string[] {
    const blocks = rev === null || rev === doc.revision ? doc.blocks : doc.history.get(rev);
    if (!blocks) throw new Error(`no revision ${rev}`);
    return [...(blocks.get(parentId)?.children ?? [])];
  }

  private insertTree(doc: Doc, parentId: string, index: number, childrenIds: string[], descendants: FeishuBlock[]): Array<{ temporary_block_id: string; block_id: string }> {
    const byTmp = new Map(descendants.map((b) => [b.block_id, b]));
    const relations: Array<{ temporary_block_id: string; block_id: string }> = [];
    const create = (tmpId: string, parent: string): string => {
      const src = byTmp.get(tmpId);
      if (!src) throw new Error(`missing descendant ${tmpId}`);
      if (src.table && (src.table as { property?: { merge_info?: unknown } }).property?.merge_info) throw new Error('merge_info must be stripped');
      const id = this.next('doxcn');
      relations.push({ temporary_block_id: tmpId, block_id: id });
      const { children, block_id: _b, ...rest } = src;
      const block: FeishuBlock = { ...JSON.parse(JSON.stringify(rest)), block_id: id, parent_id: parent };
      doc.blocks.set(id, block);
      block.children = (children ?? []).map((c) => create(c, id));
      if (block.block_type === 31) (block.table as Record<string, unknown>).cells = [...block.children];
      return id;
    };
    const parent = doc.blocks.get(parentId)!;
    const created = childrenIds.map((tmp) => create(tmp, parentId));
    const list = parent.children ?? [];
    list.splice(index < 0 ? list.length : index, 0, ...created);
    parent.children = list;
    this.bump(doc);
    return relations;
  }

  private removeTree(doc: Doc, id: string): void {
    const block = doc.blocks.get(id);
    if (!block) return;
    for (const c of block.children ?? []) this.removeTree(doc, c);
    doc.blocks.delete(id);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', this.url);
    const auth = (req.headers.authorization as string | undefined) ?? null;
    this.requests.push({ method: req.method ?? '', path: url.pathname + url.search, auth });
    const json = () => (raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
    const form = () => Object.fromEntries(new URLSearchParams(raw));
    const p = url.pathname;

    // ---- accounts ----
    if (p === '/oauth/v1/device_authorization') {
      if (!auth?.startsWith('Basic ')) return this.send(res, 401, { error: 'invalid_client' });
      const f = form();
      if (!f.scope?.includes('docx:document:write_only')) return this.send(res, 400, { error: 'invalid_scope' });
      const n = this.next('');
      return this.send(res, 200, { device_code: `dev-DEVICE-SECRET-${n}`, user_code: `UC${n}`, verification_uri: 'https://accounts.feishu.cn/oauth/v1/device/verify', verification_uri_complete: `https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=${n}`, expires_in: 600, interval: 5 });
    }
    if (p === '/oauth/v1/revoke') {
      this.revoked.push(form().token ?? '');
      return this.send(res, 200, {});
    }
    // ---- identity ----
    if (p === '/oauth/v3/token' && req.method === 'POST' && this.oauthCode !== null) {
      const grant = form();
      if (grant.grant_type !== 'authorization_code' || grant.code !== this.oauthCode) {
        return this.send(res, 400, { code: 20003, error: 'invalid_grant' });
      }
      this.oauthCode = null;
      return this.send(res, 200, this.issue(this.scanner));
    }
    if (p === '/open-apis/authen/v2/oauth/token') {
      const body = json();
      if (body.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
        const answer = this.deviceAnswers.length > 1 ? this.deviceAnswers.shift()! : this.deviceAnswers[0] ?? { status: 400, body: { error: 'authorization_pending' } };
        if (answer.body.access_token === 'ISSUE') return this.send(res, 200, this.issue(this.scanner));
        return this.send(res, answer.status ?? 200, answer.body);
      }
      if (body.grant_type === 'refresh_token') {
        this.refreshCalls += 1;
        const forced = this.refreshAnswers.shift();
        if (forced) return this.send(res, forced.status ?? 200, forced.body);
        const person = this.refreshTokens.get(String(body.refresh_token));
        if (!person) return this.send(res, 400, { code: 20064, error: 'invalid_grant' });
        this.refreshTokens.delete(String(body.refresh_token));
        return this.send(res, 200, this.issue(person));
      }
      return this.send(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/open-apis/auth/v3/tenant_access_token/internal') {
      const body = json();
      const token = this.next('t-TENANT-SECRET-');
      this.tenantTokens.set(token, String(body.app_id));
      return this.send(res, 200, { code: 0, tenant_access_token: token, expire: 7200 });
    }
    // ---- custom bot webhook (no Bearer token) ----
    if (/^\/open-apis\/bot\/v2\/hook\/([^/]+)$/.exec(p) && req.method === 'POST') {
      const hookId = p.split('/').pop()!;
      const body = json();
      this.webhookMessages.push({ hookId, body });
      return this.send(res, 200, { code: 0, msg: 'success', StatusCode: 0, StatusMessage: 'success' });
    }
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    // ---- app bot IM send (tenant token) ----
    if (p === '/open-apis/im/v1/messages' && req.method === 'POST') {
      if (!this.tenantTokens.has(bearer)) return this.send(res, 400, { code: 99991663, msg: 'tenant token required' });
      const body = json();
      const chatId = String(body.receive_id ?? '');
      const messageId = this.next('om_');
      this.imMessages.push({
        messageId,
        chatId,
        msgType: String(body.msg_type ?? 'interactive'),
        content: String(body.content ?? ''),
        senderId: 'cli_app',
        senderType: 'app',
        createTime: String(Date.now()),
      });
      return this.ok(res, { message_id: messageId });
    }
    if (p === '/open-apis/authen/v1/user_info') {
      const person = this.userTokens.get(bearer);
      if (!person) return this.send(res, 401, { code: 99991663, msg: 'invalid token' });
      return this.ok(res, { name: person.name, en_name: person.name, avatar_url: 'https://s1.example/avatar.png', open_id: person.openId, ...(this.omitUnionId ? {} : { union_id: person.unionId }), tenant_key: 'tk_1' });
    }
    // ---- documents (user token) ----
    if (p === '/open-apis/docx/v1/documents/blocks/convert') {
      if (!this.tenantTokens.has(bearer)) return this.send(res, 400, { code: 99991663, msg: 'tenant token required' });
      if (this.convertRefused) return this.send(res, 400, { code: 1770032, msg: 'forbidden' });
      const converted = markdownToBlocks(String(json().content ?? ''));
      // Feishu returns merge_info on tables; the hub must strip it before inserting.
      for (const b of converted.blocks) if (b.block_type === 31) ((b.table as Record<string, unknown>).property as Record<string, unknown>).merge_info = [{ row_span: 1, col_span: 1 }];
      return this.ok(res, { first_level_block_ids: converted.firstLevelBlockIds, blocks: converted.blocks });
    }
    const person = this.userTokens.get(bearer);
    if (!person) return this.send(res, 400, { code: 99991663, msg: 'invalid access token' });
    const failure = this.docFailures.shift();
    if (failure) return this.send(res, failure.status ?? 200, failure.body);
    if (req.method === 'PATCH' || req.method === 'DELETE' || p.endsWith('/descendant')) {
      this.mutations += 1;
      const f = this.failMutations;
      if (f && this.mutations >= f.at && this.mutations < f.at + f.count) return this.send(res, 503, { code: 1, msg: 'unavailable' });
      const hook = this.beforeMutation;
      this.beforeMutation = null;
      hook?.();
    }
    const docFor = (token: string) => {
      const doc = this.docs.get(token);
      if (!doc) return { error: () => this.send(res, 404, { code: 1770002, msg: 'not found' }) };
      if (doc.owner !== person.openId) return { error: () => this.send(res, 403, { code: 1770032, msg: 'forbidden' }) };
      return { doc };
    };
    let m: RegExpExecArray | null;
    if (p === '/open-apis/wiki/v2/spaces' && req.method === 'GET') {
      return this.ok(res, { items: [{ space_id: 'space_1', name: 'Team space', description: 'd' }], has_more: false });
    }
    if ((m = /^\/open-apis\/wiki\/v2\/spaces\/([^/]+)\/nodes$/.exec(p))) {
      const space = decodeURIComponent(m[1]!);
      const spaceId = space === 'my_library' ? `lib_${person.openId}` : space;
      if (req.method === 'POST') {
        const body = json();
        const doc = this.seedDoc(person.openId, String(body.title ?? ''), spaceId, (body.parent_node_token as string | undefined) ?? null);
        return this.ok(res, { node: this.nodeView(doc) });
      }
      const parent = url.searchParams.get('parent_node_token');
      const items = [...this.docs.values()].filter((d) => d.spaceId === spaceId && d.parentNodeToken === (parent || null) && d.owner === person.openId).map((d) => this.nodeView(d));
      return this.ok(res, { items, has_more: false });
    }
    if (p === '/open-apis/wiki/v2/spaces/get_node') {
      const token = url.searchParams.get('token') ?? '';
      const doc = url.searchParams.get('obj_type') === 'docx' ? this.docs.get(token) : this.docByNode(token);
      if (!doc) return this.send(res, 400, { code: 131005, msg: 'not found' });
      if (doc.owner !== person.openId) return this.send(res, 400, { code: 131006, msg: 'permission denied' });
      return this.ok(res, { node: this.nodeView(doc) });
    }
    if (p === '/open-apis/drive/v1/metas/batch_query') {
      const token = String(((json().request_docs as Array<{ doc_token: string }>) ?? [])[0]?.doc_token ?? '');
      return this.ok(res, { metas: [{ doc_token: token, url: `https://example.feishu.cn/docx/${token}` }] });
    }
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)$/.exec(p))) {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      return this.ok(res, { document: { document_id: found.doc.token, revision_id: found.doc.revision, title: found.doc.title } });
    }
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks$/.exec(p))) {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      const rev = Number(url.searchParams.get('document_revision_id') ?? -1);
      const state = rev > 0 && rev !== found.doc.revision ? found.doc.history.get(rev) : found.doc.blocks;
      if (!state) return this.send(res, 400, { code: 1770001, msg: 'invalid revision' });
      const all = [...state.values()];
      const size = Number(url.searchParams.get('page_size') ?? 500);
      const start = Number(url.searchParams.get('page_token') ?? 0);
      // Small pages exercise pagination.
      const page = Math.min(size, 7);
      return this.ok(res, { items: all.slice(start, start + page), has_more: start + page < all.length, page_token: String(start + page) });
    }
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)\/children$/.exec(p)) && req.method === 'GET') {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      const block = found.doc.blocks.get(m[2]!);
      if (!block) return this.send(res, 400, { code: 1770002, msg: 'block not found' });
      return this.ok(res, { items: (block.children ?? []).map((id) => found.doc!.blocks.get(id)), has_more: false });
    }
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)\/descendant$/.exec(p))) {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      const body = json();
      const token = url.searchParams.get('client_token');
      if (token !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
        return this.send(res, 400, { code: 1770001, msg: 'invalid param: client_token must be a valid uuid' });
      }
      if (token && this.appliedTokens.has(token)) {
        this.dedupedTokens += 1;
        return this.ok(res, this.appliedTokens.get(token));
      }
      const rev = Number(url.searchParams.get('document_revision_id') ?? -1);
      let index = Number(body.index ?? -1);
      if (rev > 0 && index > 0) {
        const atRev = this.childrenAt(found.doc, m[2]!, rev);
        if (index > atRev.length) return this.send(res, 400, { code: 1770001, msg: 'index out of range' });
        if (rev !== found.doc.revision) {
          // Position at revision `rev`: after the block that was at index-1 then.
          const anchor = atRev[index - 1];
          const now = found.doc.blocks.get(m[2]!)!.children ?? [];
          if (!anchor || !now.includes(anchor)) return this.send(res, 400, { code: 1770001, msg: 'anchor gone' });
          index = now.indexOf(anchor) + 1;
        }
      }
      const relations = this.insertTree(found.doc, m[2]!, index, body.children_id as string[], body.descendants as FeishuBlock[]);
      const answer = { block_id_relations: relations, document_revision_id: found.doc.revision };
      if (token) this.appliedTokens.set(token, answer);
      return this.ok(res, answer);
    }
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)\/children\/batch_delete$/.exec(p))) {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      const body = json();
      const parent = found.doc.blocks.get(m[2]!)!;
      const rev = Number(url.searchParams.get('document_revision_id') ?? -1);
      const start = Number(body.start_index);
      const end = Number(body.end_index);
      // -1: the current positions. A revision: the blocks at those positions then (still present).
      const targets = rev > 0 && rev !== found.doc.revision
        ? this.childrenAt(found.doc, m[2]!, rev).slice(start, end)
        : (parent.children ?? []).slice(start, end);
      this.deletes.push({ rev, start, end, ids: targets });
      parent.children = (parent.children ?? []).filter((id) => !targets.includes(id));
      for (const id of targets) this.removeTree(found.doc, id);
      this.bump(found.doc);
      return this.ok(res, { document_revision_id: found.doc.revision });
    }
    if ((m = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)$/.exec(p)) && req.method === 'PATCH') {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      const token = url.searchParams.get('client_token');
      if (token !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
        return this.send(res, 400, { code: 1770001, msg: 'invalid param: client_token must be a valid uuid' });
      }
      const block = found.doc.blocks.get(m[2]!);
      if (!block) return this.send(res, 400, { code: 1770002, msg: 'block not found' });
      const key = Object.keys(block).find((k) => /^(text|heading\d|bullet|ordered|todo|code|quote)$/.test(k))!;
      (block[key] as { elements: unknown }).elements = (json().update_text_elements as { elements: unknown }).elements;
      this.bump(found.doc);
      return this.ok(res, { document_revision_id: found.doc.revision });
    }
    if ((m = /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments(?:\/([^/]+))?(\/replies)?$/.exec(p))) {
      const found = docFor(m[1]!);
      if (!found.doc) return found.error();
      const list = this.comments.get(found.doc.token) ?? [];
      this.comments.set(found.doc.token, list);
      if (!m[2] && req.method === 'POST') {
        const body = json() as { reply_list: { replies: Array<Record<string, unknown>> } };
        const comment = { comment_id: this.next('c'), is_solved: false, reply_list: { replies: body.reply_list.replies.map((r) => ({ ...r, reply_id: this.next('r'), user_id: person.openId })) } };
        list.push(comment);
        return this.ok(res, comment);
      }
      if (!m[2]) return this.ok(res, { items: list.filter((c) => url.searchParams.get('is_solved') !== 'false' || !c.is_solved), has_more: false });
      const comment = list.find((c) => c.comment_id === m![2]);
      if (!comment) return this.send(res, 404, { code: 1069902, msg: 'no comment' });
      if (m[3]) {
        const reply = { ...(json() as Record<string, unknown>), reply_id: this.next('r'), user_id: person.openId };
        comment.reply_list.replies.push(reply);
        return this.ok(res, reply);
      }
      comment.is_solved = json().is_solved === true;
      return this.ok(res, {});
    }
    if (p === '/open-apis/im/v1/chats' && req.method === 'GET') {
      return this.ok(res, { items: this.imChats, has_more: false });
    }
    if (p === '/open-apis/im/v1/messages' && req.method === 'GET') {
      const chatId = url.searchParams.get('container_id') ?? '';
      const items = this.imMessages
        .filter((msg) => !chatId || msg.chatId === chatId)
        .map((msg) => ({
          message_id: msg.messageId,
          msg_type: msg.msgType,
          create_time: msg.createTime,
          sender: { id: msg.senderId, sender_type: msg.senderType },
          body: { content: msg.content },
        }));
      return this.ok(res, { items, has_more: false });
    }
    if (p === '/open-apis/task/v2/tasks' && req.method === 'POST') {
      const body = json();
      const guid = this.next('task_');
      const task = {
        guid,
        task_id: `T-${guid.slice(-4)}`,
        summary: String(body.summary ?? ''),
        description: typeof body.description === 'string' ? body.description : null,
        completed_at: '0',
        url: `${this.url}/tasks/${guid}`,
        owner: person.openId,
      };
      this.tasks.set(guid, task);
      return this.ok(res, { task });
    }
    if ((m = /^\/open-apis\/task\/v2\/tasks\/([^/]+)$/.exec(p))) {
      const task = this.tasks.get(decodeURIComponent(m[1]!));
      if (!task) return this.send(res, 404, { code: 1470404, msg: 'task not found' });
      if (task.owner !== person.openId) return this.send(res, 403, { code: 1770032, msg: 'forbidden' });
      if (req.method === 'GET') return this.ok(res, { task });
      if (req.method === 'PATCH') {
        const body = json();
        const patch = (body.task as Record<string, unknown> | undefined) ?? {};
        if (typeof patch.summary === 'string') task.summary = patch.summary;
        if (typeof patch.description === 'string') task.description = patch.description;
        if (typeof patch.completed_at === 'string') task.completed_at = patch.completed_at;
        return this.ok(res, { task });
      }
    }
    this.send(res, 404, { code: 404, msg: `no route ${req.method} ${p}` });
  }

  nodeView(doc: Doc): Record<string, unknown> {
    const hasChild = [...this.docs.values()].some((d) => d.parentNodeToken === doc.nodeToken);
    return { space_id: doc.spaceId, node_token: doc.nodeToken, obj_token: doc.token, obj_type: 'docx', title: doc.title, has_child: hasChild, parent_node_token: doc.parentNodeToken ?? '' };
  }
}
