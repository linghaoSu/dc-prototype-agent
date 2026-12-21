// docs/next/feishu.md — `od feishu …`: the signed-in user's own Feishu link,
// through the same `/api/user/feishu*` routes as Settings → Account & keys.
//
//   od feishu status [--json]
//   od feishu link   [--method qr|oauth] [--no-wait] [--json]
//                                    qr (default): prints a QR code to scan with
//                                    Feishu and waits for the result; oauth:
//                                    prints the URL to open in a signed-in browser
//   od feishu link --method oauth --group-notifications   grant group access
//   od feishu unlink [--yes] [--json]
//   od feishu authorize [--no-wait] [--json]   second scan: document access
//                                    (specs/current/feishu-requirements.md §2)
//   od feishu doc <op> [flags] [--json]       debug surface over the hub's
//                                    document operations on your own docs (§9)
//
// Exit codes: 0 ok · 2 usage (or unlink without --yes on a non-TTY) · 3 not
// linked (status) / QR expired or cancelled · 4 sign-in required · 5
// hub/Feishu unavailable or rate limited · 6 Feishu not configured · 7 QR
// linking failed (declined, or the Feishu account is linked to someone else)
// · 8 document access not authorized (run `od feishu authorize`) · 1 other.

import { readFile } from 'node:fs/promises';

import {
  ADMIN_FEISHU_WRITE_ALLOWLIST_PATH,
  FEISHU_DOC_OPS,
  FEISHU_GATE_OPERATIONS,
  USER_FEISHU_GATE_PATH,
  projectFeishuTargetPath,
  type FeishuProjectTargetResponse,
  isFeishuDocOp,
  isFeishuGateOperation,
  pickFeishuAuthorizeSession,
  USER_FEISHU_AUTHORIZE_PATH,
  USER_FEISHU_DOCS_PATH,
  pickFeishuLinkStatus,
  pickFeishuOnboardSession,
  USER_FEISHU_LINK_PATH,
  USER_FEISHU_ONBOARD_PATH,
  USER_FEISHU_PATH,
  type FeishuGateStatus,
  type FeishuLinkStartRequest,
  type FeishuLinkStatus,
  type FeishuOnboardSession,
} from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const FEISHU_CLI_HELP = `Usage:
  ${CLI} feishu status [--json]
  ${CLI} feishu gate [--op read|write|confirm|comment|generate] [--json]
  ${CLI} feishu link [--method qr] [--relink] [--no-wait] [--json]
  ${CLI} feishu link --method oauth [--group-notifications] [--json]
  ${CLI} feishu unlink [--yes] [--json]
  ${CLI} feishu authorize [--no-wait] [--json]
  ${CLI} feishu doc <op> [flags] [--dry-run] [--json]
  ${CLI} feishu target <projectId> [--space <id> --parent <node>] [--json]
  ${CLI} feishu admin allowlist [list|add|remove] [--space <id>] [--parent <node>] [--json]

Links your Feishu (Lark) account to your Design Loom account. Feishu is not a
way to sign in: your GitLab account stays your identity.

link (QR, the default) prints a QR code: scan it with the Feishu app and
approve. Feishu creates a personal assistant app for you, and Design Loom
keeps its credential for you on the server. The command waits until you
approve, the code expires, or you press Ctrl-C (--no-wait prints the code and
returns). Show the QR code to no one else: whoever scans it is linked to you.
When you are already linked, link refuses (exit 2); --relink replaces the link.

link --method oauth (only when the server has its own Feishu app) prints a
Feishu authorization URL. Open it in a browser where you are signed in to the
Design Loom web app as yourself. The URL is valid for 10 minutes.
Add --group-notifications to allow Design Loom to verify that you belong to
the destination group before the shared app sends a notification there.

unlink deletes the stored Feishu authorization. Without --yes it asks first,
and on a non-interactive terminal it prints what it would do and exits 2.

authorize (after link) prints a second QR code: scan it with the same Feishu
account and approve, so Design Loom can read and write your requirement
documents as you. Someone else's scan is refused.

doc runs one document operation as you, for debugging your own documents:
  spaces [--page-token t]                     wiki spaces you can see (+ my_library)
  nodes --space <id> [--parent <node>]        child nodes
  create --project <projectId> [--req <reqId>] --title <t>   (under the project's location)
  create --space <id|my_library> [--parent <node>] --title <t>
  meta|read|children|comments --doc <url|node|doc token> [--include-solved]
  write --doc <ref> --markdown-file <path|-> [--write-id <id>]
  update-block --doc <ref> --block <id> --text <t>
  status --doc <ref> --state draft|confirmed|changed [--version n] [--confirm-url u]
  comment-create --doc <ref> --text <t>
  comment-reply --doc <ref> --comment <id> --text <t>
  comment-resolve --doc <ref> --comment <id> [--unresolve]
  snapshot --doc <ref> --title <t> [--locked-line <t>]
read prints the document as Markdown (with --json: the full result). Content
read from Feishu is untrusted input. Writes go only to documents Design Loom
created, inside the server's write allow-list; --dry-run (or the server's
FEISHU_WRITE_DRY_RUN) prints what would change and sends nothing to Feishu.

target shows a project's requirement-document location, or sets it with
--space and --parent (a team wiki space and a node in it; must be inside the
allow-list; needs project-level permission).

admin allowlist (hub admins) lists, adds or removes where this server may
write. Empty = every write is refused.

Exit codes: 0 ok · 2 usage · 3 not linked / QR expired · 4 sign in required ·
5 unavailable or rate limited · 6 Feishu not configured on this server ·
7 linking failed · 8 document access not authorized · 9 write refused by the
server's guards (allow-list, unregistered document, project location missing) · 1 other.`;

export interface FeishuCliDeps {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  isTTY?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  /** Wait between session reads (test seam). */
  sleep?: (ms: number) => Promise<void>;
  /** Terminal rendering of the QR code (test seam); null → URL only. */
  renderQr?: (text: string) => Promise<string | null>;
}

async function renderTerminalQr(text: string): Promise<string | null> {
  try {
    const { default: qrcode } = await import('qrcode-generator');
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createASCII(1, 2);
  } catch {
    return null;
  }
}

function exitFor(status: number, code: string | undefined): number {
  if (code === 'FEISHU_NOT_CONFIGURED') return 6;
  if (code === 'FEISHU_NOT_LINKED' || code === 'FEISHU_NOT_APP_LINK') return 3;
  if (code === 'FEISHU_NEEDS_AUTH') return 8;
  if (code === 'FEISHU_RATE_LIMITED') return 5;
  if (code === 'FEISHU_WRITE_NOT_ALLOWED' || code === 'FEISHU_PROJECT_TARGET_MISSING') return 9;
  if (code === 'FEISHU_ALREADY_LINKED') return 2;
  if (status === 401) return 4;
  if (status === 503 || code === 'FEISHU_UNAVAILABLE' || code === 'HUB_UNAVAILABLE') return 5;
  return 1;
}

function describe(status: FeishuLinkStatus): string {
  if (!status.configured && status.setupIssue === 'egress_credential_missing') return 'Feishu linking is not available: the server\'s Feishu egress credential is not configured (operator: create the design-loom-hub-egress-auth Secret; see deploy/k8s/README-next.md).\n';
  if (!status.configured) return status.canConfigure
    ? 'Feishu linking is turned off on this server (FEISHU_ONBOARD=0 on the hub; see docs/next/feishu.md).\n'
    : 'Feishu is not configured on this server.\n';
  if (!status.linked) return `Not linked. Run \`${CLI} feishu link\` to link your Feishu account.\n`;
  const lines = [
    status.method === 'qr_app'
      ? `Feishu: linked by QR (${status.tenantBrand === 'lark' ? 'Lark' : 'Feishu'}), your app ${status.appId ?? '-'}`
      : `Feishu: ${status.name ?? '-'}${status.email ? ` <${status.email}>` : ''}`,
    `Status: ${status.status === 'needs_reauth' ? `needs re-authorization (${status.reauthReason ?? 'unknown'}) — run \`${CLI} feishu link\`` : 'linked'}`,
    ...(status.method === 'qr_app' && status.name ? [`Person: ${status.name}`] : []),
    `Documents: ${status.userAuth.status === 'authorized'
      ? `authorized${status.userAuth.missingScopes.length ? ` (missing: ${status.userAuth.missingScopes.join(', ')})` : ''}`
      : status.userAuth.status === 'needs_auth'
        ? `needs a new authorization (${status.userAuth.reason ?? 'unknown'}) — run \`${CLI} feishu authorize\``
        : `not authorized — run \`${CLI} feishu authorize\``}`,
    ...(status.method === 'oauth' && status.scopes.length > 0 ? [`Permissions: ${status.scopes.join(', ')}`] : []),
  ];
  if (status.method === 'oauth' && status.methods.includes('oauth') && !status.scopes.includes('im:chat:readonly')) {
    lines.push(`To authorize group notifications, run \`${CLI} feishu link --method oauth --group-notifications\`.`);
  }
  if (status.emailMismatch) lines.push(`Warning: the Feishu email differs from your GitLab email (${status.gitlabEmail ?? '-'}). The link still works.`);
  if (status.linkedAt) lines.push(`Linked: ${status.linkedAt}`);
  return `${lines.join('\n')}\n`;
}

export async function runFeishuCli(args: string[], deps: FeishuCliDeps): Promise<number> {
  const out = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const err = deps.stderr ?? ((s: string) => void process.stderr.write(s));
  if (args.includes('--help') || args.includes('-h')) { out(`${FEISHU_CLI_HELP}\n`); return 0; }
  // `doc` has its own flags; dispatch before the link/status flag parser.
  if (args[0] === 'doc') return runDoc(args.slice(1), deps, out, err);
  if (args[0] === 'gate') return runGate(args.slice(1), deps, out, err);
  if (args[0] === 'target') return runTarget(args.slice(1), deps, out, err);
  if (args[0] === 'admin') return runAdmin(args.slice(1), deps, out, err);
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  let json = false;
  let yes = false;
  let wait = true;
  let groupNotifications = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '--no-wait') wait = false;
    else if (arg === '--relink') flags.relink = '1';
    else if (arg === '--group-notifications') groupNotifications = true;
    else if (arg === '--method' && (args[i + 1] === 'qr' || args[i + 1] === 'oauth')) flags.method = args[++i]!;
    else if (arg === '--daemon-url' && args[i + 1] && !args[i + 1]!.startsWith('--')) flags['daemon-url'] = args[++i]!;
    else if (arg.startsWith('-')) { err(`${FEISHU_CLI_HELP}\n`); return 2; }
    else positional.push(arg);
  }
  const verb = positional[0] ?? 'status';
  if (positional.length > 1 || !['status', 'link', 'unlink', 'authorize'].includes(verb) || (yes && verb !== 'unlink') || ((flags.method || flags.relink) && verb !== 'link') || (!wait && verb !== 'link' && verb !== 'authorize')) { err(`${FEISHU_CLI_HELP}\n`); return 2; }

  if (groupNotifications && (verb !== 'link' || flags.method !== 'oauth')) {
    err(`Use --group-notifications with \`${CLI} feishu link --method oauth\`.\n`);
    return 2;
  }

  const base = await deps.baseUrl(flags);
  const doFetch = deps.fetch ?? fetch;
  const call = async (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<{ ok: true; body: unknown } | { ok: false; code: number }> => {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
      });
    } catch {
      err('daemon unreachable\n');
      return { ok: false, code: 5 };
    }
    const text = await response.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (response.ok) return { ok: true, body: parsed };
    const error = parsed && typeof parsed === 'object' ? (parsed as { error?: { code?: string; message?: string } }).error : undefined;
    err(`${JSON.stringify({ error: { code: error?.code ?? `HTTP_${response.status}`, message: error?.message ?? 'request failed' } })}\n`);
    return { ok: false, code: exitFor(response.status, error?.code) };
  };

  if (verb === 'status') {
    const result = await call('GET', USER_FEISHU_PATH);
    if (!result.ok) return result.code;
    const status = pickFeishuLinkStatus(result.body);
    out(json ? `${JSON.stringify(status, null, 2)}\n` : describe(status));
    if (!status.configured) return 6;
    return status.linked ? 0 : 3;
  }

  if (verb === 'link' && flags.method !== 'oauth') {
    const begun = await call('POST', USER_FEISHU_ONBOARD_PATH, flags.relink ? { relink: true } : {});
    if (!begun.ok) return begun.code;
    let session = pickFeishuOnboardSession(begun.body);
    if (!session || !session.qrUrl) { err('the server returned no QR code\n'); return 1; }
    const qr = await (deps.renderQr ?? renderTerminalQr)(session.qrUrl);
    // With --json the QR goes to stderr so stdout stays one JSON document.
    const show = json ? err : out;
    show(`Scan with the Feishu app and approve (expires ${session.expiresAt}). Show it to no one else.\n\n${qr ? `${qr}\n` : ''}  ${session.qrUrl}\n\n`);
    if (!wait) {
      if (json) out(`${JSON.stringify(session, null, 2)}\n`);
      return 0;
    }
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    while (session.status === 'pending' || session.status === 'storing') {
      await sleep(Math.max(1, session.intervalSec) * 1000);
      const read = await call('GET', `${USER_FEISHU_ONBOARD_PATH}/${session.id}`);
      if (!read.ok) return read.code;
      const next: FeishuOnboardSession | null = pickFeishuOnboardSession(read.body);
      if (!next) { err('the server returned no session\n'); return 1; }
      session = next;
    }
    if (json) out(`${JSON.stringify(session, null, 2)}\n`);
    if (session.status === 'completed') {
      if (!json) out(`Feishu account linked. Run \`${CLI} feishu authorize\` to allow access to your requirement documents.\n`);
      return 0;
    }
    if (session.status === 'failed') {
      err(session.error === 'linked_elsewhere'
        ? 'This Feishu account is already linked to another Design Loom user.\n'
        : session.error === 'denied' ? 'You declined in Feishu. Nothing was linked.\n' : 'Linking failed. Try again.\n');
      return 7;
    }
    err(`The QR code ${session.status === 'expired' ? 'expired' : 'was cancelled'}. Run \`${CLI} feishu link\` again.\n`);
    return 3;
  }

  if (verb === 'authorize') {
    const begun = await call('POST', USER_FEISHU_AUTHORIZE_PATH);
    if (!begun.ok) return begun.code;
    let session = pickFeishuAuthorizeSession(begun.body);
    if (!session || !session.qrUrl) { err('the server returned no QR code\n'); return 1; }
    const qr = await (deps.renderQr ?? renderTerminalQr)(session.qrUrl);
    const show = json ? err : out;
    show(`Scan with the Feishu app as the linked person and approve document access (expires ${session.expiresAt}).\n\n${qr ? `${qr}\n` : ''}  ${session.qrUrl}\n\n`);
    if (!wait) {
      if (json) out(`${JSON.stringify(session, null, 2)}\n`);
      return 0;
    }
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    while (session.status === 'pending') {
      await sleep(Math.max(1, session.intervalSec) * 1000);
      const read = await call('GET', `${USER_FEISHU_AUTHORIZE_PATH}/${session.id}`);
      if (!read.ok) return read.code;
      const next = pickFeishuAuthorizeSession(read.body);
      if (!next) { err('the server returned no session\n'); return 1; }
      session = next;
    }
    if (json) out(`${JSON.stringify(session, null, 2)}\n`);
    if (session.status === 'completed') {
      if (!json) out('Document access authorized.\n');
      return 0;
    }
    if (session.status === 'failed') {
      err(session.error === 'wrong_person'
        ? 'Someone other than the linked Feishu account scanned the code. Nothing was stored.\n'
        : session.error === 'linked_elsewhere'
          ? 'This Feishu person is already linked to another Design Loom user.\n'
          : session.error === 'denied' ? 'You declined in Feishu. Nothing was stored.\n' : 'Authorization failed. Try again.\n');
      return 7;
    }
    err(`The QR code ${session.status === 'expired' ? 'expired' : 'was cancelled'}. Run \`${CLI} feishu authorize\` again.\n`);
    return 3;
  }

  if (verb === 'link') {
    const request: FeishuLinkStartRequest = groupNotifications ? { scopeGroups: ['im'] } : {};
    const result = await call('POST', USER_FEISHU_LINK_PATH, request);
    if (!result.ok) return result.code;
    const b = (result.body ?? {}) as { authorizeUrl?: string; expiresAt?: string };
    if (json) out(`${JSON.stringify({ authorizeUrl: b.authorizeUrl ?? '', expiresAt: b.expiresAt ?? '' }, null, 2)}\n`);
    else out(`Open this URL in a browser signed in to the Design Loom web app as you (valid until ${b.expiresAt ?? 'soon'}):\n\n  ${b.authorizeUrl ?? ''}\n\nThen check with \`${CLI} feishu status\`.\n`);
    return 0;
  }

  // unlink
  if (!yes) {
    const tty = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const plan = 'This deletes your stored Feishu authorization. Design Loom will no longer act in Feishu as you.';
    if (!tty || !deps.confirm) {
      err(`${plan}\nRe-run with --yes to unlink.\n`);
      return 2;
    }
    if (!(await deps.confirm(`${plan} Unlink? [y/N] `))) { err('cancelled\n'); return 2; }
  }
  const result = await call('DELETE', USER_FEISHU_PATH);
  if (!result.ok) return result.code;
  const status = pickFeishuLinkStatus(result.body);
  out(json ? `${JSON.stringify(status, null, 2)}\n` : 'Feishu account unlinked. You can also remove the app in your Feishu account settings.\n');
  return 0;
}

// ---- od feishu doc <op> ------------------------------------------------------------------

const DOC_FLAGS: Record<string, string> = {
  '--doc': 'doc', '--space': 'spaceId', '--parent': 'parentNodeToken', '--title': 'title', '--page-token': 'pageToken',
  '--block': 'blockId', '--text': 'text', '--state': 'state', '--version': 'version', '--confirm-url': 'confirmUrl',
  '--comment': 'commentId', '--write-id': 'writeId', '--locked-line': 'lockedLine',
  '--markdown-file': 'markdownFile', '--daemon-url': 'daemon-url', '--project': 'project', '--req': 'req',
};

async function readInput(path: string): Promise<string> {
  if (path === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }
  return readFile(path, 'utf8');
}

async function runDoc(args: string[], deps: FeishuCliDeps, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const op = args[0];
  if (op === undefined) {
    err(`${FEISHU_CLI_HELP}\n`);
    return 2;
  }
  if (!isFeishuDocOp(op)) {
    err(`unknown document operation; one of: ${FEISHU_DOC_OPS.join(', ')}\n`);
    return 2;
  }
  const values: Record<string, string> = {};
  let json = false;
  let includeSolved = false;
  let unresolve = false;
  let dryRun = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--include-solved') includeSolved = true;
    else if (arg === '--unresolve') unresolve = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (DOC_FLAGS[arg] && args[i + 1] !== undefined) values[DOC_FLAGS[arg]!] = args[++i]!;
    else { err(`unknown flag ${arg}\n`); return 2; }
  }
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key === 'markdownFile' || key === 'daemon-url') continue;
    body[key] = key === 'version' ? Number(value) : value;
  }
  if (includeSolved) body.includeSolved = true;
  if (op === 'comment-resolve') body.solved = !unresolve;
  if (dryRun) body.dryRun = true;
  try {
    if (values.markdownFile) body.markdown = await readInput(values.markdownFile);
  } catch {
    err('could not read --markdown-file\n');
    return 2;
  }
  if (op === 'write' && typeof body.markdown !== 'string') { err('write needs --markdown-file <path|->\n'); return 2; }
  const res = await jsonRequest(deps, values['daemon-url'], 'POST', `${USER_FEISHU_DOCS_PATH}/${op}`, body, err);
  if (!res.ok) return res.code;
  const parsed = res.body;
  if (op === 'read' && !json) {
    const markdown = (parsed as { markdown?: unknown } | null)?.markdown;
    out(`${typeof markdown === 'string' ? markdown : ''}\n`);
    return 0;
  }
  out(`${JSON.stringify(parsed, null, 2)}\n`);
  return 0;
}

/** One daemon JSON call with the CLI's error contract; prints the error JSON to stderr. */
async function jsonRequest(deps: FeishuCliDeps, daemonUrl: string | undefined, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload: unknown, err: (s: string) => void): Promise<{ ok: true; body: unknown } | { ok: false; code: number }> {
  const base = await deps.baseUrl(daemonUrl ? { 'daemon-url': daemonUrl } : {});
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${base}${path}`, {
      method,
      headers: payload === undefined ? {} : { 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      redirect: 'error',
    });
  } catch {
    err('daemon unreachable\n');
    return { ok: false, code: 5 };
  }
  const text = await response.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!response.ok) {
    const error = parsed && typeof parsed === 'object' ? (parsed as { error?: { code?: string; message?: string; details?: unknown } }).error : undefined;
    err(`${JSON.stringify({ error: { code: error?.code ?? `HTTP_${response.status}`, message: error?.message ?? 'request failed', ...(error?.details ? { details: error.details } : {}) } })}\n`);
    if (error?.code === 'FEISHU_PROJECT_TARGET_MISSING') err(`This project has no Feishu location yet. Set one: ${CLI} feishu target <projectId> --space <id> --parent <node>\n`);
    return { ok: false, code: exitFor(response.status, error?.code) };
  }
  return { ok: true, body: parsed };
}

function simpleFlags(args: string[], allowed: Record<string, string>): { values: Record<string, string>; json: boolean; positional: string[] } | null {
  const values: Record<string, string> = {};
  const positional: string[] = [];
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (allowed[arg] && args[i + 1] !== undefined) values[allowed[arg]!] = args[++i]!;
    else if (arg.startsWith('-')) return null;
    else positional.push(arg);
  }
  return { values, json, positional };
}

async function runTarget(args: string[], deps: FeishuCliDeps, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = simpleFlags(args, { '--space': 'spaceId', '--parent': 'parentNodeToken', '--daemon-url': 'daemon-url' });
  if (!parsed || parsed.positional.length !== 1 || Boolean(parsed.values.spaceId) !== Boolean(parsed.values.parentNodeToken)) {
    err(`${FEISHU_CLI_HELP}\n`);
    return 2;
  }
  const setting = Boolean(parsed.values.spaceId);
  const res = await jsonRequest(deps, parsed.values['daemon-url'], setting ? 'PUT' : 'GET', projectFeishuTargetPath(parsed.positional[0]!), setting ? { spaceId: parsed.values.spaceId, parentNodeToken: parsed.values.parentNodeToken } : undefined, err);
  if (!res.ok) return res.code;
  const b = res.body as FeishuProjectTargetResponse | null;
  if (parsed.json) out(`${JSON.stringify(res.body, null, 2)}\n`);
  else out(b?.target ? `Feishu location: space ${b.target.spaceName || b.target.spaceId}, under node ${b.target.folderLabel || b.target.parentNodeToken}\n` : `No Feishu location set. Set one with --space <id> --parent <node>.\n`);
  return b?.target ? 0 : 3;
}

async function runAdmin(args: string[], deps: FeishuCliDeps, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = simpleFlags(args, { '--space': 'spaceId', '--parent': 'parentNodeToken', '--daemon-url': 'daemon-url' });
  const [noun, verb = 'list', ...rest] = parsed?.positional ?? [];
  if (!parsed || noun !== 'allowlist' || rest.length || !['list', 'add', 'remove'].includes(verb) || (verb !== 'list' && !parsed.values.spaceId)) {
    err(`${FEISHU_CLI_HELP}\n`);
    return 2;
  }
  const payload = verb === 'list' ? undefined : { spaceId: parsed.values.spaceId, ...(parsed.values.parentNodeToken ? { parentNodeToken: parsed.values.parentNodeToken } : {}) };
  const res = await jsonRequest(deps, parsed.values['daemon-url'], verb === 'list' ? 'GET' : verb === 'add' ? 'POST' : 'DELETE', ADMIN_FEISHU_WRITE_ALLOWLIST_PATH, payload, err);
  if (!res.ok) return res.code;
  const b = res.body as { entries?: Array<{ spaceId: string; parentNodeToken: string | null; source: string }>; dryRunForced?: boolean } | null;
  if (parsed.json) {
    out(`${JSON.stringify(res.body, null, 2)}\n`);
    return 0;
  }
  const entries = b?.entries ?? [];
  out(entries.length === 0
    ? 'The write allow-list is empty: every Feishu write is refused.\n'
    : `${entries.map((e) => `${e.spaceId}${e.parentNodeToken ? ` under ${e.parentNodeToken}` : ' (whole space)'}${e.source === 'config' ? ' [config]' : ''}`).join('\n')}\n`);
  if (b?.dryRunForced) out('All writes are dry runs on this server (FEISHU_WRITE_DRY_RUN).\n');
  return 0;
}

async function runGate(args: string[], deps: FeishuCliDeps, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const parsed = simpleFlags(args, { '--op': 'op', '--daemon-url': 'daemon-url' });
  if (!parsed || parsed.positional.length > 0) {
    err(`${FEISHU_CLI_HELP}\n`);
    return 2;
  }
  const op = parsed.values.op;
  if (op !== undefined && !isFeishuGateOperation(op)) {
    err(`unknown gate operation; one of: ${FEISHU_GATE_OPERATIONS.join(', ')}\n`);
    return 2;
  }
  const path = op ? `${USER_FEISHU_GATE_PATH}?op=${encodeURIComponent(op)}` : USER_FEISHU_GATE_PATH;
  const res = await jsonRequest(deps, parsed.values['daemon-url'], 'GET', path, undefined, err);
  if (!res.ok) return res.code;
  const gate = res.body as FeishuGateStatus;
  if (parsed.json) {
    out(`${JSON.stringify(gate, null, 2)}\n`);
  } else if (gate.allowed) {
    out(`Feishu access allowed (${gate.operation ?? op ?? 'write'}).\n`);
  } else {
    const missing = gate.missingScopes?.length ? ` (missing scopes: ${gate.missingScopes.join(', ')})` : '';
    out(`Feishu access blocked (${gate.code ?? 'DENIED'}${gate.reason ? `: ${gate.reason}` : ''})${missing}.\n`);
  }
  if (gate.allowed) return 0;
  if (gate.code === 'NOT_AVAILABLE_IN_LOCAL_MODE') return 1;
  return exitFor(409, gate.code);
}
