// #27 G3 — the single-user read credential source (spec §4).
//
// A single-user daemon has no hub to lease a per-user GitLab token from. This
// source has the same `withGitLabToken(actor, op, fn)` shape as the hub lease
// (`GitLabReadLeaseService`), and produces the token from the user's own
// tooling on EVERY call:
//   - `glab`: `glab config get token --host <host>` (their glab login);
//   - `git-credential`: `git credential fill` (their git credential helper),
//     spawned through the project-history git seam.
// Configuration is only the choice of source plus the instance URL
// (app-config `gitlabRead`). The token is never cached, never logged and never
// written; it exists only for the duration of `fn`. A token GitLab rejects is
// not retried: the user has to sign in again in their own tool.

import { execFile } from 'node:child_process';

import type { GitLabReadLocalConfig } from '@open-design/contracts';

import { gitCredentialFill, resolveGitBin, scrubCredential } from '../../project-history/git.js';
import { GitLabTokenRejected, type GitLabLease, type GitLabReadLeaseOp, type GitLabReadLeaseService, type RetrySignal } from '../token-lease.js';
import type { RunActor } from '../../../auth/principal.js';
import { AgentGitLabReadError } from './index.js';

export interface LocalGitLabReadCredentialDeps {
  /** The saved source choice (app-config `gitlabRead`), read per call; null = not configured. */
  config: () => GitLabReadLocalConfig | null;
  /** PATH / HOME for the child; defaults to the daemon's. Read per call. */
  env?: () => NodeJS.ProcessEnv;
  gitBin?: () => Promise<string>;
  timeoutMs?: number;
  now?: () => number;
}

export interface LocalGitLabReadCredentialSource extends GitLabReadLeaseService {
  configured(): GitLabReadLocalConfig | null;
}

const LEASE_TTL_MS = 60_000;
/** Env names glab needs to find its config / keyring; nothing else is passed. */
const GLAB_ENV_NAMES = ['PATH', 'HOME', 'USER', 'LOGNAME', 'XDG_CONFIG_HOME', 'GLAB_CONFIG_DIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SystemRoot', 'DBUS_SESSION_BUS_ADDRESS'];

function notConfigured(message: string): AgentGitLabReadError {
  return new AgentGitLabReadError('GITLAB_READ_NOT_CONFIGURED', 409, message);
}

function glabToken(host: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  const childEnv: Record<string, string> = { NO_COLOR: '1', GLAB_NO_PROMPT: '1' };
  for (const name of GLAB_ENV_NAMES) if (env[name]) childEnv[name] = env[name] as string;
  return new Promise((resolve) => {
    // `--host=<host>` as ONE argv word: the value can never be parsed as another flag.
    execFile('glab', ['config', 'get', 'token', `--host=${host}`], { env: childEnv, timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      const token = String(stdout).trim();
      resolve(token.length > 0 && !/\s/u.test(token) ? token : null);
    });
  });
}

export function createLocalGitLabReadCredentialSource(deps: LocalGitLabReadCredentialDeps): LocalGitLabReadCredentialSource {
  const env = deps.env ?? (() => process.env);
  const gitBin = deps.gitBin ?? (() => resolveGitBin());
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const now = deps.now ?? Date.now;

  async function tokenFor(config: GitLabReadLocalConfig): Promise<string> {
    const url = new URL(config.url);
    const host = url.host;
    const current = env();
    if (config.source === 'glab') {
      // glab keys some logins by host:port and some by the bare hostname; ask for both.
      let token: string | null = null;
      for (const candidate of host === url.hostname ? [host] : [host, url.hostname]) {
        token = await glabToken(candidate, current, timeoutMs);
        if (token) break;
      }
      if (!token) throw notConfigured(`glab has no login for ${host}; run \`glab auth login --hostname ${host}\``);
      return token;
    }
    const token = await gitCredentialFill({ gitBin: await gitBin(), url: config.url, env: { PATH: current.PATH, HOME: current.HOME }, timeoutMs });
    if (!token) throw notConfigured(`no git credential helper answered for ${host}; sign in with your git credential helper first`);
    return token;
  }

  return {
    configured: () => deps.config(),
    async withGitLabToken<T>(_actor: RunActor | null, _op: GitLabReadLeaseOp, fn: (lease: GitLabLease, retry: RetrySignal) => Promise<T>): Promise<T> {
      const config = deps.config();
      if (!config) throw notConfigured('reading GitLab is not set up on this Design Loom; run `od gitlab config set --url <gitlab> --source glab|git-credential`');
      const token = await tokenFor(config);
      const retry: RetrySignal = { rejected: () => new GitLabTokenRejected() };
      try {
        return await fn({ token, expiresAt: now() + LEASE_TTL_MS, tail: token.slice(-4) }, retry);
      } catch (err) {
        if (err instanceof GitLabTokenRejected) {
          throw notConfigured(`GitLab did not accept the ${config.source === 'glab' ? 'glab login' : 'git credential'} for ${new URL(config.url).host}; sign in again`);
        }
        if (err instanceof Error && !(err instanceof AgentGitLabReadError)) err.message = scrubCredential(err.message, token);
        throw err;
      }
    },
  };
}
