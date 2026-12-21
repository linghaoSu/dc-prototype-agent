import { parseArgs } from 'node:util';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

const HELP = `Usage
  ${CLI} workbench fig diff --project <id> --requirement <reqId> --from <revision> --to <revision>
  ${CLI} workbench fig source --project <id> --requirement <reqId> [--source feishu|draft]
  ${CLI} workbench fig show --project <id> --requirement <reqId> [--screen <file>] [--revision <n> | --source-hash <sha256>]
  ${CLI} workbench fig save --project <id> --requirement <reqId> [--screen <file>] --request-file <path|->
    First page capture with --screen: {"action":"capture","expected":0,"screen":<FigScreen>}
    Generate with the bundled DCE6 library: {"action":"generate","expected":0,"source":"feishu"}
    Link a document block: {"action":"link","expected":1,"link":{"section":"<id>","block":{"granularity":"subheading","id":"<id>::b1"},"screen":"<screen>","node":"<id>"}}
    Omit block for a whole section. Set remove=true on the request to unlink.
    Upgrade bound layers to document.library.available: {"action":"upgrade","expected":1,"libraryRevision":"<available>"}
    Derive: {"action":"component","expected":1,"operation":"derive","id":"<layer>","name":"<variant>"}
    Reuse: {"action":"component","expected":2,"operation":"attach","id":"<layer>","masterId":"<master>"}
    OpenPencil save body: {"action":"native","expected":1,"fileBase64":"..."}
  ${CLI} workbench feature-groups list|create|replace --project <id>
  ${CLI} workbench feature-groups update|delete <groupId> --project <id>
  ${CLI} workbench checkpoints list|create --project <id> --requirement <reqId>
  ${CLI} workbench checkpoints rollback <checkpointId> --project <id> --requirement <reqId>
  ${CLI} workbench pins list --project <id> [--requirement <reqId>] [--screen <screenId>]
  ${CLI} workbench pins create --project <id>
  ${CLI} workbench pins update|reply|delete <pinId> --project <id>
  ${CLI} workbench share-links list|create --project <id>
  ${CLI} workbench share-links revoke <linkId> --project <id>
  ${CLI} workbench share-links resolve <token> [--screen <file>]
  ${CLI} workbench memory list|add --project <id>
  ${CLI} workbench memory remove <memoryId> --project <id>
  ${CLI} workbench tickets list --project <id> [--requirement <reqId>]
  ${CLI} workbench tickets create|import --project <id>
  ${CLI} workbench tickets sync <ticketId> --project <id>
  ${CLI} workbench feishu-bot get|set|notify --project <id>
  ${CLI} workbench feishu-bot history --project <id> [--limit <n>]

Options
  --request-file <path|->     Read the endpoint's JSON object from a file or stdin.
                              Required for create, replace, update, reply, add,
                              import, sync, set, notify, and rollback.
  --workspace <id>            Select a workspace with --workspace-member <id>.
  --daemon-url <url>          Override the daemon HTTP base.
  --json                      Emit the route response as compact JSON.

For a share link, set reqId and access ("team" or "public") in the request
object. Set publishPreview to true to include a public snapshot.
Set resolved to true or false in the pin update request to resolve or reopen it.
A rollback requires expectedContentSha256 from the reviewed draft status.

Exit codes
  0 success, 2 usage, 6 access refused or resource unavailable, 1 other failure.`;

const OPTIONS = {
  project: { type: 'string' },
  requirement: { type: 'string' },
  screen: { type: 'string' },
  limit: { type: 'string' },
  workspace: { type: 'string' },
  'workspace-member': { type: 'string' },
  'daemon-url': { type: 'string' },
  'request-file': { type: 'string' },
  'prompt-file': { type: 'string' },
  revision: { type: 'string' },
  'source-hash': { type: 'string' },
  source: { type: 'string' },
  from: { type: 'string' }, to: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const QUERY_FLAGS = ['requirement', 'screen', 'limit', 'revision', 'source-hash', 'source','from','to'] as const;

interface Operation {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: 'required' | 'draft-precondition';
  query?: Partial<Record<typeof QUERY_FLAGS[number], string>>;
}

const PROJECT = '/api/projects/:project';
const FEATURE_GROUPS = `${PROJECT}/feature-groups`;
const CHECKPOINTS = `${PROJECT}/requirements/:requirement/checkpoints`;
const PINS = `${PROJECT}/pins`;
const SHARE_LINKS = `${PROJECT}/share-links`;
const MEMORY = `${PROJECT}/workbench-memories`;
const TICKETS = `${PROJECT}/dev-tickets`;
const FEISHU_BOT = `${PROJECT}/feishu-bot`;

const OPERATIONS = new Map<string, Operation>([
  ['fig diff', { method: 'GET', path: `${PROJECT}/requirements/:requirement/fig/diff`, query: {from:'from',to:'to'} }],
  ['fig source', { method: 'GET', path: `${PROJECT}/requirements/:requirement/fig/source`, query: { source: 'source' } }],
  ['fig show', { method: 'GET', path: `${PROJECT}/requirements/:requirement/fig`, query: { revision: 'revision', screen: 'screen', 'source-hash': 'sourceHash' } }],
  ['fig save', { method: 'POST', path: `${PROJECT}/requirements/:requirement/fig`, query: { screen: 'screen' }, body: 'required' }],
  ['feature-groups list', { method: 'GET', path: FEATURE_GROUPS }],
  ['feature-groups create', { method: 'POST', path: FEATURE_GROUPS, body: 'required' }],
  ['feature-groups replace', { method: 'PUT', path: FEATURE_GROUPS, body: 'required' }],
  ['feature-groups update', { method: 'PATCH', path: `${FEATURE_GROUPS}/:id`, body: 'required' }],
  ['feature-groups delete', { method: 'DELETE', path: `${FEATURE_GROUPS}/:id` }],
  ['checkpoints list', { method: 'GET', path: CHECKPOINTS }],
  ['checkpoints create', { method: 'POST', path: CHECKPOINTS, body: 'required' }],
  ['checkpoints rollback', { method: 'POST', path: `${CHECKPOINTS}/:id/rollback`, body: 'draft-precondition' }],
  ['pins list', { method: 'GET', path: PINS, query: { requirement: 'reqId', screen: 'screenId' } }],
  ['pins create', { method: 'POST', path: PINS, body: 'required' }],
  ['pins update', { method: 'PATCH', path: `${PINS}/:id`, body: 'required' }],
  ['pins reply', { method: 'POST', path: `${PINS}/:id/replies`, body: 'required' }],
  ['pins delete', { method: 'DELETE', path: `${PINS}/:id` }],
  ['share-links list', { method: 'GET', path: SHARE_LINKS }],
  ['share-links create', { method: 'POST', path: SHARE_LINKS, body: 'required' }],
  ['share-links revoke', { method: 'DELETE', path: `${SHARE_LINKS}/:id` }],
  ['share-links resolve', { method: 'GET', path: '/api/share/:id', query: { screen: 'screen' } }],
  ['memory list', { method: 'GET', path: MEMORY }],
  ['memory add', { method: 'POST', path: MEMORY, body: 'required' }],
  ['memory remove', { method: 'DELETE', path: `${MEMORY}/:id` }],
  ['tickets list', { method: 'GET', path: TICKETS, query: { requirement: 'reqId' } }],
  ['tickets create', { method: 'POST', path: TICKETS, body: 'required' }],
  ['tickets import', { method: 'POST', path: `${TICKETS}/import`, body: 'required' }],
  ['tickets sync', { method: 'POST', path: `${TICKETS}/:id/sync`, body: 'required' }],
  ['feishu-bot get', { method: 'GET', path: FEISHU_BOT }],
  ['feishu-bot set', { method: 'PUT', path: FEISHU_BOT, body: 'required' }],
  ['feishu-bot notify', { method: 'POST', path: `${FEISHU_BOT}/notify`, body: 'required' }],
  ['feishu-bot history', { method: 'GET', path: `${FEISHU_BOT}/notifications`, query: { limit: 'limit' } }],
]);

export interface WorkbenchCliDeps {
  baseUrl: (flags: { 'daemon-url'?: string | undefined }) => Promise<string>;
  readRequestFile: (pathOrDash: string) => string | Promise<string>;
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function parse(args: string[]) {
  return parseArgs({ args, options: OPTIONS, allowPositionals: true });
}

export async function runWorkbenchCli(args: string[], deps: WorkbenchCliDeps): Promise<number> {
  const out = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  const err = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  const usage = (message?: string): number => {
    err(`${message ? message + '\n\n' : ''}${HELP}\n`);
    return 2;
  };
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    return usage(error instanceof Error ? error.message : undefined);
  }
  const { positionals, values } = parsed;
  if (values.help || positionals[0] === 'help') {
    out(HELP + '\n');
    return 0;
  }

  const [group, verb, id, ...extra] = positionals;
  const operation = OPERATIONS.get(`${group} ${verb}`);
  if (!operation || extra.length > 0) return usage('Choose one Workbench operation.');

  let endpoint = operation.path;
  const inputs = {
    project: values.project,
    requirement: operation.query?.requirement ? undefined : values.requirement,
    id,
  };
  for (const [name, input] of Object.entries(inputs)) {
    const marker = `:${name}`;
    if (!endpoint.includes(marker)) {
      if (input !== undefined) return usage(`This operation does not take a ${name} value.`);
      continue;
    }
    const segment = input?.trim();
    if (!segment || segment === '.' || segment === '..') return usage(`A valid ${name} value is required.`);
    endpoint = endpoint.replace(marker, encodeURIComponent(segment));
  }
  const query = new URLSearchParams();
  for (const name of QUERY_FLAGS) {
    if (name === 'requirement' && operation.path.includes(':requirement')) continue;
    const value = values[name];
    if (value === undefined) continue;
    const key = operation.query?.[name];
    if (!key) return usage(`This operation does not take --${name}.`);
    query.set(key, value);
  }

  const workspace = values.workspace?.trim();
  const member = values['workspace-member']?.trim();
  if ((values.workspace !== undefined || values['workspace-member'] !== undefined) && (!workspace || !member)) {
    return usage('Pass --workspace and --workspace-member together.');
  }
  const headers: Record<string, string> = { accept: 'application/json' };
  if (workspace && member) {
    headers['x-od-workspace-id'] = workspace;
    headers['x-od-workspace-member-id'] = member;
  }

  const requestFile = values['request-file'] ?? values['prompt-file'];
  let body: string | undefined;
  if (requestFile !== undefined) {
    if (!operation.body) return usage('This operation does not take --request-file.');
    try {
      const contents = await deps.readRequestFile(requestFile);
      const payload: unknown = JSON.parse(contents);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return usage('--request-file must contain a JSON object.');
      }
      if (operation.body === 'draft-precondition') {
        const { expectedContentSha256 } = payload as { expectedContentSha256?: unknown };
        if (expectedContentSha256 !== null
          && (typeof expectedContentSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedContentSha256))) {
          return usage('Rollback requires expectedContentSha256 (a SHA-256 or null) from the reviewed draft status.');
        }
      }
      body = contents;
    } catch {
      return usage('Could not read --request-file as JSON.');
    }
  } else if (operation.body) {
    return usage('This operation requires --request-file <path|->.');
  }
  if (body !== undefined) headers['content-type'] = 'application/json';

  const failure = (code: string, message: string, responseBody?: unknown): void => {
    if (values.json) out(JSON.stringify(responseBody ?? { error: { code, message } }) + '\n');
    else err(message + '\n');
  };

  let response: Response;
  try {
    const base = (await deps.baseUrl(values)).replace(/\/$/u, '');
    const search = query.toString();
    response = await (deps.fetch ?? fetch)(base + endpoint + (search ? `?${search}` : ''), {
      method: operation.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
    });
  } catch {
    failure('DAEMON_UNREACHABLE', 'The Workbench request could not reach the daemon.');
    return 1;
  }

  const result: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = (result as { error?: { message?: string } | string } | undefined)?.error;
    const message = typeof error === 'string' ? error : error?.message ?? `HTTP ${response.status}`;
    failure(`HTTP_${response.status}`, message, result);
    return [401, 403, 404, 410].includes(response.status) ? 6 : 1;
  }
  if (result === undefined) {
    failure('INVALID_RESPONSE', 'The daemon returned an invalid Workbench response.');
    return 1;
  }
  out(JSON.stringify(result, null, values.json ? undefined : 2) + '\n');
  return 0;
}
