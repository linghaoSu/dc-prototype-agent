import type { AnnotationDetail, AnnotationStatusFilter, PreviewComment, PreviewCommentKind } from '@open-design/contracts';
import { ANNOTATION_STATUS_FILTERS } from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

/**
 * `od comment …` — CLI parity for the team comment panel (B10). Every verb
 * calls the same `/api/projects/:id/conversations/:cid/comments*` routes the
 * web uses, so workspace gates, author rules and relay behavior are identical.
 */
const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const COMMENT_CLI_HELP = `Usage:
  ${CLI} comment list <projectId> [--line <ref>] [--file <path>] [--status <filter>]
        [--mine] [--run <runId>] [--version <versionId>] [--limit <n>] [--cursor <c>] [--json]
  ${CLI} comment show <projectId> <commentId> [--json]
  ${CLI} comment add <projectId> --file <path> (--body-file <path|-> | --body <text>)
        [--kind question|change|delete|replace] [--line <ref>] [--json]
  ${CLI} comment verify <projectId> <commentId> [--note <text>] [--json]
  ${CLI} comment reopen <projectId> <commentId> [--note <text>] [--json]
  ${CLI} comment resolve <projectId> <commentId> [--reopen] [--json]
  ${CLI} comment delete <projectId> <commentId> [--json]

Team comments on a project's files. \`list\` shows comments from every work line
(each carries the line it is about); \`--line <ref>\` narrows to comments about
one line (\`main\` = the team version), including ones a reviewer left while
viewing that line from their own. \`add\` leaves a
file-level comment. Resolve and delete follow the panel's rules: the author or
the project owner.

Annotation lifecycle: sending an annotation to the agent and the run's end move
it (sent → needs review / failed / back to open); the daemon records every send.
\`--status\` takes open | sent | needs_review | failed | resolved | verified |
unresolved | all; \`--mine\` keeps your own; \`--run\` the annotations a run
addressed; \`--version\` the ones a version resolved. \`show\` prints every send
(conversation, run, who, when), the fix version with its before/after pair, and
the history. \`verify\` closes a fixed annotation and \`reopen\` sends it back with
a history entry: the author, or a Developer+ reviewer (a Reporter only their own).

Options:
  --conversation <id>     Conversation route to use (default: the project's first).
  --workspace <id>        Exact Workspace for a bound project.
  --workspace-member <id> Exact caller membership for a bound project.
  --daemon-url <url>      Override the daemon HTTP base.
  --json                  Emit route bodies as JSON.

Exit codes: 0 ok, 2 usage, 6 not permitted / not found, 1 other failure.`;

const STRING_FLAGS = new Set([
  'daemon-url', 'workspace', 'workspace-member', 'conversation', 'line', 'file',
  'status', 'body-file', 'body', 'kind', 'run', 'version', 'note', 'limit', 'cursor',
]);
const BOOLEAN_FLAGS = new Set(['json', 'reopen', 'help', 'h', 'mine']);
const VERBS = ['list', 'add', 'resolve', 'delete', 'show', 'verify', 'reopen'];
/** Legacy exact statuses map onto the lifecycle filters. */
function statusFilterFor(raw: string): AnnotationStatusFilter | null {
  if (raw === 'applying' || raw === 'attached') return 'sent';
  if (raw === 'reopened') return 'open';
  return (ANNOTATION_STATUS_FILTERS as readonly string[]).includes(raw) ? raw as AnnotationStatusFilter : null;
}
const KINDS = new Set<PreviewCommentKind>(['question', 'change', 'delete', 'replace']);
const ANCHOR_CONVERSATION_PREFIX = 'comment-anchor-';

export interface CommentCliDeps {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  /** Reads `--body-file`; `-` is stdin. */
  readBody: (pathOrDash: string) => Promise<string>;
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function parse(args: string[]): { flags: Record<string, string>; bools: Set<string>; positional: string[] } | null {
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-') { positional.push(arg); continue; }
    if (!arg.startsWith('-')) { positional.push(arg); continue; }
    const bare = arg.replace(/^--?/u, '');
    const eq = bare.indexOf('=');
    const name = eq >= 0 ? bare.slice(0, eq) : bare;
    if (BOOLEAN_FLAGS.has(name) && eq < 0) { bools.add(name); continue; }
    if (!STRING_FLAGS.has(name)) return null;
    const value = eq >= 0 ? bare.slice(eq + 1) : args[++i];
    if (value === undefined) return null;
    flags[name] = value;
  }
  return { flags, bools, positional };
}

export const PROJECT_COMMENTS_CLI_HELP = `Usage:
  ${CLI} project comments <projectId> [--line <ref>] [--file <path>] [--status <status>] [--json]

Every comment on the project's pages, from every work line, each with the line
it is about and its page. Same as \`${CLI} comment list\`.`;

/**
 * `od project comments <id>` — the project-scoped spelling of
 * `od comment list <id>` (one route, one output).
 */
export async function runProjectCommentsCli(args: string[], deps: CommentCliDeps): Promise<number> {
  const err = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const out = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  if (args.includes('--help') || args.includes('-h')) { out(PROJECT_COMMENTS_CLI_HELP + '\n'); return 0; }
  if (!args.some((arg) => !arg.startsWith('-'))) { err(PROJECT_COMMENTS_CLI_HELP + '\n'); return 2; }
  return runCommentCli(['list', ...args], deps);
}

/**
 * The line column: the line the comment is about, plus the author's own line
 * when they left it while viewing another one (team version / teammate).
 */
function commentLineColumn(c: PreviewComment): string {
  if (c.viewedRef && c.viewedRef !== c.ref) return c.ref ? `${c.viewedRef} (from ${c.ref})` : c.viewedRef;
  return c.ref ?? '-';
}

export async function runCommentCli(args: string[], deps: CommentCliDeps): Promise<number> {
  const out = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const err = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const fetchImpl = deps.fetch ?? fetch;
  const usage = (): number => { err(COMMENT_CLI_HELP + '\n'); return 2; };
  const parsed = parse(args);
  if (!parsed) return usage();
  const { flags, bools, positional } = parsed;
  if (bools.has('help') || bools.has('h')) { out(COMMENT_CLI_HELP + '\n'); return 0; }
  const json = bools.has('json');
  const [verb, projectId, commentId] = positional;
  if (!verb || !projectId || !VERBS.includes(verb)) return usage();
  if (['resolve', 'delete', 'show', 'verify', 'reopen'].includes(verb) && !commentId) return usage();
  if (flags.status !== undefined && !statusFilterFor(flags.status)) return usage();
  if (Boolean(flags.workspace) !== Boolean(flags['workspace-member'])) return usage();
  if (flags.kind !== undefined && !KINDS.has(flags.kind as PreviewCommentKind)) return usage();
  if (verb === 'add' && (!flags.file || (flags['body-file'] === undefined && flags.body === undefined))) return usage();

  let note = '';
  if (verb === 'add') {
    try {
      note = (flags['body-file'] !== undefined ? await deps.readBody(flags['body-file']) : flags.body ?? '').trim();
    } catch {
      err(`Could not read ${flags['body-file']}.\n`);
      return 2;
    }
    if (!note) { err('The comment body is empty.\n'); return 2; }
  }

  const headers: Record<string, string> = { accept: 'application/json' };
  if (flags.workspace) {
    headers['x-od-workspace-id'] = flags.workspace;
    headers['x-od-workspace-member-id'] = flags['workspace-member']!;
  }
  const emit = (data: unknown) => out(JSON.stringify(data, null, 2) + '\n');
  const fail = async (response: Response): Promise<number> => {
    let body: any = {};
    try { body = await response.json(); } catch { body = {}; }
    const rawError = body?.error;
    const code = typeof rawError === 'object' && rawError ? rawError.code ?? `HTTP_${response.status}` : `HTTP_${response.status}`;
    const message = typeof rawError === 'object' && rawError
      ? rawError.message ?? `HTTP ${response.status}`
      : typeof rawError === 'string' ? rawError : `HTTP ${response.status}`;
    if (json) emit({ error: { code, message } });
    else err(`${message} (${code})\n`);
    return response.status === 401 || response.status === 403 || response.status === 404 ? 6 : 1;
  };

  try {
    const base = (await deps.baseUrl(flags)).replace(/\/$/u, '');
    const project = `${base}/api/projects/${encodeURIComponent(projectId)}`;

    // Annotation lifecycle verbs and filtered lists go through the
    // project-scoped `/annotations` routes (no conversation needed).
    const annotationsList = verb === 'list'
      && (flags.status !== undefined || bools.has('mine') || flags.run !== undefined || flags.version !== undefined
        || flags.limit !== undefined || flags.cursor !== undefined);
    if (annotationsList) {
      const query = new URLSearchParams();
      if (flags.status !== undefined) query.set('status', statusFilterFor(flags.status)!);
      if (flags.file) query.set('file', flags.file);
      if (flags.line !== undefined) query.set('ref', flags.line);
      if (bools.has('mine')) query.set('mine', '1');
      if (flags.run) query.set('runId', flags.run);
      if (flags.version) query.set('versionId', flags.version);
      if (flags.limit) query.set('limit', flags.limit);
      if (flags.cursor) query.set('cursor', flags.cursor);
      const response = await fetchImpl(`${project}/annotations?${query.toString()}`, { headers, redirect: 'error' });
      if (!response.ok) return fail(response);
      const body = (await response.json()) as { annotations?: PreviewComment[]; nextCursor?: string | null };
      const comments = body.annotations ?? [];
      const nextCursor = body.nextCursor ?? null;
      if (json) { emit({ comments, nextCursor }); return 0; }
      if (comments.length === 0) { out('No comments.\n'); return 0; }
      if (nextCursor) err(`More: --cursor ${nextCursor}\n`);
      for (const c of comments) {
        const fix = c.lifecycle?.resolution?.versionId ? `\tfixed in ${c.lifecycle.resolution.versionId.slice(0, 12)}` : '';
        out(`${c.id}\t${c.status}\t${c.filePath}\t${commentLineColumn(c)}\t${c.note.replace(/\s+/gu, ' ')}${fix}\n`);
      }
      return 0;
    }
    if (verb === 'show') {
      const response = await fetchImpl(`${project}/annotations/${encodeURIComponent(commentId!)}`, { headers, redirect: 'error' });
      if (!response.ok) return fail(response);
      const detail = (await response.json()) as AnnotationDetail;
      if (json) { emit(detail); return 0; }
      out(formatAnnotationDetail(detail));
      return 0;
    }
    if (verb === 'verify' || verb === 'reopen') {
      const response = await fetchImpl(`${project}/annotations/${encodeURIComponent(commentId!)}/${verb}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(flags.note ? { note: flags.note } : {}),
        redirect: 'error',
      });
      if (!response.ok) return fail(response);
      const body = await response.json();
      if (json) emit(body);
      else out(verb === 'verify' ? `Verified ${commentId}.\n` : `Reopened ${commentId}.\n`);
      return 0;
    }

    let conversationId = flags.conversation;
    if (!conversationId) {
      const response = await fetchImpl(`${project}/conversations`, { headers, redirect: 'error' });
      if (!response.ok) return fail(response);
      const body = (await response.json()) as { conversations?: Array<{ id?: unknown }> };
      const first = (body.conversations ?? []).find(
        (c) => typeof c.id === 'string' && !c.id.startsWith(ANCHOR_CONVERSATION_PREFIX),
      );
      if (!first) { err('This project has no conversation to comment through yet.\n'); return 1; }
      conversationId = String(first.id);
    }
    const collection = `${project}/conversations/${encodeURIComponent(conversationId)}/comments`;

    if (verb === 'list') {
      const query = flags.line !== undefined ? `?ref=${encodeURIComponent(flags.line)}` : '';
      const response = await fetchImpl(collection + query, { headers, redirect: 'error' });
      if (!response.ok) return fail(response);
      const body = (await response.json()) as { comments?: PreviewComment[] };
      const comments = (body.comments ?? []).filter((c) =>
        (!flags.file || c.filePath === flags.file) && (!flags.status || c.status === flags.status));
      if (json) { emit({ comments }); return 0; }
      if (comments.length === 0) { out('No comments.\n'); return 0; }
      for (const c of comments) {
        out(`${c.id}\t${c.status}\t${c.filePath}\t${commentLineColumn(c)}\t${c.note.replace(/\s+/gu, ' ')}\n`);
      }
      return 0;
    }

    if (verb === 'add') {
      const file = flags.file!;
      const payload = {
        target: {
          filePath: file,
          elementId: 'file',
          selector: 'html',
          label: file,
          text: '',
          position: { x: 0, y: 0, width: 0, height: 0 },
          htmlHint: '',
        },
        note,
        ...(flags.kind ? { kind: flags.kind } : {}),
        ...(flags.line ? { ref: flags.line } : {}),
      };
      const response = await fetchImpl(collection, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
      });
      if (!response.ok) return fail(response);
      const body = (await response.json()) as { comment?: PreviewComment };
      if (json) emit(body);
      else out(`Added comment ${body.comment?.id ?? ''} on ${file}.\n`);
      return 0;
    }

    const item = `${collection}/${encodeURIComponent(commentId!)}`;
    if (verb === 'resolve') {
      const status = bools.has('reopen') ? 'open' : 'resolved';
      const response = await fetchImpl(item, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ status }),
        redirect: 'error',
      });
      if (!response.ok) return fail(response);
      const body = await response.json();
      if (json) emit(body);
      else out(status === 'open' ? `Reopened ${commentId}.\n` : `Resolved ${commentId}.\n`);
      return 0;
    }

    const response = await fetchImpl(item, { method: 'DELETE', headers, redirect: 'error' });
    if (!response.ok) return fail(response);
    const body = await response.json();
    if (json) emit(body);
    else out(`Deleted ${commentId}.\n`);
    return 0;
  } catch {
    err('Comment request failed; check the daemon and sign-in.\n');
    return 1;
  }
}

/** Human output of `od comment show`: the annotation, every send, the fix and the history. */
export function formatAnnotationDetail(detail: AnnotationDetail): string {
  const a = detail.annotation;
  const lines: string[] = [];
  lines.push(`${a.id}  ${a.status}  ${a.filePath}  ${commentLineColumn(a)}`);
  lines.push(`  ${a.note.replace(/\s+/gu, ' ')}`);
  if (a.text) lines.push(`  on: ${a.label} — "${a.text}"`);
  if (detail.sends.length === 0) lines.push('  never sent to the agent');
  for (const send of detail.sends) {
    const who = send.startedBy.name ?? send.startedBy.userId ?? 'unknown';
    const when = new Date(send.sentAt).toISOString();
    const outcome = send.outcome ?? 'running';
    lines.push(`  sent ${when} by ${who} · conversation ${send.conversationId ?? '-'} · run ${send.runId} · ${outcome}${send.outcomeReason && send.outcome !== 'needs_review' ? ` (${send.outcomeReason})` : ''}`);
    if (send.versionId) {
      lines.push(`    version ${send.versionId}${send.baseVersionId ? ` (before: ${send.baseVersionId})` : ''}${send.lineRef ? ` on ${send.lineRef}` : ''}`);
      if (send.relatedFiles.length > 0) lines.push(`    files: ${send.relatedFiles.join(', ')}`);
    }
  }
  if (detail.resolution?.answeredInChat) {
    lines.push(`  answered in conversation ${detail.resolution.conversationId ?? '-'} (run ${detail.resolution.runId})`);
  } else if (detail.resolution) {
    lines.push(`  fix: ${detail.resolution.versionId}; compare: ${CLI} project compare ${a.projectId} ${detail.resolution.baseVersionId ?? '<before>'} ${detail.resolution.versionId}`);
    if (detail.resolution.pageMissing) lines.push('  the page was renamed or deleted in that version');
  } else if (detail.lastFix && !detail.lastFix.answeredInChat) {
    lines.push(`  earlier fix (no longer current): ${detail.lastFix.versionId}`);
  }
  for (const entry of detail.history) {
    lines.push(`  ${new Date(entry.at).toISOString()}  ${entry.kind}${entry.toStatus ? ` → ${entry.toStatus}` : ''}${entry.actor.name ? ` by ${entry.actor.name}` : ''}${entry.note ? ` — ${entry.note}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}
