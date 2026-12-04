import { USAGE_BUCKETS, USAGE_GROUPS, USAGE_PATH, USAGE_RUNS_PATH, USAGE_SUMMARY_PATH, UsagePriceQuoteInputSchema, usageWorkspaceBudgetPath, type UsageAmount, type UsageWorkspaceBudget, type UsageResponse, type UsageRunsResponse, type UsageSummaryResponse } from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

export const USAGE_CLI_HELP = `Usage:
  ${DESIGN_LOOM_PRODUCT.cliName} usage [--json] [--daemon-url <url>]
  ${DESIGN_LOOM_PRODUCT.cliName} usage --project <id> [--workspace <id> --workspace-member <id>] [--json]
  ${DESIGN_LOOM_PRODUCT.cliName} usage budget <USD|off> [--json]
  ${DESIGN_LOOM_PRODUCT.cliName} usage price --input-file <JSON> [--json]
  ${DESIGN_LOOM_PRODUCT.cliName} usage summary [--group credential|user|project|workspace|agent] [--from 24h] [--to <time>]
                 [--bucket day|hour] [--project <id> | --workspace <id>] [--all] [--json]
  ${DESIGN_LOOM_PRODUCT.cliName} usage runs [--project <id> | --workspace <id>] [--credential <id>] [--agent <id>]
                 [--user <id>] [--from 7d] [--to <time>] [--limit 50] [--cursor <c>] [--all] [--json]
  ${DESIGN_LOOM_PRODUCT.cliName} usage workspace-budget <workspaceId> [<tokens>|off] [--json]

Reads your provider-reported usage through the same daemon API as account settings.
Project totals require current GitLab team permission. Budgets are advisory;
missing cost evidence stays unknown. Operator price quotes are estimates, not bills.

summary / runs attribute Run tokens and request counts to the routed credential
(\`personal\` = your own keys), user, project, workspace or agent. Times are epoch
ms, ISO-8601 or a lookback such as 30m / 24h / 7d; buckets are UTC. Without a
filter you see your own Runs; --project / --workspace show every member's Runs
there and need current membership; --all is for OD_ADMIN_USERS administrators.

workspace-budget reads a workspace's daily token budget (UTC day); with a value
it sets it (administrators only). Once a workspace reaches it, new Runs there
are refused with USAGE_BUDGET_EXCEEDED until the next UTC day.`;

const ATTRIBUTION_FLAGS = ['group', 'from', 'to', 'bucket', 'credential', 'agent', 'user', 'limit', 'cursor'];

export async function runUsageCli(args: string[], deps: {
  baseUrl: (flags: Record<string, string>) => Promise<string>;
  readFile: (path: string) => Promise<string>;
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}): Promise<number> {
  const out = deps.stdout ?? (s => process.stdout.write(s));
  const err = deps.stderr ?? (s => process.stderr.write(s));
  if (args.includes('--help') || args.includes('-h')) { out(USAGE_CLI_HELP + '\n'); return 0; }
  const flags: Record<string, string> = {}; const positional: string[] = []; let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--all') flags.all = '1';
    else if ([...['--daemon-url', '--project', '--workspace', '--workspace-member', '--input-file'], ...ATTRIBUTION_FLAGS.map(flag => `--${flag}`)].includes(arg) && args[i + 1] && !args[i + 1]!.startsWith('--')) flags[arg.slice(2)] = args[++i]!;
    else if (arg.startsWith('-')) { err(USAGE_CLI_HELP + '\n'); return 2; }
    else positional.push(arg);
  }
  const command = positional[0] ?? 'show';
  if (command === 'summary' || command === 'runs') return attribution(command, positional, flags, json, deps, out, err);
  if (command === 'workspace-budget') return workspaceBudget(positional, flags, json, deps, out, err);
  if (flags.all || ATTRIBUTION_FLAGS.some(flag => flags[flag] !== undefined)) { err(USAGE_CLI_HELP + '\n'); return 2; }
  if (command === 'show' && positional.length > 1 || command === 'budget' && positional.length !== 2 || command === 'price' && (positional.length !== 1 || !flags['input-file']) || !['show', 'budget', 'price'].includes(command)
    || Boolean(flags.workspace) !== Boolean(flags['workspace-member']) || command !== 'show' && Boolean(flags.project)) { err(USAGE_CLI_HELP + '\n'); return 2; }
  let payload: unknown;
  try {
    if (command === 'budget') {
      const value = positional[1] === 'off' ? null : Number(positional[1]);
      if (value !== null && (!Number.isFinite(value) || value < 0)) { err('Budget must be a non-negative USD amount or off.\n'); return 2; }
      payload = { monthlyLimitUsd: value };
    } else if (command === 'price') {
      const input = UsagePriceQuoteInputSchema.safeParse(JSON.parse(await deps.readFile(flags['input-file']!)));
      if (!input.success) { err('Invalid price quote JSON.\n'); return 2; } payload = input.data;
    }
    const base = await deps.baseUrl(flags);
    const params = new URLSearchParams();
    if (flags.project) { params.set('scope', 'project'); params.set('projectId', flags.project); }
    const headers: Record<string, string> = {};
    if (flags.workspace) { headers['x-od-workspace-id'] = flags.workspace; headers['x-od-workspace-member-id'] = flags['workspace-member']!; }
    if (payload) headers['content-type'] = 'application/json';
    const path = USAGE_PATH + (command === 'budget' ? '/budget' : command === 'price' ? '/prices' : params.size ? `?${params}` : '');
    const response = await (deps.fetch ?? fetch)(base + path, { method: payload ? 'PUT' : 'GET', headers, ...(payload ? { body: JSON.stringify(payload) } : {}), redirect: 'error' });
    const body: unknown = await response.json();
    if (!response.ok) { err(JSON.stringify(body) + '\n'); return 1; }
    if (json || command !== 'show') out(JSON.stringify(body, null, 2) + '\n');
    else {
      const usage = body as UsageResponse;
      const amount = (v: UsageAmount) => v.value === null ? 'unknown' : `${v.value}${v.availability === 'partial' ? ' (partial)' : ''}`;
      out(`Usage: ${usage.scope}, ${usage.attempts.length} attempt(s)\nTokens: ${amount(usage.totals.tokens.total)}\nReported cost USD: ${amount(usage.totals.cost)}\nEstimated cost USD: ${amount(usage.totals.estimatedCost)}\n`);
      if (usage.budget) out(`Advisory monthly budget: ${usage.budget.monthlyLimitUsd ?? 'off'} USD (${usage.budget.status}; ${usage.budget.unknownCostAttempts} unknown cost attempts)\nKnown spend USD: ${usage.budget.knownSpendUsd ?? 'unknown'}\n`);
    }
    return 0;
  } catch { err('Usage request failed; check the daemon, sign-in, and input file.\n'); return 1; }
}

async function attribution(command: 'summary' | 'runs', positional: string[], flags: Record<string, string>, json: boolean,
  deps: Parameters<typeof runUsageCli>[1], out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const allowed = command === 'summary' ? ['group', 'from', 'to', 'bucket'] : ['from', 'to', 'credential', 'agent', 'user', 'limit', 'cursor'];
  if (positional.length !== 1 || flags['input-file'] || ATTRIBUTION_FLAGS.some(flag => flags[flag] !== undefined && !allowed.includes(flag))
    || flags.project && flags.workspace
    || flags.group && !(USAGE_GROUPS as readonly string[]).includes(flags.group) || flags.bucket && !(USAGE_BUCKETS as readonly string[]).includes(flags.bucket)) {
    err(USAGE_CLI_HELP + '\n'); return 2;
  }
  const params = new URLSearchParams();
  const query: Record<string, string | undefined> = { group: flags.group, bucket: flags.bucket, from: flags.from, to: flags.to, projectId: flags.project, workspaceId: flags.workspace,
    credentialId: flags.credential, agent: flags.agent, userId: flags.user, limit: flags.limit, cursor: flags.cursor, scope: flags.all ? 'all' : undefined };
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, value);
  const headers: Record<string, string> = {};
  if (flags.workspace && flags['workspace-member']) { headers['x-od-workspace-id'] = flags.workspace; headers['x-od-workspace-member-id'] = flags['workspace-member']; }
  try {
    const base = await deps.baseUrl(flags);
    const path = (command === 'summary' ? USAGE_SUMMARY_PATH : USAGE_RUNS_PATH) + (params.size ? `?${params}` : '');
    const response = await (deps.fetch ?? fetch)(base + path, { headers, redirect: 'error' });
    const body: unknown = await response.json();
    if (!response.ok) { err(JSON.stringify(body) + '\n'); return 1; }
    if (json) { out(JSON.stringify(body, null, 2) + '\n'); return 0; }
    const num = (value: number | null) => value === null ? '-' : value.toLocaleString('en-US');
    const iso = (value: number) => new Date(value).toISOString().replace('.000Z', 'Z');
    if (command === 'summary') {
      const summary = body as UsageSummaryResponse;
      out(`Usage by ${summary.group} (${summary.scope}), ${iso(summary.from)} → ${iso(summary.to)}\n`);
      out(`Total: ${num(summary.totals.totalTokens)} tokens, ${summary.totals.runs} run(s), ${summary.totals.requests} request(s), ${summary.totals.unknownAttempts} attempt(s) without usage\n`);
      for (const row of summary.groups) out(`  ${(row.key ?? '(none)').padEnd(36)} ${num(row.totals.totalTokens).padStart(14)} tokens  ${String(row.totals.runs).padStart(5)} runs  ${String(row.totals.requests).padStart(6)} requests\n`);
    } else {
      const page = body as UsageRunsResponse;
      for (const item of page.items) out(`${iso(item.startedAt)}  ${item.runId}#${item.attempt}  ${item.agentId ?? '-'}  ${item.model ?? '-'}  ${item.credentialId ?? '-'}  ${num(item.totalTokens)} tokens  ${item.source}  ${item.endStatus ?? 'active'}\n`);
      if (!page.items.length) out('No runs in this window.\n');
      if (page.nextCursor) out(`More: --cursor ${page.nextCursor}\n`);
    }
    return 0;
  } catch { err('Usage request failed; check the daemon and sign-in.\n'); return 1; }
}

async function workspaceBudget(positional: string[], flags: Record<string, string>, json: boolean,
  deps: Parameters<typeof runUsageCli>[1], out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const [, workspaceId, value] = positional;
  const extra = Object.keys(flags).filter(flag => flag !== 'daemon-url');
  if (!workspaceId || positional.length > 3 || extra.length) { err(USAGE_CLI_HELP + '\n'); return 2; }
  let payload: { dailyTokenLimit: number | null } | null = null;
  if (value !== undefined) {
    const limit = value === 'off' ? null : Number(value);
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0)) { err('Budget must be a whole non-negative token count or off.\n'); return 2; }
    payload = { dailyTokenLimit: limit };
  }
  try {
    const base = await deps.baseUrl(flags);
    const response = await (deps.fetch ?? fetch)(base + usageWorkspaceBudgetPath(workspaceId), {
      method: payload ? 'PUT' : 'GET', redirect: 'error',
      ...(payload ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) } : {}),
    });
    const body: unknown = await response.json();
    if (!response.ok) { err(JSON.stringify(body) + '\n'); return 1; }
    if (json) { out(JSON.stringify(body, null, 2) + '\n'); return 0; }
    const budget = body as UsageWorkspaceBudget;
    out(`Workspace ${budget.workspaceId}: ${budget.usedTokens.toLocaleString('en-US')} tokens today (UTC), daily budget ${budget.dailyTokenLimit === null ? 'off' : budget.dailyTokenLimit.toLocaleString('en-US')} — ${budget.status}\n`);
    if (!budget.canEdit && budget.adminContact) out(`Ask an administrator to change it: ${budget.adminContact}\n`);
    return 0;
  } catch { err('Usage request failed; check the daemon and sign-in.\n'); return 1; }
}
