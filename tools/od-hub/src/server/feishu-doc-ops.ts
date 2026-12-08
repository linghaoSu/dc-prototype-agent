import { FeishuDocError, type DocStatusState, type FeishuDocService } from './feishu-docs.js';

/**
 * The closed list of document operations the daemon may ask the hub to run
 * (specs/current/feishu-requirements.md §9), with strict body validation.
 * Mirrored by `FEISHU_DOC_OPS` in `@open-design/contracts`.
 */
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

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
// Feishu opaque pagination cursors can contain base64/URL-safe characters such as `+`, `/`, `.`, `=`, `:`.
const PAGE_TOKEN = /^[^\s\x00-\x1f]{1,512}$/;
const MAX_MARKDOWN = 1024 * 1024;

function bad(reason: string): never {
  throw new FeishuDocError('feishu_invalid_request', { reason });
}

function token(body: Record<string, unknown>, key: string, optional = false): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    bad(`${key}_required`);
  }
  if (typeof value !== 'string' || !TOKEN.test(value)) bad(`${key}_invalid`);
  return value;
}

function pageToken(body: Record<string, unknown>): string | undefined {
  const value = body.pageToken;
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !PAGE_TOKEN.test(value)) bad('pageToken_invalid');
  return value;
}

function docRef(body: Record<string, unknown>): string {
  const value = body.doc;
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) bad('doc_required');
  return value;
}

function text(body: Record<string, unknown>, key: string, max: number): string {
  const value = body[key];
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) bad(`${key}_invalid`);
  return value;
}

const PROJECT_KEY = /^[A-Za-z0-9_.-]{1,128}$/;

function projectKey(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !PROJECT_KEY.test(value)) bad(`${key}_invalid`);
  return value;
}

export async function runFeishuDocOp(docs: FeishuDocService, userId: string, op: string, body: Record<string, unknown>): Promise<unknown> {
  // Dry run: read, compare and convert, report what would change, send no write to Feishu.
  const dry = body.dryRun === true ? { dryRun: true } : {};
  switch (op as FeishuDocOp) {
    case 'spaces':
      return docs.spaces(userId, pageToken(body));
    case 'nodes': {
      const nextPageToken = pageToken(body);
      return docs.nodes(userId, { spaceId: token(body, 'spaceId')!, parentNodeToken: token(body, 'parentNodeToken', true) ?? null, ...(nextPageToken ? { pageToken: nextPageToken } : {}) });
    }
    case 'create':
    {
      const project = projectKey(body, 'project');
      return docs.create(userId, {
        ...(project ? { projectKey: project, reqId: projectKey(body, 'req') } : { spaceId: token(body, 'spaceId')!, parentNodeToken: token(body, 'parentNodeToken', true) ?? null }),
        title: text(body, 'title', 200),
        ...dry,
      });
    }
    case 'meta':
      return docs.meta(userId, docRef(body));
    case 'read':
      return docs.read(userId, { doc: docRef(body) });
    case 'write': {
      const markdown = body.markdown;
      if (typeof markdown !== 'string' || markdown.length > MAX_MARKDOWN) bad('markdown_invalid');
      // No caller-supplied base or status block id: the hub keeps what it last
      // wrote and finds its own status callout (review 2026-11-20).
      return docs.write(userId, {
        doc: docRef(body),
        markdown,
        ...dry,
        ...(token(body, 'writeId', true) ? { writeId: token(body, 'writeId', true)! } : {}),
      });
    }
    case 'update-block':
      return docs.updateBlock(userId, { doc: docRef(body), blockId: token(body, 'blockId')!, text: text(body, 'text', 20_000), ...dry });
    case 'status': {
      const state = body.state;
      if (state !== 'draft' && state !== 'confirmed' && state !== 'changed') bad('state_invalid');
      const version = body.version;
      if (version !== undefined && version !== null && (typeof version !== 'number' || !Number.isInteger(version) || version < 1)) bad('version_invalid');
      const confirmUrl = body.confirmUrl;
      if (confirmUrl !== undefined && confirmUrl !== null && (typeof confirmUrl !== 'string' || confirmUrl.length > 2048)) bad('confirm_url');
      return docs.status(userId, { doc: docRef(body), state: state as DocStatusState, version: (version as number | undefined) ?? null, confirmUrl: (confirmUrl as string | undefined) ?? null, ...dry });
    }
    case 'comments':
      return docs.comments(userId, { doc: docRef(body), includeSolved: body.includeSolved === true });
    case 'comment-create':
      return docs.commentCreate(userId, { doc: docRef(body), text: text(body, 'text', 4000), ...dry });
    case 'comment-reply':
      return docs.commentReply(userId, { doc: docRef(body), commentId: token(body, 'commentId')!, text: text(body, 'text', 4000), ...dry });
    case 'comment-resolve':
      return docs.commentResolve(userId, { doc: docRef(body), commentId: token(body, 'commentId')!, solved: body.solved !== false, ...dry });
    case 'snapshot':
      return docs.snapshot(userId, {
        doc: docRef(body),
        title: text(body, 'title', 200),
        lockedLine: typeof body.lockedLine === 'string' ? body.lockedLine.slice(0, 500) : null,
        ...dry,
      });
    case 'children':
      return docs.children(userId, { doc: docRef(body) });
    default:
      return bad('unknown_operation');
  }
}

/** Admin allow-list entry body: `{ spaceId, parentNodeToken? }`. */
export function parseAllowEntry(body: Record<string, unknown>): { spaceId: string; parentNodeToken: string | null } {
  return { spaceId: token(body, 'spaceId')!, parentNodeToken: token(body, 'parentNodeToken', true) ?? null };
}

export function parseProjectKey(raw: string): string {
  if (!PROJECT_KEY.test(raw)) bad('project_invalid');
  return raw;
}
