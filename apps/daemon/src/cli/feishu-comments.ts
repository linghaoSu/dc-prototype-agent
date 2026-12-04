// Feishu requirement comments CLI — `od doc req [<req>] comments <list|add|reply|resolve> --project <id> [--json]`.
// Loaded lazily from `cli/requirements.ts` so `od --help` cold-start stays fast.

import { readFile } from 'node:fs/promises';

import {
  isFeishuCommentSolvedFilter,
  isValidRequirementId,
  projectRequirementFeishuCommentResolvePath,
  projectRequirementFeishuCommentsPath,
  type FeishuCommentCreateOrReplyResponse,
  type FeishuCommentResolveResponse,
  type FeishuCommentsListResponse,
} from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const FEISHU_COMMENTS_CLI_HELP = `Usage:
  ${CLI} doc req [<req>] comments list    --project <id> [--solved false|true|all] [--json]
  ${CLI} doc req [<req>] comments add     --project <id> (--text <text> | --text-file <path|->) [--json]
  ${CLI} doc req [<req>] comments reply   --project <id> --comment <cid> (--text <text> | --text-file <path|->) [--json]
  ${CLI} doc req [<req>] comments resolve --project <id> --comment <cid> [--unresolve] [--json]

Common: --daemon-url <url>, --workspace <id> --workspace-member <id>.`;

export interface FeishuCommentsCliDeps {
  reqId?: string;
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  readStdin?: () => Promise<string>;
}

const VALUE_FLAGS = new Set([
  'project',
  'daemon-url',
  'workspace',
  'workspace-member',
  'member',
  'solved',
  'text',
  'text-file',
  'comment',
  'reply-to',
]);
const BOOL_FLAGS = new Set(['json', 'unresolve', 'help', 'h']);
const SUBVERBS = new Set(['list', 'add', 'reply', 'resolve']);

class UsageError extends Error {}

function parseArgs(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith('--') || arg === '-h') {
      const eq = arg.indexOf('=');
      const name = arg === '-h' ? 'h' : arg.slice(2, eq > 0 ? eq : undefined);
      if (BOOL_FLAGS.has(name)) {
        flags[name] = '1';
      } else if (VALUE_FLAGS.has(name) && eq > 0) {
        flags[name] = arg.slice(eq + 1);
      } else if (VALUE_FLAGS.has(name) && args[i + 1] !== undefined && ((name === 'text-file' && args[i + 1] === '-') || !args[i + 1]!.startsWith('--'))) {
        flags[name] = args[++i]!;
      } else {
        throw new UsageError(`unknown or incomplete option ${arg}`);
      }
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function readTextInput(flags: Record<string, string>, deps: FeishuCommentsCliDeps): Promise<string | null> {
  if (flags.text !== undefined && flags['text-file'] !== undefined) {
    throw new UsageError('pass either --text or --text-file, not both');
  }
  if (flags['text-file'] !== undefined) {
    if (flags['text-file'] === '-') {
      return deps.readStdin
        ? deps.readStdin()
        : (async () => {
            let text = '';
            for await (const chunk of process.stdin) text += chunk;
            return text;
          })();
    }
    return readFile(flags['text-file'], 'utf8');
  }
  return flags.text ?? null;
}

function formatCommentList(data: FeishuCommentsListResponse): string {
  if (data.items.length === 0) return 'no comments';
  return data.items
    .map((c) => {
      const head = `${c.commentId}\t${c.solved ? 'solved' : 'open'}${c.quote ? `\t${c.quote.replace(/\s+/gu, ' ').slice(0, 80)}` : ''}`;
      const replies = (c.replies ?? []).map((r) => `  reply ${r.replyId}${r.userId ? ` (${r.userId})` : ''}: ${r.text.replace(/\s+/gu, ' ').slice(0, 120)}`);
      return [head, ...replies].join('\n');
    })
    .join('\n');
}

export async function runFeishuCommentsCli(args: string[], deps: FeishuCommentsCliDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const env = deps.env ?? process.env;
  const reqId = deps.reqId ?? 'main';

  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    out(`${FEISHU_COMMENTS_CLI_HELP}\n`);
    return args.length === 0 ? 2 : 0;
  }
  if (!isValidRequirementId(reqId)) {
    err(`invalid requirement id "${reqId}"\n`);
    return 2;
  }

  const subverb = args[0]!;
  if (!SUBVERBS.has(subverb)) {
    err(`unknown comments subcommand "${subverb}"\n\n${FEISHU_COMMENTS_CLI_HELP}\n`);
    return 2;
  }

  let parsed: { positional: string[]; flags: Record<string, string> };
  try {
    parsed = parseArgs(args.slice(1));
  } catch (error) {
    err(`${(error as Error).message}\n\n${FEISHU_COMMENTS_CLI_HELP}\n`);
    return 2;
  }
  const { flags, positional } = parsed;
  const projectId = (flags.project ?? env.OD_PROJECT_ID ?? '').trim();
  if (!projectId) {
    err('--project <projectId> is required\n');
    return 2;
  }

  const json = Boolean(flags.json);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (env.OD_TOOL_TOKEN) headers.authorization = `Bearer ${env.OD_TOOL_TOKEN}`;
  const workspaceId = flags.workspace?.trim();
  const workspaceMemberId = (flags['workspace-member'] ?? flags.member)?.trim();
  if (Boolean(workspaceId) !== Boolean(workspaceMemberId)) {
    err('--workspace and --workspace-member must be passed together\n');
    return 2;
  }
  if (workspaceId && workspaceMemberId) {
    headers['x-od-workspace-id'] = workspaceId;
    headers['x-od-workspace-member-id'] = workspaceMemberId;
  }

  const doFetch = deps.fetch ?? fetch;
  const base = (await deps.baseUrl(flags)).replace(/\/$/, '');

  const call = async <T>(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string; message: string; details?: unknown }> => {
    let resp: Response;
    try {
      resp = await doFetch(`${base}${pathname}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        code: 'DAEMON_UNREACHABLE',
        message: `could not reach the daemon at ${base}: ${(error as Error).message}`,
      };
    }
    const data = (await resp.json().catch(() => null)) as (T & { error?: { code?: string; message?: string; details?: unknown } }) | null;
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        code: data?.error?.code ?? `HTTP_${resp.status}`,
        message: data?.error?.message ?? `HTTP ${resp.status}`,
        ...(data?.error?.details !== undefined ? { details: data.error.details } : {}),
      };
    }
    return { ok: true, data: data as T };
  };

  const fail = (r: { status: number; code: string; message: string; details?: unknown }): number => {
    if (json) {
      out(`${JSON.stringify({ error: { code: r.code, message: r.message, ...(r.details !== undefined ? { details: r.details } : {}) } })}\n`);
    } else {
      err(`${r.message} (${r.code})\n`);
    }
    return r.status === 404 ? 3 : r.status === 0 ? 1 : r.status === 409 || r.status === 403 || r.status === 401 ? 4 : 1;
  };

  const emit = (data: unknown, human: string) => {
    out(json ? `${JSON.stringify(data, null, 2)}\n` : `${human}\n`);
  };

  const basePath = projectRequirementFeishuCommentsPath(projectId, reqId);

  switch (subverb) {
    case 'list': {
      if (positional.length > 0) {
        err(`unexpected argument ${positional[0]}\n`);
        return 2;
      }
      const solved = flags.solved;
      if (solved !== undefined && !isFeishuCommentSolvedFilter(solved)) {
        err('--solved must be false, true, or all\n');
        return 2;
      }
      const query = solved !== undefined ? `?solved=${encodeURIComponent(solved)}` : '';
      const r = await call<FeishuCommentsListResponse>('GET', `${basePath}${query}`);
      if (!r.ok) return fail(r);
      emit(r.data, formatCommentList(r.data));
      return 0;
    }
    case 'add': {
      if (positional.length > 0) {
        err(`unexpected argument ${positional[0]}\n`);
        return 2;
      }
      let text: string | null;
      try {
        text = await readTextInput(flags, deps);
      } catch (error) {
        err(`${(error as Error).message}\n`);
        return 2;
      }
      if (!text || text.trim().length === 0) {
        err('--text <text> or --text-file <path|-> is required\n');
        return 2;
      }
      const r = await call<FeishuCommentCreateOrReplyResponse>('POST', basePath, { text });
      if (!r.ok) return fail(r);
      emit(r.data, r.data.action === 'create' ? `created comment ${r.data.commentId}` : `replied ${r.data.replyId}`);
      return 0;
    }
    case 'reply': {
      const explicitComment = flags.comment ?? flags['reply-to'];
      if ((explicitComment !== undefined && positional.length > 0) || positional.length > 1) {
        err(`unexpected argument ${explicitComment !== undefined ? positional[0] : positional[1]}\n`);
        return 2;
      }
      const commentId = (explicitComment ?? positional[0] ?? '').trim();
      if (!commentId) {
        err('--comment <cid> is required\n');
        return 2;
      }
      let text: string | null;
      try {
        text = await readTextInput(flags, deps);
      } catch (error) {
        err(`${(error as Error).message}\n`);
        return 2;
      }
      if (!text || text.trim().length === 0) {
        err('--text <text> or --text-file <path|-> is required\n');
        return 2;
      }
      const r = await call<FeishuCommentCreateOrReplyResponse>('POST', basePath, { replyTo: commentId, text });
      if (!r.ok) return fail(r);
      emit(r.data, r.data.action === 'reply' ? `replied to ${r.data.commentId} (${r.data.replyId})` : `created ${r.data.commentId}`);
      return 0;
    }
    case 'resolve': {
      if ((flags.comment !== undefined && positional.length > 0) || positional.length > 1) {
        err(`unexpected argument ${flags.comment !== undefined ? positional[0] : positional[1]}\n`);
        return 2;
      }
      const commentId = (flags.comment ?? positional[0] ?? '').trim();
      if (!commentId) {
        err('--comment <cid> is required\n');
        return 2;
      }
      const solved = !flags.unresolve;
      const r = await call<FeishuCommentResolveResponse>(
        'POST',
        projectRequirementFeishuCommentResolvePath(projectId, reqId, commentId),
        { solved },
      );
      if (!r.ok) return fail(r);
      emit(r.data, `comment ${r.data.commentId} marked ${r.data.solved ? 'solved' : 'open'}`);
      return 0;
    }
    default:
      err(`${FEISHU_COMMENTS_CLI_HELP}\n`);
      return 2;
  }
}
