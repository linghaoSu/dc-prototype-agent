import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface FakeFeishuSpace {
  spaceId: string;
  name: string;
  description: string;
}

export interface FakeFeishuNode {
  spaceId: string;
  nodeToken: string;
  objToken: string;
  objType: 'docx';
  title: string;
  hasChild: boolean;
  parentNodeToken: string | null;
}

export interface FakeFeishuBlock {
  block_id: string;
  block_type: number;
  parent_id?: string;
  children?: string[];
  heading1?: { elements: Array<{ text_run: { content: string } }> };
  heading2?: { elements: Array<{ text_run: { content: string } }> };
  text?: { elements: Array<{ text_run: { content: string } }> };
}

export interface FakeFeishuCommentReply {
  reply_id: string;
  user_id: string;
  create_time: number;
  content: { elements: Array<{ type: string; text_run?: { text: string } }> };
}

export interface FakeFeishuComment {
  comment_id: string;
  is_solved: boolean;
  quote: string | null;
  create_time: number;
  reply_list: { replies: FakeFeishuCommentReply[] };
}

export interface FakeFeishuBotNotification {
  hookId: string;
  method: string;
  path: string;
  body: Record<string, unknown>;
  receivedAt: string;
}

export interface FakeFeishuProjectTask {
  guid: string;
  key: string;
  summary: string;
  description: string;
  status: 'todo' | 'in_progress' | 'in_review' | 'done';
  completedAt: string | null;
  url: string;
  updatedAt: string;
}

export interface FakeFeishuRequestEntry {
  method: string;
  path: string;
  status: number;
  authorizationTail: string | null;
}

export interface FakeFeishuServer {
  url: string;
  webhookUrl: (hookId?: string) => string;
  requestLog: FakeFeishuRequestEntry[];
  botNotifications: FakeFeishuBotNotification[];
  imMessages: Array<{ receiveId: string; body: Record<string, unknown>; receivedAt: string }>;
  seedSpace(space: FakeFeishuSpace): void;
  seedNode(node: Omit<FakeFeishuNode, 'objType' | 'hasChild'> & { hasChild?: boolean }): FakeFeishuNode;
  setOnboardOutcome(outcome: 'completed' | 'pending' | 'expired' | 'denied'): void;
  setAuthorizeOutcome(outcome: 'completed' | 'pending' | 'expired' | 'denied'): void;
  setGrantedScopes(scopes: string[]): void;
  injectFault(fault: 'rate_limit' | 'unavailable' | 'token_invalid' | 'missing_scope' | null): void;
  simulateExternalDocEdit(docToken: string, heading: string, paragraphText: string): number;
  getDocRevision(docToken: string): number | null;
  listComments(docToken: string): FakeFeishuComment[];
  tasks(): FakeFeishuProjectTask[];
  mutateTaskStatus(guid: string, status: FakeFeishuProjectTask['status']): FakeFeishuProjectTask;
  close(): Promise<void>;
}

export interface StartFakeFeishuServerOptions {
  defaultOpenId?: string;
  defaultUserName?: string;
  defaultUserEmail?: string;
  initialScopes?: string[];
}

interface DocRecord {
  docToken: string;
  title: string;
  revision: number;
  blocks: FakeFeishuBlock[];
  comments: FakeFeishuComment[];
}

export async function startFakeFeishuServer(
  options: StartFakeFeishuServerOptions = {},
): Promise<FakeFeishuServer> {
  const openId = options.defaultOpenId ?? 'ou_e2e_feishu_user';
  const userName = options.defaultUserName ?? 'Feishu Tester';
  const userEmail = options.defaultUserEmail ?? 'feishu-tester@example.test';
  let grantedScopes = [...(options.initialScopes ?? [
    'offline_access',
    'docx:document:readonly',
    'docx:document:write_only',
    'wiki:node:create',
    'wiki:node:read',
    'wiki:node:retrieve',
    'wiki:space:read',
    'docs:document.comment:read',
    'docs:document.comment:create',
    'docs:document.comment:update',
    'task:task:read',
    'task:task:write',
    'im:chat:readonly',
    'im:message:readonly',
  ])];

  let onboardOutcome: 'completed' | 'pending' | 'expired' | 'denied' = 'completed';
  let authorizeOutcome: 'completed' | 'pending' | 'expired' | 'denied' = 'completed';
  let activeFault: 'rate_limit' | 'unavailable' | 'token_invalid' | 'missing_scope' | null = null;

  const spaces = new Map<string, FakeFeishuSpace>();
  const nodes = new Map<string, FakeFeishuNode>();
  const docs = new Map<string, DocRecord>();
  const tasksMap = new Map<string, FakeFeishuProjectTask>();
  const requestedScopesByDevice = new Map<string, Set<string>>();
  const requestLog: FakeFeishuRequestEntry[] = [];
  const botNotifications: FakeFeishuBotNotification[] = [];
  const imMessages: Array<{ receiveId: string; body: Record<string, unknown>; receivedAt: string }> = [];

  // Seed a default workspace wiki space & root folder node
  spaces.set('spc_e2e_main', {
    spaceId: 'spc_e2e_main',
    name: 'Design Loom Specs',
    description: 'Hermetic E2E Wiki Space',
  });
  nodes.set('nod_e2e_root', {
    spaceId: 'spc_e2e_main',
    nodeToken: 'nod_e2e_root',
    objToken: 'doc_e2e_root',
    objType: 'docx',
    title: 'Requirements Root',
    hasChild: false,
    parentNodeToken: null,
  });
  docs.set('doc_e2e_root', {
    docToken: 'doc_e2e_root',
    title: 'Requirements Root',
    revision: 1,
    blocks: [
      { block_id: 'doc_e2e_root', block_type: 1, children: ['blk_root_p1'] },
      {
        block_id: 'blk_root_p1',
        block_type: 2,
        parent_id: 'doc_e2e_root',
        text: { elements: [{ text_run: { content: 'Root requirements directory' } }] },
      },
    ],
    comments: [],
  });

  function createDocRecord(docToken: string, title: string): DocRecord {
    const rec: DocRecord = {
      docToken,
      title,
      revision: 1,
      blocks: [{ block_id: docToken, block_type: 1, children: [] }],
      comments: [],
    };
    docs.set(docToken, rec);
    return rec;
  }

  let baseUrl = 'http://127.0.0.1:0';

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', baseUrl);
    const pathname = reqUrl.pathname;
    const method = req.method ?? 'GET';
    const rawBody = await readRawBody(req);
    const authHeader = req.headers.authorization ?? null;
    const authTail = authHeader ? authHeader.slice(-6) : null;

    const sendJson = (status: number, body: unknown) => {
      requestLog.push({ method, path: pathname, status, authorizationTail: authTail });
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (activeFault && !pathname.startsWith('/oauth/')) {
      const fault = activeFault;
      activeFault = null;
      if (fault === 'rate_limit') return sendJson(429, { code: 99991400, msg: 'rate limited' });
      if (fault === 'unavailable') return sendJson(503, { code: 20050, msg: 'service unavailable' });
      if (fault === 'token_invalid') return sendJson(401, { code: 99991663, msg: 'invalid access token' });
      if (fault === 'missing_scope') return sendJson(403, { code: 99991672, msg: 'missing scope' });
    }

    // 1. App registration QR onboard
    if (method === 'POST' && pathname === '/oauth/v1/app/registration') {
      const form = new URLSearchParams(rawBody);
      const action = form.get('action');
      if (action === 'begin') {
        const deviceCode = `dev_${randomBytes(8).toString('hex')}`;
        return sendJson(200, {
          device_code: deviceCode,
          verification_uri_complete: `https://open.feishu.cn/page/launcher?code=${deviceCode}`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (action === 'poll') {
        if (onboardOutcome === 'pending') return sendJson(400, { error: 'authorization_pending' });
        if (onboardOutcome === 'expired') return sendJson(400, { error: 'expired_token' });
        if (onboardOutcome === 'denied') return sendJson(400, { error: 'access_denied' });
        return sendJson(200, {
          client_id: `cli_e2e_${randomBytes(4).toString('hex')}`,
          client_secret: `sec_e2e_${randomBytes(8).toString('hex')}`,
          user_info: { open_id: openId, tenant_brand: 'feishu' },
        });
      }
      return sendJson(400, { error: 'unsupported_action' });
    }

    // 2. Second scan device authorization
    if (method === 'POST' && pathname === '/oauth/v1/device_authorization') {
      const deviceCode = `authz_${randomBytes(8).toString('hex')}`;
      const scope = new URLSearchParams(rawBody).get('scope') ?? '';
      requestedScopesByDevice.set(deviceCode, new Set(scope.split(/\s+/u).filter(Boolean)));
      return sendJson(200, {
        device_code: deviceCode,
        verification_uri_complete: `https://accounts.feishu.cn/oauth/device?user_code=${deviceCode}`,
        expires_in: 600,
        interval: 1,
      });
    }

    // 3. OAuth token exchange / poll / refresh
    if (method === 'POST' && pathname === '/open-apis/authen/v2/oauth/token') {
      if (authorizeOutcome === 'pending') return sendJson(400, { error: 'authorization_pending' });
      if (authorizeOutcome === 'expired') return sendJson(400, { error: 'expired_token' });
      if (authorizeOutcome === 'denied') return sendJson(400, { error: 'access_denied' });
      const payload = parseJson(rawBody);
      const requested = requestedScopesByDevice.get(String(payload.device_code ?? ''));
      const scopes = requested ? grantedScopes.filter((scope) => requested.has(scope)) : grantedScopes;
      return sendJson(200, {
        code: 0,
        access_token: `u_e2e_${randomBytes(8).toString('hex')}`,
        refresh_token: `ur_e2e_${randomBytes(8).toString('hex')}`,
        expires_in: 7200,
        refresh_token_expires_in: 86400,
        scope: scopes.join(' '),
      });
    }

    if (method === 'POST' && pathname === '/oauth/v3/token') {
      return sendJson(200, {
        code: 0,
        access_token: `u_v3_${randomBytes(8).toString('hex')}`,
        refresh_token: `ur_v3_${randomBytes(8).toString('hex')}`,
        expires_in: 7200,
        refresh_token_expires_in: 86400,
        scope: grantedScopes.join(' '),
      });
    }

    if (method === 'GET' && pathname === '/open-apis/authen/v1/user_info') {
      return sendJson(200, {
        code: 0,
        data: {
          open_id: openId,
          union_id: `on_${openId}`,
          tenant_key: 'tenant_e2e',
          name: userName,
          email: userEmail,
          avatar_url: 'https://open.feishu.cn/avatar.png',
        },
      });
    }

    if (method === 'POST' && pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return sendJson(200, {
        code: 0,
        tenant_access_token: `t_e2e_${randomBytes(8).toString('hex')}`,
        expire: 7200,
      });
    }

    // 4. Wiki spaces & nodes
    if (method === 'GET' && pathname === '/open-apis/wiki/v2/spaces') {
      const items = [...spaces.values()].map((s) => ({
        space_id: s.spaceId,
        name: s.name,
        description: s.description,
      }));
      return sendJson(200, { code: 0, data: { items, has_more: false } });
    }

    if (method === 'GET' && pathname === '/open-apis/wiki/v2/spaces/get_node') {
      const token = reqUrl.searchParams.get('token') ?? '';
      const found =
        nodes.get(token) ??
        [...nodes.values()].find((n) => n.objToken === token) ??
        null;
      if (!found) return sendJson(404, { code: 131005, msg: 'node not found' });
      return sendJson(200, {
        code: 0,
        data: {
          node: {
            space_id: found.spaceId,
            node_token: found.nodeToken,
            obj_token: found.objToken,
            obj_type: found.objType,
            title: found.title,
            has_child: found.hasChild,
            parent_node_token: found.parentNodeToken,
          },
        },
      });
    }

    const spaceNodesMatch = /^\/open-apis\/wiki\/v2\/spaces\/([^/]+)\/nodes$/.exec(pathname);
    if (spaceNodesMatch) {
      const spaceId = decodeURIComponent(spaceNodesMatch[1]!);
      if (method === 'GET') {
        const parentToken = reqUrl.searchParams.get('parent_node_token');
        const items = [...nodes.values()]
          .filter((n) => n.spaceId === spaceId && (parentToken ? n.parentNodeToken === parentToken : true))
          .map((n) => ({
            space_id: n.spaceId,
            node_token: n.nodeToken,
            obj_token: n.objToken,
            obj_type: n.objType,
            title: n.title,
            has_child: n.hasChild,
            parent_node_token: n.parentNodeToken,
          }));
        return sendJson(200, { code: 0, data: { items, has_more: false } });
      }
      if (method === 'POST') {
        const body = parseJson(rawBody);
        const nodeToken = `nod_${randomBytes(6).toString('hex')}`;
        const docToken = `doc_${randomBytes(6).toString('hex')}`;
        const parentNodeToken = typeof body.parent_node_token === 'string' ? body.parent_node_token : null;
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Untitled Doc';
        const node: FakeFeishuNode = {
          spaceId,
          nodeToken,
          objToken: docToken,
          objType: 'docx',
          title,
          hasChild: false,
          parentNodeToken,
        };
        nodes.set(nodeToken, node);
        if (parentNodeToken && nodes.has(parentNodeToken)) {
          nodes.get(parentNodeToken)!.hasChild = true;
        }
        createDocRecord(docToken, title);
        return sendJson(200, {
          code: 0,
          data: {
            node: {
              space_id: node.spaceId,
              node_token: node.nodeToken,
              obj_token: node.objToken,
              obj_type: node.objType,
              title: node.title,
              has_child: node.hasChild,
              parent_node_token: node.parentNodeToken,
            },
          },
        });
      }
    }

    if (method === 'POST' && pathname === '/open-apis/drive/v1/metas/batch_query') {
      const body = parseJson(rawBody);
      const reqDocs = Array.isArray(body.request_docs) ? body.request_docs : [];
      const metas = reqDocs.map((entry) => {
        const docToken = String((entry as { doc_token?: string }).doc_token ?? '');
        return {
          doc_token: docToken,
          doc_type: 'docx',
          url: `https://feishu.example.test/docx/${docToken}`,
        };
      });
      return sendJson(200, { code: 0, data: { metas } });
    }

    // 5. Docx convert / meta / blocks / descendant / delete
    if (method === 'POST' && pathname === '/open-apis/docx/v1/documents/blocks/convert') {
      const body = parseJson(rawBody);
      const content = typeof body.content === 'string' ? body.content : '';
      const lines = content.split('\n').filter((l) => l.trim().length > 0);
      const firstLevel: string[] = [];
      const blocks: FakeFeishuBlock[] = [];
      for (const line of lines) {
        const id = `tmp_${randomBytes(4).toString('hex')}`;
        firstLevel.push(id);
        if (line.startsWith('# ')) {
          blocks.push({ block_id: id, block_type: 3, heading1: { elements: [{ text_run: { content: line.slice(2).trim() } }] } });
        } else if (line.startsWith('## ')) {
          blocks.push({ block_id: id, block_type: 4, heading2: { elements: [{ text_run: { content: line.slice(3).trim() } }] } });
        } else {
          blocks.push({ block_id: id, block_type: 2, text: { elements: [{ text_run: { content: line.trim() } }] } });
        }
      }
      return sendJson(200, { code: 0, data: { first_level_block_ids: firstLevel, blocks } });
    }

    const docMatch = /^\/open-apis\/docx\/v1\/documents\/([^/]+)$/.exec(pathname);
    if (docMatch && method === 'GET') {
      const docToken = decodeURIComponent(docMatch[1]!);
      const doc = docs.get(docToken);
      if (!doc) return sendJson(404, { code: 1770002, msg: 'document not found' });
      return sendJson(200, {
        code: 0,
        data: { document: { document_id: doc.docToken, revision_id: doc.revision, title: doc.title } },
      });
    }

    const blocksMatch = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks$/.exec(pathname);
    if (blocksMatch && method === 'GET') {
      const docToken = decodeURIComponent(blocksMatch[1]!);
      const doc = docs.get(docToken);
      if (!doc) return sendJson(404, { code: 1770002, msg: 'document not found' });
      return sendJson(200, { code: 0, data: { items: doc.blocks, has_more: false } });
    }

    const descMatch = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)\/descendant$/.exec(pathname);
    if (descMatch && method === 'POST') {
      const docToken = decodeURIComponent(descMatch[1]!);
      const parentId = decodeURIComponent(descMatch[2]!);
      const doc = docs.get(docToken);
      if (!doc) return sendJson(404, { code: 1770002, msg: 'document not found' });
      const body = parseJson(rawBody);
      const childrenIds = Array.isArray(body.children_id) ? body.children_id.map(String) : [];
      const descendants = Array.isArray(body.descendants) ? (body.descendants as FakeFeishuBlock[]) : [];
      const relations: Array<{ temporary_block_id: string; block_id: string }> = [];
      const idMap = new Map<string, string>();
      for (const blk of descendants) {
        const realId = `blk_${randomBytes(5).toString('hex')}`;
        idMap.set(blk.block_id, realId);
        relations.push({ temporary_block_id: blk.block_id, block_id: realId });
      }
      const rootBlock = doc.blocks.find((b) => b.block_id === parentId) ?? doc.blocks[0];
      if (rootBlock) {
        rootBlock.children = rootBlock.children ?? [];
        const insertIndex = typeof body.index === 'number' && body.index >= 0 ? body.index : rootBlock.children.length;
        const mappedTop = childrenIds.map((id) => idMap.get(id) ?? id);
        rootBlock.children.splice(insertIndex, 0, ...mappedTop);
      }
      for (const blk of descendants) {
        doc.blocks.push({
          ...blk,
          block_id: idMap.get(blk.block_id) ?? blk.block_id,
          parent_id: parentId,
          children: (blk.children ?? []).map((cid) => idMap.get(cid) ?? cid),
        });
      }
      doc.revision += 1;
      return sendJson(200, { code: 0, data: { block_id_relations: relations } });
    }

    const batchDeleteMatch = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)\/children\/batch_delete$/.exec(pathname);
    if (batchDeleteMatch && method === 'DELETE') {
      const docToken = decodeURIComponent(batchDeleteMatch[1]!);
      const parentId = decodeURIComponent(batchDeleteMatch[2]!);
      const doc = docs.get(docToken);
      if (!doc) return sendJson(404, { code: 1770002, msg: 'document not found' });
      const body = parseJson(rawBody);
      const start = Number(body.start_index ?? 0);
      const end = Number(body.end_index ?? 0);
      const rootBlock = doc.blocks.find((b) => b.block_id === parentId);
      if (rootBlock?.children) {
        const removed = new Set(rootBlock.children.splice(start, Math.max(0, end - start)));
        doc.blocks = doc.blocks.filter((b) => !removed.has(b.block_id));
      }
      doc.revision += 1;
      return sendJson(200, { code: 0, data: { document_revision_id: doc.revision } });
    }

    const patchBlockMatch = /^\/open-apis\/docx\/v1\/documents\/([^/]+)\/blocks\/([^/]+)$/.exec(pathname);
    if (patchBlockMatch && method === 'PATCH') {
      const docToken = decodeURIComponent(patchBlockMatch[1]!);
      const blockId = decodeURIComponent(patchBlockMatch[2]!);
      const doc = docs.get(docToken);
      if (!doc) return sendJson(404, { code: 1770002, msg: 'document not found' });
      const block = doc.blocks.find((b) => b.block_id === blockId);
      if (!block) return sendJson(404, { code: 1770002, msg: 'block not found' });
      const body = parseJson(rawBody);
      Object.assign(block, body);
      doc.revision += 1;
      return sendJson(200, { code: 0, data: { block } });
    }

    // 6. Drive document comments
    const commentsMatch = /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments$/.exec(pathname);
    if (commentsMatch) {
      const docToken = decodeURIComponent(commentsMatch[1]!);
      const doc = docs.get(docToken);
      if (!doc) return sendJson(404, { code: 1063005, msg: 'file not found' });
      if (method === 'GET') {
        const solvedFilter = reqUrl.searchParams.get('is_solved');
        const items = doc.comments.filter((c) => {
          if (solvedFilter === 'true') return c.is_solved;
          if (solvedFilter === 'false') return !c.is_solved;
          return true;
        });
        return sendJson(200, { code: 0, data: { items, has_more: false } });
      }
      if (method === 'POST') {
        const body = parseJson(rawBody);
        const commentId = `cmt_${randomBytes(5).toString('hex')}`;
        const rawReplies = ((body.reply_list as { replies?: unknown[] } | undefined)?.replies ?? []) as Array<{
          content?: { elements?: Array<{ type: string; text_run?: { text: string } }> };
        }>;
        const replies: FakeFeishuCommentReply[] = rawReplies.map((r) => ({
          reply_id: `rep_${randomBytes(5).toString('hex')}`,
          user_id: openId,
          create_time: Math.floor(Date.now() / 1000),
          content: { elements: r.content?.elements ?? [] },
        }));
        const comment: FakeFeishuComment = {
          comment_id: commentId,
          is_solved: false,
          quote: typeof body.quote === 'string' ? body.quote : null,
          create_time: Math.floor(Date.now() / 1000),
          reply_list: { replies },
        };
        doc.comments.push(comment);
        return sendJson(200, { code: 0, data: { comment_id: commentId } });
      }
    }

    const commentReplyMatch = /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments\/([^/]+)\/replies$/.exec(pathname);
    if (commentReplyMatch && method === 'POST') {
      const docToken = decodeURIComponent(commentReplyMatch[1]!);
      const commentId = decodeURIComponent(commentReplyMatch[2]!);
      const doc = docs.get(docToken);
      const comment = doc?.comments.find((c) => c.comment_id === commentId);
      if (!comment) return sendJson(404, { code: 1063005, msg: 'comment not found' });
      const body = parseJson(rawBody);
      const replyId = `rep_${randomBytes(5).toString('hex')}`;
      comment.reply_list.replies.push({
        reply_id: replyId,
        user_id: openId,
        create_time: Math.floor(Date.now() / 1000),
        content: (body.content as FakeFeishuCommentReply['content']) ?? { elements: [] },
      });
      return sendJson(200, { code: 0, data: { reply_id: replyId } });
    }

    const commentItemMatch = /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments\/([^/]+)$/.exec(pathname);
    if (commentItemMatch && method === 'PATCH') {
      const docToken = decodeURIComponent(commentItemMatch[1]!);
      const commentId = decodeURIComponent(commentItemMatch[2]!);
      const doc = docs.get(docToken);
      const comment = doc?.comments.find((c) => c.comment_id === commentId);
      if (!comment) return sendJson(404, { code: 1063005, msg: 'comment not found' });
      const body = parseJson(rawBody);
      comment.is_solved = body.is_solved === true;
      return sendJson(200, { code: 0, data: { comment_id: commentId, is_solved: comment.is_solved } });
    }

    // 7. Feishu Bot webhooks & IM messages
    const hookMatch = /^\/open-apis\/bot\/v2\/hook\/([^/]+)$/.exec(pathname);
    if (hookMatch && method === 'POST') {
      const hookId = decodeURIComponent(hookMatch[1]!);
      const body = parseJson(rawBody);
      botNotifications.push({
        hookId,
        method,
        path: pathname,
        body,
        receivedAt: new Date().toISOString(),
      });
      return sendJson(200, { StatusCode: 0, StatusMessage: 'success', code: 0, msg: 'ok' });
    }

    if (method === 'POST' && pathname === '/open-apis/im/v1/messages') {
      const body = parseJson(rawBody);
      const receiveId = String(body.receive_id ?? reqUrl.searchParams.get('receive_id_type') ?? '');
      imMessages.push({
        receiveId,
        body,
        receivedAt: new Date().toISOString(),
      });
      return sendJson(200, { code: 0, data: { message_id: `om_${randomBytes(6).toString('hex')}` } });
    }
    if (method === 'GET' && pathname === '/open-apis/im/v1/messages' && reqUrl.searchParams.get('container_id') === 'oc_workbench_group') {
      return sendJson(200, {
        code: 0,
        data: {
          items: [{
            message_id: 'om_workbench_intake',
            msg_type: 'text',
            sender: { id: 'ou_product_owner', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '支持按订单编号查询。' }) },
          }],
          has_more: false,
        },
      });
    }

    // 8. Feishu Tasks / Project Work Items
    const taskWire = (task: FakeFeishuProjectTask) => ({
      guid: task.guid, task_id: task.key, summary: task.summary, description: task.description,
      completed_at: task.completedAt ?? '0', url: task.url,
    });
    if (method === 'POST' && pathname === '/open-apis/task/v2/tasks') {
      const body = parseJson(rawBody);
      const guid = randomUUID();
      const seq = tasksMap.size + 1;
      const task: FakeFeishuProjectTask = {
        guid,
        key: `FS-TASK-${200 + seq}`,
        summary: String(body.summary ?? 'Untitled Task'),
        description: String(body.description ?? ''),
        status: 'todo',
        completedAt: null,
        url: `${baseUrl}/task/${guid}`,
        updatedAt: new Date().toISOString(),
      };
      tasksMap.set(guid, task);
      return sendJson(200, { code: 0, data: { task: taskWire(task) } });
    }

    const taskMatch = /^\/open-apis\/task\/v2\/tasks\/([^/]+)$/.exec(pathname);
    if (taskMatch) {
      const guid = decodeURIComponent(taskMatch[1]!);
      const task = tasksMap.get(guid);
      if (!task) return sendJson(404, { code: 1470404, msg: 'task not found' });
      if (method === 'GET') {
        return sendJson(200, { code: 0, data: { task: taskWire(task) } });
      }
      if (method === 'PATCH') {
        const body = parseJson(rawBody);
        const patch = (body.task as Record<string, unknown> | undefined) ?? body;
        if (typeof patch.summary === 'string') task.summary = patch.summary;
        if (typeof patch.description === 'string') task.description = patch.description;
        if (typeof patch.completed_at === 'string' && patch.completed_at !== '0') {
          task.completedAt = patch.completed_at;
          task.status = 'done';
        } else if (patch.completed_at === '0') {
          task.completedAt = null;
          task.status = 'todo';
        }
        task.updatedAt = new Date().toISOString();
        return sendJson(200, { code: 0, data: { task: taskWire(task) } });
      }
    }

    sendJson(404, { code: 404, msg: `unhandled fake feishu route: ${method} ${pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('fake feishu server did not expose a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    url: baseUrl,
    webhookUrl: (hookId = 'e2e-bot-hook') => `${baseUrl}/open-apis/bot/v2/hook/${hookId}`,
    requestLog,
    botNotifications,
    imMessages,
    seedSpace(space) {
      spaces.set(space.spaceId, space);
    },
    seedNode(input) {
      const node: FakeFeishuNode = {
        ...input,
        objType: 'docx',
        hasChild: input.hasChild ?? false,
      };
      nodes.set(node.nodeToken, node);
      if (!docs.has(node.objToken)) {
        createDocRecord(node.objToken, node.title);
      }
      return node;
    },
    setOnboardOutcome(outcome) {
      onboardOutcome = outcome;
    },
    setAuthorizeOutcome(outcome) {
      authorizeOutcome = outcome;
    },
    setGrantedScopes(scopes) {
      grantedScopes = [...scopes];
    },
    injectFault(fault) {
      activeFault = fault;
    },
    simulateExternalDocEdit(docToken, heading, paragraphText) {
      const doc = docs.get(docToken);
      if (!doc) throw new Error(`unknown fake feishu docToken: ${docToken}`);
      const hId = `blk_ext_h_${randomBytes(4).toString('hex')}`;
      const pId = `blk_ext_p_${randomBytes(4).toString('hex')}`;
      const root = doc.blocks[0]!;
      root.children = root.children ?? [];
      root.children.push(hId, pId);
      doc.blocks.push(
        { block_id: hId, block_type: 4, parent_id: docToken, heading2: { elements: [{ text_run: { content: heading } }] } },
        { block_id: pId, block_type: 2, parent_id: docToken, text: { elements: [{ text_run: { content: paragraphText } }] } },
      );
      doc.revision += 1;
      return doc.revision;
    },
    getDocRevision(docToken) {
      return docs.get(docToken)?.revision ?? null;
    },
    listComments(docToken) {
      return docs.get(docToken)?.comments ?? [];
    },
    tasks() {
      return [...tasksMap.values()];
    },
    mutateTaskStatus(guid, status) {
      const task = tasksMap.get(guid);
      if (!task) throw new Error(`unknown fake feishu task: ${guid}`);
      task.status = status;
      task.completedAt = status === 'done' ? String(Date.now()) : null;
      task.updatedAt = new Date().toISOString();
      return task;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
