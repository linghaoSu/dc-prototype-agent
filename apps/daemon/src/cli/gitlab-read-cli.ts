// #27 G3 — `od gitlab config show|set|clear`: where a single-user Design Loom
// gets the GitLab token for agent reads (spec §4). Same `/api/gitlab/read-config`
// route as Settings → Integrations → GitLab. Only the CHOICE of source is
// stored (your `glab` login or your git credential helper, for one instance);
// there is deliberately no flag that takes a token. A team (multi-user) Design
// Loom reads with each user's own sign-in and answers 409 → exit 6.

import { GITLAB_READ_PATHS, GITLAB_READ_SOURCES, type GitLabReadCheckResponse, type GitLabReadConfigResponse } from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

import type { GitLabCliDeps } from './gitlab.js';

const CLI = DESIGN_LOOM_PRODUCT.cliName;

export const GITLAB_CONFIG_CLI_HELP = `Usage:
  ${CLI} gitlab config show [--check]                                 [--json]
  ${CLI} gitlab config set --url <gitlab-url> --source glab|git-credential  [--json]
  ${CLI} gitlab config clear                                          [--json]

Single-user Design Loom only. Agents read GitLab with YOUR login from one of
your own tools, asked on every read and never stored:
  glab             the token of \`glab auth login\` for that host
  git-credential   your git credential helper (\`git credential fill\`)
--check asks the daemon to try that login against GitLab once.
Agents run as you on this machine, so this is a convenience,
not a permission boundary: they could ask your tools for the token themselves.
Exit codes: 0 ok, 2 usage, 6 not available on this Design Loom (a team server
reads GitLab with each user's own sign-in) or --check found no working login,
1 anything else.`;

class UsageError extends Error {}

function parse(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (name === 'json') flags.json = '1';
    else if (name === 'check') flags.check = '1';
    else if ((name === 'url' || name === 'source' || name === 'daemon-url') && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) flags[name] = args[++i]!;
    else throw new UsageError(`unknown or incomplete option ${arg}`);
  }
  return { positional, flags };
}

export async function runGitLabConfigCli(args: string[], deps: GitLabCliDeps): Promise<number> {
  const out = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const err = deps.stderr ?? ((s: string) => process.stderr.write(s));
  // `od gitlab --help` is answered by the parent dispatcher before this module
  // runs, so `od gitlab config help` is the way to this text.
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    out(`${GITLAB_CONFIG_CLI_HELP}\n`);
    return 0;
  }
  let request: { method: 'GET' | 'PUT'; body?: Record<string, unknown> };
  let json = false;
  let flags: Record<string, string>;
  try {
    const parsed = parse(args);
    flags = parsed.flags;
    json = flags.json === '1';
    const [verb, ...rest] = parsed.positional;
    if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
    if (flags.check && verb !== 'show') throw new UsageError('--check applies to show only');
    if (verb === 'show') {
      if (flags.url || flags.source) throw new UsageError('show takes no --url / --source');
      request = { method: 'GET' };
    } else if (verb === 'clear') {
      if (flags.url || flags.source) throw new UsageError('clear takes no --url / --source');
      request = { method: 'PUT', body: { clear: true } };
    } else if (verb === 'set') {
      if (!flags.url || !flags.source) throw new UsageError(`usage: ${CLI} gitlab config set --url <gitlab-url> --source glab|git-credential`);
      if (!(GITLAB_READ_SOURCES as readonly string[]).includes(flags.source)) throw new UsageError('--source must be glab or git-credential');
      request = { method: 'PUT', body: { url: flags.url, source: flags.source } };
    } else {
      throw new UsageError(verb ? `unknown config verb "${verb}"` : 'missing config verb');
    }
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${e.message}\n\n${GITLAB_CONFIG_CLI_HELP}\n`);
    return 2;
  }

  const doFetch = deps.fetch ?? fetch;
  let response: Response;
  try {
    const base = await deps.baseUrl(flags);
    response = await doFetch(`${base}${GITLAB_READ_PATHS.config}`, {
      method: request.method,
      headers: { accept: 'application/json', ...(request.body ? { 'content-type': 'application/json' } : {}) },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      redirect: 'error',
    });
  } catch {
    err(`${CLI} gitlab config: request failed; check the daemon.\n`);
    return 1;
  }
  let payload: unknown = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
    const code = typeof error?.code === 'string' ? error.code : `HTTP_${response.status}`;
    if (json) out(`${JSON.stringify(payload ?? { error: { code } }, null, 2)}\n`);
    err(`${CLI} gitlab config: ${error?.message ?? `request failed (${response.status})`} (${code})\n`);
    if (code === 'GITLAB_READ_CONFIG_LOCAL_ONLY' || code === 'GITLAB_READ_DISABLED') return 6;
    if (code === 'BAD_REQUEST') return 2;
    return 1;
  }
  const body = payload as GitLabReadConfigResponse;
  let check: GitLabReadCheckResponse | null = null;
  if (flags.check === '1') {
    try {
      const probe = await doFetch(`${await deps.baseUrl(flags)}${GITLAB_READ_PATHS.configCheck}`, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}', redirect: 'error' });
      check = (await probe.json()) as GitLabReadCheckResponse;
      if (!probe.ok || typeof check?.ok !== 'boolean') throw new Error('bad check response');
    } catch {
      err(`${CLI} gitlab config: the login check could not run; check the daemon.\n`);
      return 1;
    }
  }
  if (json) out(`${JSON.stringify(check ? { ...body, check } : body, null, 2)}\n`);
  else {
    if (body.config) out(`GitLab reads: ${body.config.url} via ${body.config.source === 'glab' ? 'glab' : 'your git credential helper'}\n`);
    else out(`GitLab reads are not set up. Run: ${CLI} gitlab config set --url <gitlab-url> --source glab|git-credential\n`);
    if (check?.ok) out(`Sign-in works: GitLab accepted the login for ${check.host ?? 'the instance'}.\n`);
  }
  if (check && !check.ok) {
    err(`${CLI} gitlab config: login check failed: ${check.message ?? 'no working login'} (${check.code ?? 'UNKNOWN'})\n`);
    return 6;
  }
  return 0;
}
