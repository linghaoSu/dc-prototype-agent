import {
  RUN_PREFERENCES_EFFECTIVE_PATH,
  RUN_PREFERENCES_PATH,
  type EffectiveRunPreferencesResponse,
  type RunPreferences,
  type RunPreferencesResponse,
} from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const PREFS_CLI_HELP = `Usage:
  ${CLI} prefs get --scope <project:<id>|workspace:<id>|system> [--json]
  ${CLI} prefs get --effective [--project <id>] [--agent <runner>] [--json]
  ${CLI} prefs set --scope <scope> [--runner <id>] [--agent <runner> [--model <m>] [--reasoning <effort>]] [--json]
  ${CLI} prefs set --scope <scope> --clear [--json]

  Every form also takes --workspace <id> --workspace-member <id>: the team
  workspace a team project lives in (without them a multi-user daemon
  answers from your personal workspace).

Run preferences say which runner a run uses and, per runner, its model and
reasoning effort. Each field resolves on its own along

  explicit (request) > project > workspace > personal > system

An empty value ("") clears that field at this scope so it inherits from the
next one. When a Copilot / custom-provider credential routes the runner, its
model mapping decides the model; the preference only supplies reasoning.

Project / workspace need GitLab Developer+ there (the credential-binding rule);
system needs an OD_ADMIN_USERS administrator. Personal defaults stay in
\`${CLI} settings\` (multi-user) / \`${CLI} config\` (single-user).

Options:
  --daemon-url <url>   daemon HTTP base.
  --workspace <id> --workspace-member <id>
                       workspace context of the request (both or neither).
  --json               Emit raw JSON.`;

const STRING_FLAGS = ['daemon-url', 'scope', 'project', 'agent', 'runner', 'model', 'reasoning', 'workspace', 'workspace-member'];

type Out = (text: string) => void;

export async function runPrefsCli(args: string[], deps: {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  fetch?: typeof fetch;
  stdout?: Out;
  stderr?: Out;
}): Promise<number> {
  const out = deps.stdout ?? ((s) => process.stdout.write(s));
  const err = deps.stderr ?? ((s) => process.stderr.write(s));
  const usage = (): number => { err(PREFS_CLI_HELP + '\n'); return 2; };
  if (args.includes('--help') || args.includes('-h')) { out(PREFS_CLI_HELP + '\n'); return 0; }
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  let json = false;
  let effective = false;
  let clear = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--effective') effective = true;
    else if (arg === '--clear') clear = true;
    else if (arg.startsWith('--') && STRING_FLAGS.includes(arg.slice(2)) && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) flags[arg.slice(2)] = args[++i]!;
    else if (arg.startsWith('-')) return usage();
    else positional.push(arg);
  }
  const command = positional[0];
  if (positional.length !== 1 || (command !== 'get' && command !== 'set')) return usage();
  if (command === 'get' && !effective && !flags.scope) return usage();
  if (command === 'get' && effective && flags.scope) return usage();
  if (command === 'set' && (!flags.scope || effective)) return usage();
  const fieldFlags = ['runner', 'model', 'reasoning'].filter((f) => flags[f] !== undefined);
  if (command === 'set' && !clear && fieldFlags.length === 0) return usage();
  if (command === 'set' && clear && fieldFlags.length > 0) return usage();
  if ((flags.workspace === undefined) !== (flags['workspace-member'] === undefined)) {
    err('--workspace and --workspace-member go together\n');
    return 2;
  }
  const workspaceHeaders: Record<string, string> = flags.workspace
    ? { 'x-od-workspace-id': flags.workspace, 'x-od-workspace-member-id': flags['workspace-member']! }
    : {};
  if (command === 'set' && (flags.model !== undefined || flags.reasoning !== undefined) && !flags.agent) {
    err('--model / --reasoning need --agent <runner>\n');
    return 2;
  }

  const base = await deps.baseUrl(flags);
  const doFetch = deps.fetch ?? fetch;
  const call = async <T>(method: 'GET' | 'PUT', path: string, body?: unknown): Promise<{ ok: true; body: T } | { ok: false }> => {
    const response = await doFetch(base + path, {
      method,
      headers: { ...workspaceHeaders, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
    });
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok) { err(JSON.stringify(parsed) + '\n'); return { ok: false }; }
    return { ok: true, body: parsed as T };
  };

  if (command === 'get' && effective) {
    const params = new URLSearchParams();
    if (flags.project) params.set('projectId', flags.project);
    if (flags.agent) params.set('agent', flags.agent);
    const result = await call<EffectiveRunPreferencesResponse>('GET', RUN_PREFERENCES_EFFECTIVE_PATH + (params.size ? `?${params}` : ''));
    if (!result.ok) return 1;
    if (json) { out(JSON.stringify(result.body, null, 2) + '\n'); return 0; }
    const e = result.body;
    const line = (name: string, f: { value: string | null; source: string }) => `${name}\t${f.value ?? '-'}\t(${f.source})\n`;
    out(line('runner', e.runner) + line('model', e.model) + line('reasoning', e.reasoningEffort));
    if (e.providerRoute) out(`model is decided by the mapping of ${e.providerRoute.credentialName} (${e.providerRoute.layer})\n`);
    return 0;
  }

  const scopePath = `${RUN_PREFERENCES_PATH}?scope=${encodeURIComponent(flags.scope!)}`;
  const current = await call<RunPreferencesResponse>('GET', scopePath);
  if (!current.ok) return 1;
  if (command === 'get') {
    if (json) { out(JSON.stringify(current.body, null, 2) + '\n'); return 0; }
    out(formatLayer(current.body));
    return 0;
  }
  if (!current.body.canEdit) {
    err(`you cannot change run preferences at ${flags.scope}\n`);
    return 3;
  }
  const next: RunPreferences = clear ? {} : structuredClone(current.body.preferences);
  if (flags.runner !== undefined) next.runner = flags.runner || null;
  if (flags.agent && (flags.model !== undefined || flags.reasoning !== undefined)) {
    const agents = { ...(next.agents ?? {}) };
    const entry = { ...(agents[flags.agent] ?? {}) };
    if (flags.model !== undefined) entry.model = flags.model || null;
    if (flags.reasoning !== undefined) entry.reasoningEffort = flags.reasoning || null;
    agents[flags.agent] = entry;
    next.agents = agents;
  }
  const written = await call<RunPreferencesResponse>('PUT', RUN_PREFERENCES_PATH, { scope: flags.scope, preferences: next });
  if (!written.ok) return 1;
  out(json ? JSON.stringify(written.body, null, 2) + '\n' : formatLayer(written.body));
  return 0;
}

function formatLayer(layer: RunPreferencesResponse): string {
  const lines = [`${layer.scope}\trunner\t${layer.preferences.runner ?? '(inherit)'}`];
  for (const [agent, entry] of Object.entries(layer.preferences.agents ?? {})) {
    lines.push(`${layer.scope}\t${agent}\tmodel=${entry.model ?? '(inherit)'}\treasoning=${entry.reasoningEffort ?? '(inherit)'}`);
  }
  if (!layer.canEdit) lines.push('(read-only for you)');
  return lines.join('\n') + '\n';
}
