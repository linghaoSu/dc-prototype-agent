// `od project outline …`: the project's files grouped by purpose, and the
// curation (pin, archive, title/group/note, order) over the same
// `GET|POST /api/projects/:id/outline` routes the Design Files outline uses.
//
// Loaded lazily by `od project` (cli.ts) so `od --help` stays within its module budget.

import type { OutlineItem, OutlineOp, OutlineSectionId, ProjectOutlineResponse } from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const PROJECT_OUTLINE_CLI_HELP = `Usage:
  ${CLI} project outline <id> [show] [--all] [--json]
      Files by purpose: 需求 requirements, pages (with variants), flow, sketches,
      documents, attachments, assets, other, archive. System files (agent
      instruction files, vendored code, caches) only with --all.
  ${CLI} project outline <id> pin|unpin <path> [--json]
      Keep a file at the top of its section (or stop).
  ${CLI} project outline <id> archive|unarchive <path> [--json]
      Move a file to the archive section (it stays in the project, its history
      and the handoff; it leaves the 交互 prototype list) or bring it back.
  ${CLI} project outline <id> set <path> [--title <t>] [--group <g>] [--note <n>] [--json]
      A display title, a group heading inside the section, a note. An empty
      value ("") clears it.
  ${CLI} project outline <id> move <from> <to> [--folder] [--json]
      Carry a file's curation to its new name after a rename (--folder: every
      file under a renamed folder). The web does this on rename by itself.
  ${CLI} project outline <id> reorder <section> <path> [<path> …] [--json]
      The section's items in the order given (sections: pages, flows, sketches,
      documents, attachments, assets, other, archive, requirements).
      Paths not named keep their place after the named ones.
  Curation is saved in the project (.od-outline/), versioned with your work
  line. Reporters can read but not change it (exit 4).
Common: --daemon-url <url>, --workspace <id> --workspace-member <id>.`;

export interface ProjectOutlineCliDeps {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const VALUE_FLAGS = new Set(['daemon-url', 'workspace', 'workspace-member', 'member', 'title', 'group', 'note']);
const BOOL_FLAGS = new Set(['json', 'all', 'folder', 'help', 'h']);

const SECTION_LABEL: Record<OutlineSectionId, string> = {
  requirements: '需求 Requirements',
  pages: '页面 Pages',
  flows: '流程 Flow',
  sketches: '草图 Sketches',
  documents: '说明/文档 Documents',
  attachments: '附件 Attachments',
  assets: '资源 Assets',
  other: '其他 Other',
  archive: '归档 Archive',
  system: '系统文件 System files',
};

const LINK_LABEL: Record<string, string> = { stale: 'document updated', 'draft-based': 'from draft', current: 'up to date' };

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
      else if (VALUE_FLAGS.has(name) && args[i + 1] !== undefined) flags[name] = args[++i]!;
      else throw new UsageError(`unknown or incomplete option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/** Human outline: one block per non-empty section, children indented. */
export function formatProjectOutline(outline: ProjectOutlineResponse, opts: { all?: boolean } = {}): string {
  const byPath = new Map(outline.items.map((i) => [i.path, i]));
  const lines: string[] = [];
  const line = (item: OutlineItem, depth: number) => {
    const marks = [item.pinned ? 'pinned' : null, item.requirementsLink && item.requirementsLink !== 'current' ? LINK_LABEL[item.requirementsLink] : null,
      item.openAnnotations - item.annotationsNeedingReview > 0 ? `${item.openAnnotations - item.annotationsNeedingReview} open annotations` : null,
      item.annotationsNeedingReview > 0 ? `${item.annotationsNeedingReview} awaiting review` : null, item.group ? `group: ${item.group}` : null].filter(Boolean);
    lines.push(`${'  '.repeat(depth + 1)}${item.title ? `${item.title} (${item.path})` : item.path}${marks.length ? `  [${marks.join(' · ')}]` : ''}`);
    for (const child of item.children) {
      const c = byPath.get(child);
      if (c) line(c, depth + 1);
    }
  };
  if (outline.requirements) {
    const r = outline.requirements;
    lines.push(`requirements document: ${r.status}${r.current !== null ? ` · current v${r.current}` : ''}${r.pending !== null ? ` · pending v${r.pending}` : ''}`);
  }
  for (const section of outline.sections) {
    if (section.items.length === 0) continue;
    if (section.id === 'system' && !opts.all) { lines.push(`${SECTION_LABEL.system}: ${section.items.length} hidden (--all to list)`); continue; }
    lines.push(`${SECTION_LABEL[section.id]} (${section.items.length})`);
    for (const p of section.items) {
      const item = byPath.get(p);
      if (item) line(item, 0);
    }
  }
  if (!outline.writable) lines.push('(read-only: an imported folder keeps no outline)');
  return lines.join('\n') || 'no files yet';
}

export async function runProjectOutlineCli(args: string[], deps: ProjectOutlineCliDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const env = deps.env ?? process.env;
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    out(`${PROJECT_OUTLINE_CLI_HELP}\n`);
    return args.length === 0 ? 2 : 0;
  }
  let parsed: { positional: string[]; flags: Record<string, string> };
  try { parsed = parse(args); } catch (error) { err(`${(error as Error).message}\n\n${PROJECT_OUTLINE_CLI_HELP}\n`); return 2; }
  const { positional, flags } = parsed;
  const [projectId, verb = 'show', ...rest] = positional;
  if (!projectId) { err(`${PROJECT_OUTLINE_CLI_HELP}\n`); return 2; }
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
  const url = `${base}/api/projects/${encodeURIComponent(projectId)}/outline`;

  const call = async (body?: { ops: OutlineOp[] }): Promise<{ ok: true; data: ProjectOutlineResponse } | { ok: false; status: number; code: string; message: string }> => {
    let resp: Response;
    try {
      resp = await doFetch(url, {
        method: body ? 'POST' : 'GET',
        headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
      });
    } catch (error) {
      return { ok: false, status: 0, code: 'DAEMON_UNREACHABLE', message: `could not reach the daemon at ${base}: ${(error as Error).message}` };
    }
    const data = (await resp.json().catch(() => null)) as (ProjectOutlineResponse & { error?: { code?: string; message?: string } }) | null;
    if (!resp.ok) return { ok: false, status: resp.status, code: data?.error?.code ?? `HTTP_${resp.status}`, message: data?.error?.message ?? `HTTP ${resp.status}` };
    return { ok: true, data: data as ProjectOutlineResponse };
  };
  const fail = (r: { status: number; code: string; message: string }): number => {
    if (json) out(`${JSON.stringify({ error: { code: r.code, message: r.message } })}\n`);
    else err(`${r.message} (${r.code})\n`);
    return r.status === 404 ? 3 : r.status === 0 ? 1 : r.status === 409 || r.status === 403 ? 4 : 1;
  };
  const finish = (r: Awaited<ReturnType<typeof call>>): number => {
    if (!r.ok) return fail(r);
    out(json ? `${JSON.stringify(r.data, null, 2)}\n` : `${formatProjectOutline(r.data, { all: Boolean(flags.all) })}\n`);
    return 0;
  };
  const usage = (message: string) => { err(`${message}\n\n${PROJECT_OUTLINE_CLI_HELP}\n`); return 2; };

  switch (verb) {
    case 'show':
      if (rest.length) return usage('show takes no paths');
      return finish(await call());
    case 'pin':
    case 'unpin':
    case 'archive':
    case 'unarchive': {
      if (rest.length !== 1) return usage(`${verb} takes one file path`);
      const op: OutlineOp = verb === 'pin' || verb === 'unpin'
        ? { op: 'pin', path: rest[0]!, value: verb === 'pin' }
        : { op: 'archive', path: rest[0]!, value: verb === 'archive' };
      return finish(await call({ ops: [op] }));
    }
    case 'set': {
      if (rest.length !== 1) return usage('set takes one file path');
      const field = (name: 'title' | 'group' | 'note') => (flags[name] === undefined ? {} : { [name]: flags[name] === '' ? null : flags[name] });
      const op = { op: 'set' as const, path: rest[0]!, ...field('title'), ...field('group'), ...field('note') };
      if (Object.keys(op).length === 2) return usage('set needs --title, --group or --note');
      return finish(await call({ ops: [op] }));
    }
    case 'move': {
      if (rest.length !== 2) return usage('move takes the old and the new path');
      const op: OutlineOp = flags.folder ? { op: 'moveFolder', from: rest[0]!, to: rest[1]! } : { op: 'move', from: rest[0]!, to: rest[1]! };
      return finish(await call({ ops: [op] }));
    }
    case 'reorder': {
      const [section, ...named] = rest;
      if (!section || named.length === 0) return usage('reorder takes a section and at least one path');
      // The named paths first, then the section's other items in their current order.
      const current = await call();
      if (!current.ok) return fail(current);
      const sec = current.data.sections.find((s) => s.id === section);
      if (!sec) return usage(`unknown section ${section}`);
      const missing = named.filter((p) => !sec.items.includes(p));
      if (missing.length) return usage(`not in ${section}: ${missing.join(', ')}`);
      const paths = [...named, ...sec.items.filter((p) => !named.includes(p))];
      return finish(await call({ ops: [{ op: 'reorder', section: sec.id, paths }] }));
    }
    default:
      return usage(`unknown verb ${verb}`);
  }
}
