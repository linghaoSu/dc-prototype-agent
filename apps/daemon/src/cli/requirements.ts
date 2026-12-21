// Document-first lifecycle — `od doc req …`: the project's requirements (many
// per project) from a terminal or another agent, over the same
// `/api/projects/:id/requirements*` routes and `POST /api/runs { requirementsDoc }`
// the web uses. `od doc req <verb>` without a requirement id addresses `main`
// (the original single document), so scripts written before keep working.
//
// Loaded lazily by `od doc` (cli.ts) so `od --help` stays within its module budget.

import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';

import { isValidRequirementId } from '@open-design/contracts';
import type {
  ChatRequirementsDocRef,
  FeishuRequirementDocResponse,
  FeishuRequirementPreviewResponse,
  FeishuRequirementWriteResponse,
  RequirementSummary,
  RequirementsDesignTarget,
  RequirementsListResponse,
  RequirementsProjectPagesResponse,
  RequirementsWorkspaceDigestResponse,
  RequirementsReidResponse,
  RequirementsConfirmPreview,
  RequirementsConfirmResponse,
  RequirementsPageLink,
  RequirementsPagesResponse,
  RequirementsStatusResponse,
  RequirementsVersionResponse,
} from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const REQUIREMENTS_CLI_HELP = `Usage:
  A project holds many requirements; each has its own draft, review,
  confirmation and versions. <req> is a requirement id (\`main\` = the original
  docs/requirements.md). Omitting <req> on a per-requirement verb means main —
  except \`pages\`, which without <req> lists the whole project.

Department level:
  ${CLI} doc req digest    --workspace <id> [--json]
      Every project of the department you can see: requirements in review,
      requirements with pages needing an update, those pages, whether a run is
      in progress. Exits 3 when any page needs an update.

Project level:
  ${CLI} doc req list      --project <id> [--archived] [--json]
      Every requirement: status, current / pending version, draft changes, open
      annotations, linked pages and how many need an update. Archived ones only
      with --archived. Exits 3 when any linked page is stale.
  ${CLI} doc req new       --project <id> --title <text> [--id <req>] [--group <label>] [--order <n>] [--content-file <path|->] [--json]
      Create a requirement (id derived from the title when absent; it never changes).
  ${CLI} doc req rename    <req> --project <id> [--title <text>] [--group <label>|--group ""] [--order <n>] [--json]
      Rename, regroup or reorder. The id stays.
  ${CLI} doc req archive   <req> --project <id> [--json]     (unarchive: the same with \`unarchive\`)
      Hide a requirement from the default list; nothing is deleted.
  ${CLI} doc req pages     --project <id> [--page <file>] [--json]
      Every page linked to a requirement (or one page) with its links per
      requirement. Exits 3 when any is stale.

Per requirement:
  ${CLI} doc req [<req>] status   --project <id> [--json]
      Status (none / draft / in-review / confirmed), current and pending versions,
      open annotations. Exits 3 when there is no confirmed text (none or draft).
  ${CLI} doc req [<req>] versions --project <id> [--json]
      Version history, newest first: current, superseded, pending and who
      confirmed each one.
  ${CLI} doc req [<req>] show     --project <id> [--version <n>] [--json]
      Print a confirmed version (default: the current one). Exits 3 when none exists.
  ${CLI} doc req [<req>] confirm  --project <id> [--review] [--note <text>] [--include-other-changes] [--yes] [--json]
      Freeze the requirement's draft as its next version (Developer or higher,
      both modes). --review opens a review whose merge confirms it. Re-confirming
      while a version is pending replaces it. On a team project confirming
      publishes your work line: other unpublished changes (other requirements
      included) are listed and need --include-other-changes. Refused (exit 4)
      when the team confirmed a newer version you have not taken in. Without
      --yes on a non-TTY it prints the plan and exits 2.
  ${CLI} doc req [<req>] withdraw --project <id> --version <n> [--yes] [--json]
      Withdraw a pending version from your work line.
  ${CLI} doc req <req> reid       --project <id> [--to <newId>] [--yes] [--json]
      Move your requirement to a new id on your work (draft, metadata,
      unpublished versions, page links) — the way out when publishing is
      refused with REQ_ID_COLLISION (the team created another requirement with
      the same id). Without --yes on a non-TTY it prints the plan and exits 2.
  ${CLI} doc req [<req>] align    --project <id> <page.html> [--json]
      Mark a page as matching the requirement's current confirmed version.
  ${CLI} doc req [<req>] draft    --project <id> --from <n> [--yes] [--json]
      Start a new draft from confirmed version <n> (overwrites the draft).
  ${CLI} doc req <req> pages      --project <id> [--json]
      Pages linked to this requirement; exits 3 when any is stale.
  ${CLI} doc req [<req>] write    --project <id> [--prompt <text> | --prompt-file <path|->] [--agent <id>] [--json]
      Start a run that writes this requirement's draft (no pages).
  ${CLI} doc req [<req>] design   --project <id> [--version <n>|draft] [--sections <id,…>] [--also <req>[@<n>|@draft],…] [--prompt …] [--agent <id>] [--json]
      Start a run that designs pages from a confirmed version (default: current)
      or the draft, optionally only some sections, optionally together with other
      requirements. Each page records which requirement / version / sections it
      came from.
  ${CLI} doc req [<req>] sync     --project <id> [--prompt …] [--agent <id>] [--json]
      Start a run that rewrites the draft from the existing pages.
  ${CLI} doc req [<req>] comments <list|add|reply|resolve> --project <id> [--json]
      List, add, reply to or resolve live Feishu comments on the requirement's linked doc.
  ${CLI} doc req [<req>] feishu preview --project <id> [--markdown-file <path|->] [--from-draft] [--json]
      Dry-run preview before writing to Feishu (zero writes sent to Feishu).
  ${CLI} doc req [<req>] feishu write   --project <id> [--markdown-file <path|->] [--from-draft] [--write-id <id>] [--json]
      Create (if unbound) and write this requirement's content to Feishu.
  ${CLI} doc req [<req>] feishu doc     --project <id> [--json]
      Read the linked Feishu document and check drift against the latest confirmed version.

Common: --daemon-url <url>, --workspace <id> --workspace-member <id>.`;

export interface RequirementsCliDeps {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  isTTY?: boolean;
  /** Asks a yes/no question on a TTY. */
  ask?: (question: string) => Promise<boolean>;
  readStdin?: () => Promise<string>;
}

const VALUE_FLAGS = new Set(['to', 'project', 'daemon-url', 'workspace', 'workspace-member', 'member', 'version', 'from', 'note', 'prompt', 'prompt-file', 'agent', 'model', 'title', 'id', 'group', 'order', 'content-file', 'sections', 'also', 'page', 'markdown-file', 'write-id']);
const BOOL_FLAGS = new Set(['json', 'review', 'yes', 'help', 'h', 'include-other-changes', 'archived', 'from-draft']);
const PROJECT_VERBS = new Set(['list', 'new', 'rename', 'archive', 'unarchive', 'digest']);
const REQUIREMENT_VERBS = new Set(['status', 'versions', 'show', 'pages', 'confirm', 'withdraw', 'align', 'draft', 'write', 'design', 'sync', 'reid', 'comments', 'feishu']);

class UsageError extends Error {}

function parse(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith('--') || arg === '-h') {
      const eq = arg.indexOf('=');
      const name = arg === '-h' ? 'h' : arg.slice(2, eq > 0 ? eq : undefined);
      if (BOOL_FLAGS.has(name)) flags[name] = '1';
      else if (VALUE_FLAGS.has(name) && eq > 0) flags[name] = arg.slice(eq + 1);
      else if (VALUE_FLAGS.has(name) && args[i + 1] !== undefined && (args[i + 1] === '-' || !args[i + 1]!.startsWith('--'))) flags[name] = args[++i]!;
      else throw new UsageError(`unknown or incomplete option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const STATUS_LABEL: Record<RequirementsStatusResponse['status'], string> = {
  none: 'no document yet',
  draft: 'draft (not confirmed)',
  'in-review': 'submitted, waiting for review',
  confirmed: 'confirmed',
};

export function formatRequirementsStatus(st: RequirementsStatusResponse): string {
  const lines = [`${st.reqId ?? 'main'} · ${st.title ?? ''} (${st.path}) — ${STATUS_LABEL[st.status]}`];
  lines.push(`  current: ${st.current !== null ? `v${st.current}` : 'none'}${st.pending !== null ? ` · pending: v${st.pending}` : ''}${st.basedOn !== null && st.status === 'draft' ? ` · draft continues from v${st.basedOn}` : ''}`);
  lines.push(`  sections: ${st.sections.length} · open annotations: ${st.openAnnotations}`);
  if (st.status === 'draft' && st.changesSinceBase.length > 0) {
    lines.push(`  changed since v${st.basedOn}: ${st.changesSinceBase.map((c) => `${c.title || c.id} (${c.change})`).join(', ')}`);
  }
  return lines.join('\n');
}

export function formatRequirementsVersions(st: RequirementsStatusResponse): string {
  if (st.versions.length === 0) return 'no versions yet';
  return st.versions.map((v) => {
    const who = v.confirmed ? `confirmed by ${v.confirmed.by?.name ?? 'unknown'} ${v.confirmed.at}` : `submitted by ${v.submittedBy.name} ${v.submittedAt}`;
    return `v${v.version}\t${v.state}\t${who}\t${v.request}${v.openAnnotations > 0 ? `\t${v.openAnnotations} open annotations` : ''}${v.note ? `\t${v.note}` : ''}`;
  }).join('\n');
}

export function formatRequirementsList(list: RequirementsListResponse, includeArchived: boolean): string {
  const rows = list.requirements.filter((r) => includeArchived || !r.archived);
  if (rows.length === 0) return 'no requirements yet';
  return rows.map((r: RequirementSummary) => [
    r.id,
    r.title,
    r.group ?? '-',
    STATUS_LABEL[r.status],
    r.current !== null ? `v${r.current}` : 'no version',
    ...(r.pending !== null ? [`pending v${r.pending}`] : []),
    ...(r.openAnnotations > 0 ? [`${r.openAnnotations} open annotations`] : []),
    `${r.linkedPages} pages${r.pagesNeedingUpdate > 0 ? ` (${r.pagesNeedingUpdate} need an update)` : ''}`,
    ...(r.archived ? ['archived'] : []),
    ...(!r.onLine ? ['team only'] : []),
  ].join('\t')).join('\n');
}

function formatPageLink(p: RequirementsPageLink): string {
  return `${p.file}\t${p.reqId}\t${p.state}\t${p.designedFrom.docVersion === null ? 'draft' : `v${p.designedFrom.docVersion}`}${p.latest !== null ? ` → latest v${p.latest}` : ''}${p.designedFrom.scope === 'used' ? `\tsections ${Object.keys(p.designedFrom.sections).join(',')}` : ''}${p.changedSections.length > 0 ? `\tchanged: ${p.changedSections.map((c) => `${c.title || c.id} (${c.change})`).join(', ')}` : ''}`;
}

function formatFeishuPreview(p: FeishuRequirementPreviewResponse): string {
  const lines = [
    p.willCreateDoc ? 'Feishu preview: will create a new Feishu document' : `Feishu preview: will update ${p.doc?.title || p.doc?.docToken || 'Feishu document'}`,
    `  plan steps: ${p.plan.length} · proposed sections: ${p.proposedSections.length} · current sections: ${p.currentSections.length}`,
  ];
  if (p.outcomes.length > 0) {
    lines.push(`  outcomes: ${p.outcomes.map((o) => `${o.heading || o.key} (${o.action})`).join(', ')}`);
  }
  if (p.conflicts.length > 0) {
    lines.push(`  conflicts: ${p.conflicts.map((c) => `${c.heading || c.key} (${c.reason})`).join(', ')}`);
  }
  if (p.warnings.length > 0) {
    lines.push(`  warnings: ${p.warnings.join(', ')}`);
  }
  return lines.join('\n');
}

function formatFeishuWrite(w: FeishuRequirementWriteResponse): string {
  const lines = [
    `${w.created ? 'Created & wrote' : 'Wrote'} Feishu document ${w.feishu.title} (${w.feishu.url ?? w.feishu.docToken})`,
    `  revision: ${w.revision ?? 'unknown'} · outcomes: ${w.outcomes.map((o) => `${o.heading || o.key} (${o.action})`).join(', ') || 'none'}`,
  ];
  if (w.conflicts.length > 0) lines.push(`  conflicts: ${w.conflicts.map((c) => `${c.heading || c.key} (${c.reason})`).join(', ')}`);
  if (w.warnings.length > 0) lines.push(`  warnings: ${w.warnings.join(', ')}`);
  if (w.partial) lines.push(`  partial write: ${w.error ?? 'stopped early'}`);
  return lines.join('\n');
}

function formatFeishuDoc(d: FeishuRequirementDocResponse): string {
  const lines = [
    `${d.doc.title || d.feishu.title} (${d.doc.url ?? d.feishu.url ?? d.doc.docToken}) · rev ${d.revision ?? 'unknown'}`,
    `  sections: ${d.sections.length} · blocks: ${d.blockCount}`,
    d.drift.confirmedVersion !== null
      ? (d.drift.drifted
          ? `  drift: changed since v${d.drift.confirmedVersion} (${d.drift.changedSections.map((c) => `${c.heading || c.key}: ${c.change}`).join(', ')})`
          : `  drift: in sync with v${d.drift.confirmedVersion}`)
      : '  drift: no confirmed version yet',
  ];
  if (d.snapshotDrift) {
    lines.push(
      !d.snapshotDrift.checked
        ? `  snapshot v${d.snapshotDrift.version}: check failed (${d.snapshotDrift.error ?? 'unavailable'})`
        : d.snapshotDrift.missing
          ? `  snapshot v${d.snapshotDrift.version}: missing in Feishu`
          : d.snapshotDrift.drifted
            ? `  snapshot v${d.snapshotDrift.version}: 副本被改动 (${d.snapshotDrift.changedSections.map((c) => `${c.heading || c.key}: ${c.change}`).join(', ')})`
            : `  snapshot v${d.snapshotDrift.version}: intact`,
    );
  }
  return lines.join('\n');
}

const DEFAULT_MESSAGES: Record<ChatRequirementsDocRef['mode'], string> = {
  author: 'Write the requirements document for this project from what we have discussed and attached.',
  design: 'Design the interface pages from the requirements document.',
  'sync-from-pages': 'Update the requirements document from the pages that exist now.',
};

export async function runRequirementsCli(args: string[], deps: RequirementsCliDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const env = deps.env ?? process.env;
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    out(`${REQUIREMENTS_CLI_HELP}\n`);
    return args.length === 0 ? 2 : 0;
  }
  // `<verb> …` (main or project level) or `<req> <verb> …`.
  let reqId = 'main';
  let reqGiven = false;
  let verb = args[0]!;
  let rest = args.slice(1);
  if (!PROJECT_VERBS.has(verb) && !REQUIREMENT_VERBS.has(verb)) {
    if (!isValidRequirementId(verb) || !args[1] || !REQUIREMENT_VERBS.has(args[1])) {
      err(`unknown verb "${verb}" (a requirement id must be followed by a verb)\n\n${REQUIREMENTS_CLI_HELP}\n`);
      return 2;
    }
    reqId = verb;
    reqGiven = true;
    verb = args[1]!;
    rest = args.slice(2);
  }
  if (verb === 'comments') {
    const { runFeishuCommentsCli } = await import('./feishu-comments.js');
    return runFeishuCommentsCli(rest, { ...deps, reqId });
  }
  let parsed: { positional: string[]; flags: Record<string, string> };
  try { parsed = parse(rest); } catch (error) { err(`${(error as Error).message}\n\n${REQUIREMENTS_CLI_HELP}\n`); return 2; }
  const { flags } = parsed;
  const projectId = (flags.project ?? env.OD_PROJECT_ID ?? '').trim();
  if (!projectId && verb !== 'digest') { err('--project <projectId> is required\n'); return 2; }
  const json = Boolean(flags.json);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (env.OD_TOOL_TOKEN) headers.authorization = `Bearer ${env.OD_TOOL_TOKEN}`;
  const workspaceId = flags.workspace?.trim();
  const workspaceMemberId = (flags['workspace-member'] ?? flags.member)?.trim();
  if (workspaceId && workspaceMemberId) {
    headers['x-od-workspace-id'] = workspaceId;
    headers['x-od-workspace-member-id'] = workspaceMemberId;
  }
  const doFetch = deps.fetch ?? fetch;
  const base = (await deps.baseUrl(flags)).replace(/\/$/, '');
  const projectPath = `/api/projects/${encodeURIComponent(projectId)}`;
  const reqPath = `${projectPath}/requirements/${encodeURIComponent(reqId)}`;
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const ask = deps.ask ?? (async (question: string) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
  });

  const call = async <T>(method: 'GET' | 'POST' | 'PATCH', pathname: string, body?: unknown): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string; message: string }> => {
    let resp: Response;
    try {
      resp = await doFetch(`${base}${pathname}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
      });
    } catch (error) {
      return { ok: false, status: 0, code: 'DAEMON_UNREACHABLE', message: `could not reach the daemon at ${base}: ${(error as Error).message}` };
    }
    const data = (await resp.json().catch(() => null)) as (T & { error?: { code?: string; message?: string } }) | null;
    if (!resp.ok) return { ok: false, status: resp.status, code: data?.error?.code ?? `HTTP_${resp.status}`, message: data?.error?.message ?? `HTTP ${resp.status}` };
    return { ok: true, data: data as T };
  };
  const fail = (r: { status: number; code: string; message: string }): number => {
    if (json) out(`${JSON.stringify({ error: { code: r.code, message: r.message } })}\n`);
    else err(`${r.message} (${r.code})\n`);
    return r.status === 404 ? 3 : r.status === 0 ? 1 : r.status === 409 || r.status === 403 ? 4 : 1;
  };
  const emit = (data: unknown, human: string) => { out(json ? `${JSON.stringify(data, null, 2)}\n` : `${human}\n`); };
  const confirmPlan = async (plan: string): Promise<boolean | null> => {
    if (flags.yes) return true;
    if (!isTTY) { out(`${plan}\nRe-run with --yes to do it.\n`); return null; }
    out(`${plan}\n`);
    return ask('Proceed?');
  };

  switch (verb) {
    case 'status':
    case 'versions': {
      const r = await call<RequirementsStatusResponse>('GET', reqPath);
      if (!r.ok) return fail(r);
      emit(r.data, verb === 'status' ? formatRequirementsStatus(r.data) : formatRequirementsVersions(r.data));
      return verb === 'status' && (r.data.status === 'none' || r.data.status === 'draft') ? 3 : 0;
    }
    case 'show': {
      let n = flags.version ? Number(flags.version.replace(/^v/i, '')) : null;
      if (n !== null && !(Number.isInteger(n) && n > 0)) { err('--version takes a version number\n'); return 2; }
      if (n === null) {
        const st = await call<RequirementsStatusResponse>('GET', reqPath);
        if (!st.ok) return fail(st);
        n = st.data.current;
        if (n === null) { if (json) out(`${JSON.stringify({ error: { code: 'REQ_VERSION_NOT_FOUND', message: 'no confirmed version yet' } })}\n`); else err('no confirmed version yet\n'); return 3; }
      }
      const r = await call<RequirementsVersionResponse>('GET', `${reqPath}/versions/${n}`);
      if (!r.ok) return fail(r);
      emit(r.data, `# v${r.data.version} · ${r.data.state}\n\n${r.data.content}`);
      return 0;
    }
    case 'pages': {
      if (!reqGiven) {
        const query = flags.page ? `?file=${encodeURIComponent(flags.page)}` : '';
        const r = await call<RequirementsProjectPagesResponse>('GET', `${projectPath}/requirements/pages${query}`);
        if (!r.ok) return fail(r);
        const human = r.data.pages.length === 0
          ? 'no page records which requirement it was designed from'
          : r.data.pages.flatMap((p) => p.links.map(formatPageLink)).join('\n');
        emit(r.data, human);
        return r.data.stale > 0 ? 3 : 0;
      }
      const r = await call<RequirementsPagesResponse>('GET', `${reqPath}/pages`);
      if (!r.ok) return fail(r);
      const human = r.data.pages.length === 0
        ? `no page records being designed from ${reqId}`
        : r.data.pages.map(formatPageLink).join('\n');
      emit(r.data, human);
      return r.data.pages.some((p) => p.state === 'stale') ? 3 : 0;
    }
    case 'digest': {
      const workspace = flags.workspace?.trim();
      if (!workspace) { err('--workspace <id> is required\n'); return 2; }
      const r = await call<RequirementsWorkspaceDigestResponse>('GET', `/api/workspaces/${encodeURIComponent(workspace)}/requirements/digest`);
      if (!r.ok) return fail(r);
      const human = r.data.projects.length === 0
        ? 'no projects'
        : r.data.projects.map((p) => [
          p.projectId,
          p.name,
          p.digest ? `${p.digest.requirements} requirements · ${p.digest.inReview} in review · ${p.digest.requirementsWithStalePages} with pages to update (${p.digest.stalePages} pages)` : `unavailable (${p.error ?? 'unknown'})`,
          ...(p.generating > 0 ? [`${p.generating} running`] : []),
        ].join('\t')).join('\n');
      emit(r.data, human);
      return r.data.projects.some((p) => (p.digest?.stalePages ?? 0) > 0) ? 3 : 0;
    }
    case 'list': {
      const r = await call<RequirementsListResponse>('GET', `${projectPath}/requirements`);
      if (!r.ok) return fail(r);
      const visible = flags.archived ? r.data : { ...r.data, requirements: r.data.requirements.filter((x) => !x.archived) };
      emit(visible, formatRequirementsList(r.data, Boolean(flags.archived)));
      return visible.requirements.some((x) => x.pagesNeedingUpdate > 0) ? 3 : 0;
    }
    case 'new': {
      const title = (flags.title ?? parsed.positional.join(' ')).trim();
      if (!title) { err('--title <text> is required\n'); return 2; }
      let content: string | undefined;
      if (flags['content-file']) {
        content = flags['content-file'] === '-'
          ? await (deps.readStdin ?? (async () => { let text = ''; for await (const chunk of process.stdin) text += chunk; return text; }))()
          : await readFile(flags['content-file'], 'utf8');
      }
      const order = flags.order !== undefined ? Number(flags.order) : undefined;
      if (order !== undefined && !Number.isFinite(order)) { err('--order takes a number\n'); return 2; }
      const r = await call<RequirementSummary>('POST', `${projectPath}/requirements`, { title, ...(flags.id ? { id: flags.id } : {}), ...(flags.group !== undefined ? { group: flags.group } : {}), ...(order !== undefined ? { order } : {}), ...(content !== undefined ? { content } : {}) });
      if (!r.ok) return fail(r);
      emit(r.data, `created ${r.data.id} · ${r.data.title} (${r.data.draftPath})`);
      return 0;
    }
    case 'rename':
    case 'archive':
    case 'unarchive': {
      const target = parsed.positional[0]?.trim();
      if (!target || !isValidRequirementId(target)) { err(`pass the requirement id, e.g. doc req ${verb} <req> --project <id>\n`); return 2; }
      const body: Record<string, unknown> = {};
      if (verb === 'archive') body.archived = true;
      if (verb === 'unarchive') body.archived = false;
      if (verb === 'rename') {
        const title = (flags.title ?? parsed.positional.slice(1).join(' ')).trim();
        if (title) body.title = title;
        if (flags.group !== undefined) body.group = flags.group === '' ? null : flags.group;
        if (flags.order !== undefined) {
          const order = Number(flags.order);
          if (!Number.isFinite(order)) { err('--order takes a number\n'); return 2; }
          body.order = order;
        }
        if (Object.keys(body).length === 0) { err('pass --title, --group or --order\n'); return 2; }
      }
      const r = await call<RequirementSummary>('PATCH', `${projectPath}/requirements/${encodeURIComponent(target)}`, body);
      if (!r.ok) return fail(r);
      emit(r.data, `${r.data.id} · ${r.data.title}${r.data.group ? ` [${r.data.group}]` : ''}${r.data.archived ? ' (archived)' : ''}`);
      return 0;
    }
    case 'confirm': {
      const st = await call<RequirementsStatusResponse>('GET', reqPath);
      if (!st.ok) return fail(st);
      let expectedContentSha256 = st.data.contentSha256;
      let sectionCount = st.data.sections.length;
      let localConfirmationOnly = false;
      if (st.data.feishu) {
        const feishuDoc = await call<FeishuRequirementDocResponse>('GET', `${reqPath}/feishu/doc`);
        if (!feishuDoc.ok) return fail(feishuDoc);
        expectedContentSha256 = feishuDoc.data.contentSha256;
        sectionCount = feishuDoc.data.sections.length;
        localConfirmationOnly = !!feishuDoc.data.localConfirmationOnly;
        const currentSummary = st.data.current !== null ? st.data.versions.find((v) => v.version === st.data.current) : undefined;
        if (currentSummary && currentSummary.contentSha256 === expectedContentSha256 && !feishuDoc.data.drift.drifted) {
          err(`${STATUS_LABEL.confirmed}; nothing new to confirm\n`);
          return 4;
        }
      } else {
        if (st.data.status === 'none' || st.data.contentSha256 === null) { err(`${st.data.path} does not exist yet; write it first (\`doc req ${reqId} write\`)\n`); return 3; }
        const pendingSame = st.data.status === 'in-review' && st.data.versions.find((v) => v.version === st.data.pending)?.request === (flags.review ? 'review' : 'direct');
        if (st.data.status === 'confirmed' || pendingSame) { err(`${STATUS_LABEL[st.data.status]}; nothing new to confirm\n`); return 4; }
      }
      if (!expectedContentSha256) { err(`${st.data.path} does not exist yet; write it first (\`doc req ${reqId} write\`)\n`); return 3; }
      const mode = flags.review ? 'review' : 'direct';
      const pv = await call<RequirementsConfirmPreview>('GET', `${reqPath}/confirm-preview`);
      if (!pv.ok) return fail(pv);
      const p = pv.data;
      if (!p.permissions.canConfirm) { err(`${p.permissions.reason === 'unknown' ? 'could not check your role on the team; try again' : p.permissions.reason === 'identity' ? 'confirming needs a signed-in GitLab identity (sign in with GitLab)' : 'confirming the requirements needs a Developer or higher on this team'} (REQ_CONFIRM_FORBIDDEN)\n`); return 4; }
      if (p.teamAhead !== null) { err(`the team already confirmed v${p.teamAhead}; update from the team version first (\`${CLI} project update-from-team ${projectId}\`) (REQ_TEAM_AHEAD)\n`); return 4; }
      const plan = [
        ...(localConfirmationOnly ? ['Confirm in the local project only. The Feishu document, status and child pages will stay unchanged.'] : []),
        `${p.replacesPending !== null ? `Replace pending v${p.version} with` : `Confirm`} ${st.data.feishu ? `Feishu doc "${st.data.feishu.title}"` : st.data.path} as v${p.version}${mode === 'review' ? ' through a review (its merge confirms it)' : ''}.`,
        `  ${sectionCount} sections · ${p.openAnnotations} open annotation${p.openAnnotations === 1 ? '' : 's'} (not blocking)`,
        ...(p.otherChanges.length > 0 ? [`  ${p.otherChanges.length} other unpublished change(s) on your work line go to the team version with it:`, ...p.otherChanges.slice(0, 20).map((f) => `    ${f}`), ...(p.otherChanges.length > 20 ? [`    … ${p.otherChanges.length - 20} more`] : [])] : []),
      ].join('\n');
      if (p.otherChanges.length > 0 && !flags['include-other-changes']) {
        if (json) out(`${JSON.stringify({ error: { code: 'REQ_OTHER_CHANGES', message: 'other unpublished changes would ship with the confirmation' }, preview: p }, null, 2)}\n`);
        else err(`${plan}\nRe-run with --include-other-changes to publish them with it, or publish them first.\n`);
        return 4;
      }
      const go = await confirmPlan(plan);
      if (go === null) return 2;
      if (!go) return 1;
      const r = await call<RequirementsConfirmResponse>('POST', `${reqPath}/confirm`, { mode, expectedContentSha256, ...(flags.note ? { note: flags.note } : {}), ...(flags['include-other-changes'] ? { includeOtherChanges: true } : {}) });
      if (!r.ok) return fail(r);
      const baseHuman = r.data.outcome === 'confirmed'
        ? `v${r.data.version} confirmed`
        : r.data.outcome === 'in_review'
          ? `v${r.data.version} is in review${r.data.publish && 'webUrl' in r.data.publish ? ` · ${r.data.publish.webUrl}` : ''}`
          : `v${r.data.version} is saved on your line but not published${r.data.publishError ? `: ${r.data.publishError.message} (${r.data.publishError.code})` : ''}; publish it to finish`;
      const warningLine = r.data.feishuWarning
        ? `\nWarning: Feishu ${r.data.feishuWarning.failedOps.join('/')} failed (${r.data.feishuWarning.code}: ${r.data.feishuWarning.message}). Git v${r.data.version} is saved; retry when Feishu is available.`
        : '';
      emit(r.data, `${baseHuman}${warningLine}`);
      return r.data.outcome === 'pending' ? 1 : 0;
    }
    case 'feishu': {
      const sub = parsed.positional[0];
      if (sub !== 'preview' && sub !== 'write' && sub !== 'doc') {
        err(`usage: ${CLI} doc req [<req>] feishu <preview|write|doc> --project <id> [--json]\n`);
        return 2;
      }
      if (sub === 'doc') {
        const r = await call<FeishuRequirementDocResponse>('GET', `${reqPath}/feishu/doc`);
        if (!r.ok) return fail(r);
        emit(r.data, formatFeishuDoc(r.data));
        return 0;
      }
      let markdown: string | undefined;
      if (flags['markdown-file'] !== undefined) {
        if (!flags['markdown-file']) { err('--markdown-file takes a file path or -\n'); return 2; }
        markdown = flags['markdown-file'] === '-'
          ? await (deps.readStdin ?? (async () => { let text = ''; for await (const chunk of process.stdin) text += chunk; return text; }))()
          : await readFile(flags['markdown-file'], 'utf8');
      }
      if (sub === 'preview') {
        const r = await call<FeishuRequirementPreviewResponse>('POST', `${reqPath}/feishu/preview`, {
          ...(markdown !== undefined ? { markdown } : {}),
          ...(flags['from-draft'] ? { fromDraft: true } : {}),
        });
        if (!r.ok) return fail(r);
        emit(r.data, formatFeishuPreview(r.data));
        return 0;
      }
      const r = await call<FeishuRequirementWriteResponse>('POST', `${reqPath}/feishu/write`, {
        ...(markdown !== undefined ? { markdown } : {}),
        ...(flags['from-draft'] ? { fromDraft: true } : {}),
        ...(flags['write-id'] ? { writeId: flags['write-id'] } : {}),
      });
      if (!r.ok) return fail(r);
      emit(r.data, formatFeishuWrite(r.data));
      return r.data.partial ? 1 : 0;
    }
    case 'reid': {
      if (!reqGiven || reqId === 'main') { err('pass the requirement to renumber, e.g. doc req <req> reid --project <id>\n'); return 2; }
      if (flags.to !== undefined && !isValidRequirementId(flags.to)) { err('--to takes a requirement id\n'); return 2; }
      const go = await confirmPlan(`Move requirement ${reqId} on your work to ${flags.to ?? 'a new id'} (draft, metadata, unpublished versions and page links); the team's requirement ${reqId} stays.`);
      if (go === null) return 2;
      if (!go) return 1;
      const r = await call<RequirementsReidResponse>('POST', `${reqPath}/reid`, flags.to ? { newId: flags.to } : {});
      if (!r.ok) return fail(r);
      emit(r.data, `${r.data.from} → ${r.data.to}: ${r.data.moved.length} files moved, ${r.data.relinkedPages.length} pages relinked`);
      return 0;
    }
    case 'withdraw': {
      const n = Number(String(flags.version ?? '').replace(/^v/i, ''));
      if (!Number.isInteger(n) || n < 1) { err('--version <n> is required\n'); return 2; }
      const go = await confirmPlan(`Withdraw pending ${reqId} v${n} from your work line.`);
      if (go === null) return 2;
      if (!go) return 1;
      const r = await call<RequirementsStatusResponse>('POST', `${reqPath}/withdraw`, { version: n });
      if (!r.ok) return fail(r);
      emit(r.data, formatRequirementsStatus(r.data));
      return 0;
    }
    case 'align': {
      const file = parsed.positional[0]?.trim();
      if (!file) { err('pass the page, e.g. doc req align --project <id> pages/list.html\n'); return 2; }
      const r = await call<RequirementsPageLink>('POST', `${reqPath}/pages/align`, { file });
      if (!r.ok) return fail(r);
      emit(r.data, `${r.data.file} now follows v${r.data.latest}`);
      return 0;
    }
    case 'draft': {
      const from = Number(String(flags.from ?? '').replace(/^v/i, ''));
      if (!Number.isInteger(from) || from < 1) { err('--from <n> is required\n'); return 2; }
      const st = await call<RequirementsStatusResponse>('GET', reqPath);
      if (!st.ok) return fail(st);
      const go = await confirmPlan(`Replace ${st.data.path} with the text of v${from}${st.data.status === 'draft' ? ' (your unconfirmed edits are kept in version history)' : ''}.`);
      if (go === null) return 2;
      if (!go) return 1;
      const r = await call<RequirementsStatusResponse>('POST', `${reqPath}/draft`, { fromVersion: from, expectedContentSha256: st.data.contentSha256 });
      if (!r.ok) return fail(r);
      emit(r.data, formatRequirementsStatus(r.data));
      return 0;
    }
    case 'write':
    case 'design':
    case 'sync': {
      let ref: ChatRequirementsDocRef;
      if (verb === 'write') ref = { mode: 'author', reqId };
      else if (verb === 'sync') ref = { mode: 'sync-from-pages', reqId };
      else {
        // `<n>` | `draft` | absent = the current confirmed version of that requirement.
        const resolveVersion = async (id: string, raw: string | undefined): Promise<number | 'draft' | { exit: number }> => {
          const value = raw?.replace(/^v/i, '');
          if (value === 'draft') return 'draft';
          if (value) {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 1) { err('a version is a number or draft\n'); return { exit: 2 }; }
            return n;
          }
          const st = await call<RequirementsStatusResponse>('GET', `${projectPath}/requirements/${encodeURIComponent(id)}`);
          if (!st.ok) return { exit: fail(st) };
          if (st.data.current === null) { err(`${id} has no confirmed version yet; confirm it or pass draft\n`); return { exit: 3 }; }
          return st.data.current;
        };
        const first = await resolveVersion(reqId, flags.version);
        if (typeof first === 'object') return first.exit;
        const sections = flags.sections ? flags.sections.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
        const also: RequirementsDesignTarget[] = [];
        for (const item of (flags.also ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
          const [id, raw] = item.split('@');
          if (!isValidRequirementId(id)) { err(`--also: invalid requirement id ${JSON.stringify(id)}\n`); return 2; }
          const v = await resolveVersion(id!, raw);
          if (typeof v === 'object') return v.exit;
          also.push({ reqId: id!, version: v });
        }
        ref = { mode: 'design', reqId, version: first, ...(sections && sections.length > 0 ? { sections } : {}), ...(also.length > 0 ? { also } : {}) };
      }
      let message = flags.prompt ?? null;
      if (flags['prompt-file']) {
        message = flags['prompt-file'] === '-'
          ? await (deps.readStdin ?? (async () => { let text = ''; for await (const chunk of process.stdin) text += chunk; return text; }))()
          : await readFile(flags['prompt-file'], 'utf8');
      }
      const r = await call<{ runId: string }>('POST', '/api/runs', {
        projectId,
        message: (message ?? '').trim() || DEFAULT_MESSAGES[ref.mode],
        requirementsDoc: ref,
        ...(flags.agent ? { agentId: flags.agent } : {}),
        ...(flags.model ? { model: flags.model } : {}),
      });
      if (!r.ok) return fail(r);
      emit({ ...r.data, requirementsDoc: ref }, `started ${r.data.runId}`);
      return 0;
    }
    default:
      err(`unknown verb "${verb}"\n\n${REQUIREMENTS_CLI_HELP}\n`);
      return 2;
  }
}
