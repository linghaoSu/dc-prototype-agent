/**
 * `od auth` — CLI-side principal helpers (F10c §7). Pure: no process.exit, no
 * console; `cli.ts` owns the printing and exit codes.
 *
 * The browser code flow ends in a browser cookie, which a terminal cannot
 * carry. The CLI therefore authenticates with an `odc_` control key resolved
 * from, in precedence order:
 *   1. `OD_CONTROL_KEY`
 *   2. `OD_CONTROL_KEY_FILE` (trimmed file contents; `-` reads stdin)
 * A resolved value that is not an `odc_` key is rejected with `invalid control
 * key` — an `odr_` runtime key is never accepted as a principal. No key store
 * is ever written by this module. Native device login uses an opaque daemon
 * session artifact (`OD_SESSION_COOKIE_FILE`).
 */

import { AUTH_COOKIE_SUFFIX_RE, DAEMON_SESSION_COOKIE_NAME, type DaemonCliSessionDocument } from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

export const CLI_CONTROL_KEY_RE = /^odc_[A-Za-z0-9_-]{20,128}$/;

export type CliBearerSource = 'env' | 'env-file';

export type ResolvedCliBearer = { token: string; source: CliBearerSource };

export class CliAuthError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'CliAuthError';
    this.exitCode = exitCode;
  }
}

export interface ResolveCliBearerDeps {
  /** Read `OD_CONTROL_KEY_FILE`; `-` means stdin. */
  readFile?: (path: string) => string;
  /** Explicit `--key-file <path|->` from argv, taking precedence over env. */
  keyFile?: string | null;
}

function validated(raw: string | null | undefined, source: CliBearerSource): ResolvedCliBearer | null {
  const token = (raw ?? '').trim();
  if (!token) return null;
  if (!CLI_CONTROL_KEY_RE.test(token)) {
    throw new CliAuthError(`invalid control key from ${source} (expected odc_…)`, 2);
  }
  return { token, source };
}

export function resolveCliBearer(env: NodeJS.ProcessEnv, deps: ResolveCliBearerDeps = {}): ResolvedCliBearer | null {
  const readFile = deps.readFile ?? (() => {
    throw new CliAuthError('OD_CONTROL_KEY_FILE reader not available', 2);
  });
  if (deps.keyFile) return validated(readFile(deps.keyFile), 'env-file');

  const fromEnv = validated(env.OD_CONTROL_KEY, 'env');
  if (fromEnv) return fromEnv;
  const file = env.OD_CONTROL_KEY_FILE?.trim();
  if (file) return validated(readFile(file), 'env-file');
  return null;
}

export type FetchLike = typeof globalThis.fetch;

/** Parse an opaque, origin-bound session artifact without echoing its contents. */
export function resolveCliSessionCookie(env: NodeJS.ProcessEnv, readFile: (file: string) => string): DaemonCliSessionDocument | null {
  const file = env.OD_SESSION_COOKIE_FILE?.trim();
  if (!file) return null;
  let value: unknown;
  try { value = JSON.parse(readFile(file)); }
  catch { throw new CliAuthError('could not read a valid CLI session file', 2); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CliAuthError('invalid CLI session file', 2);
  const doc = value as Record<string, unknown>;
  if (doc.schemaVersion !== 1 || typeof doc.daemonOrigin !== 'string'
    || typeof doc.cookieValue !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(doc.cookieValue)
    || (doc.cookieName !== undefined && !isSuffixedSessionCookieName(doc.cookieName))
    || Object.keys(doc).some(key => !['schemaVersion', 'daemonOrigin', 'cookieValue', 'cookieName'].includes(key))) throw new CliAuthError('invalid CLI session file', 2);
  try {
    const url = new URL(doc.daemonOrigin);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== doc.daemonOrigin) throw Error('origin');
  } catch { throw new CliAuthError('invalid daemon origin in CLI session file', 2); }
  return {
    schemaVersion: 1, daemonOrigin: doc.daemonOrigin, cookieValue: doc.cookieValue,
    ...(typeof doc.cookieName === 'string' ? { cookieName: doc.cookieName } : {}),
  };
}

function isSuffixedSessionCookieName(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(DAEMON_SESSION_COOKIE_NAME)
    && AUTH_COOKIE_SUFFIX_RE.test(value.slice(DAEMON_SESSION_COOKIE_NAME.length));
}

/**
 * The session cookie name the issuing daemon uses: the session document
 * carries it when that daemon runs with `OD_COOKIE_SUFFIX`, else `od_session`.
 */
export function cliSessionCookieName(session: DaemonCliSessionDocument): string {
  return session.cookieName ?? DAEMON_SESSION_COOKIE_NAME;
}

/** Cookie authentication stays on its bound daemon origin and refuses redirects. */
export function decorateFetchWithDaemonSession(original: FetchLike, daemonOrigin: string, session: DaemonCliSessionDocument): FetchLike {
  const origin = new URL(daemonOrigin).origin;
  if (origin !== session.daemonOrigin) throw new CliAuthError('CLI session belongs to a different daemon origin', 2);
  return (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let target: URL;
    try { target = new URL(rawUrl, origin); } catch { return original(input, init); }
    if (target.origin !== origin) return original(input, init);
    const headers = new Headers(init?.headers ?? (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined));
    // Explicit bearer credentials remain first-credential-wins. A tool token
    // must never acquire the CLI session's actor or provider secret.
    if (!headers.has('authorization') && !headers.has('cookie')) headers.set('cookie', `${cliSessionCookieName(session)}=${session.cookieValue}`);
    if (!headers.has('origin')) headers.set('origin', origin);
    return original(input, { ...(init ?? {}), headers, redirect: 'error' });
  };
}

export function installCliDaemonSessionAuth(daemonOrigin: string, session: DaemonCliSessionDocument): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = decorateFetchWithDaemonSession(original, daemonOrigin, session);
  return () => { globalThis.fetch = original; };
}

/**
 * Wrap `fetch` so requests to `daemonOrigin` carry `Authorization: Bearer`
 * unless the caller set an `authorization` header already (an `OD_TOOL_TOKEN`
 * site wins). Returns the wrapped function; callers install it on
 * `globalThis.fetch` and may keep the original for restore.
 */
export function decorateFetchWithDaemonAuth(original: FetchLike, daemonOrigin: string, bearer: string): FetchLike {
  const origin = new URL(daemonOrigin).origin;
  const decorated: FetchLike = (input, init) => {
    let url: string;
    try {
      url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    } catch {
      return original(input, init);
    }
    let target: URL;
    try {
      target = new URL(url, origin);
    } catch {
      return original(input, init);
    }
    if (target.origin !== origin) return original(input, init);
    const headers = new Headers(init?.headers ?? (typeof input === 'object' && !(input instanceof URL) ? input.headers : undefined));
    if (headers.has('authorization')) return original(input, init);
    headers.set('authorization', `Bearer ${bearer}`);
    return original(input, { ...(init ?? {}), headers });
  };
  return decorated;
}

/** No-op (returns a restore fn that does nothing) when `bearer` is null. */
export function installCliDaemonAuth(daemonOrigin: string, bearer: ResolvedCliBearer | null): () => void {
  if (!bearer) return () => {};
  const original = globalThis.fetch;
  globalThis.fetch = decorateFetchWithDaemonAuth(original, daemonOrigin, bearer.token);
  return () => {
    globalThis.fetch = original;
  };
}

// ---------------------------------------------------------------------------
// Output shaping for the three verbs (pure, unit-testable)
// ---------------------------------------------------------------------------

export interface AuthMeLike {
  mode: 'multi-user' | 'local';
  principal:
    | { kind: 'user'; hubUserId: string; user: { id: string; email: string }; via: 'cookie' | 'bearer' }
    | { kind: 'service'; via: string }
    | { kind: 'local-implicit' }
    | null;
  isolation: { kind: string; sharedProcessAcknowledged: boolean };
  hubOrigin: string | null;
}

export function formatWhoami(me: AuthMeLike): string {
  const p = me.principal;
  const principal = p === null
    ? 'none'
    : p.kind === 'user'
      ? `user ${p.user.email || p.user.id} (${p.hubUserId}) via ${p.via}`
      : p.kind === 'service'
        ? `service via ${p.via}`
        : 'local-implicit';
  const isolation = `${me.isolation.kind}${me.isolation.kind === 'process' && me.isolation.sharedProcessAcknowledged ? ' ⚠ shared process' : ''}`;
  return [`mode: ${me.mode}`, `principal: ${principal}`, `isolation: ${isolation}`, `hub: ${me.hubOrigin ?? '-'}`].join('\n');
}

/** F14a: `od auth gitlab status` human line. Product vocabulary only (no git nouns). */
export function formatGitLabAccess(g: { url: string; username: string | null; id: number | null; scope: string[]; scopeSufficient: boolean }): string {
  let host = g.url;
  try {
    host = new URL(g.url).host;
  } catch {
    // keep the raw value
  }
  const who = g.username ? `@${g.username}${g.id !== null ? ` (${g.id})` : ''}` : g.id !== null ? `id ${g.id}` : 'no linked account';
  return [
    `gitlab: ${host}`,
    `account: ${who}`,
    `access: ${g.scopeSufficient ? 'granted' : 'needs consent'} (${g.scope.length > 0 ? g.scope.join(' ') : 'none'})`,
    ...(g.scopeSufficient ? [] : [`run \`${DESIGN_LOOM_PRODUCT.cliName} auth gitlab reconsent\` to let ${DESIGN_LOOM_PRODUCT.name} save your work to your projects`]),
  ].join('\n');
}

/** F14b: one human line per policy. Product vocabulary: "publishes directly" / "needs N approval(s)" — never a git noun. */
export function formatMergePolicy(policy: { mergePolicy: string; requiredApprovals: number }): string {
  if (policy.mergePolicy === 'direct_merge') return 'publishes directly';
  const n = Math.max(1, policy.requiredApprovals);
  return `needs ${n} approval${n === 1 ? '' : 's'}`;
}

/** F14b: `od workspace merge-policy get` human output. Ids beyond `workspaceId` are never printed. */
export function formatWorkspaceSettings(workspaceId: string, s: { mergePolicy: string; requiredApprovals: number; revision: number; source: string; canEdit: boolean }): string {
  const how = s.source === 'personal' ? 'fixed for a personal workspace' : s.source === 'default' ? 'default' : `revision ${s.revision}`;
  return [
    `workspace: ${workspaceId}`,
    `publishing: ${formatMergePolicy(s)} (${how})`,
    `you can change it: ${s.canEdit ? 'yes' : 'no'}`,
  ].join('\n');
}

/** F14b: `od auth gitlab groups` human output — "Platform Design · publishes directly". */
export function formatGitLabGroups(g: { personal: { workspaceId: string; fullPath: string | null; mergePolicy: string }; items: Array<{ fullName: string; fullPath: string; workspaceId: string; mergePolicy: string; requiredApprovals: number }>; total: number }): string {
  const lines = [`${g.personal.fullPath ? `@${g.personal.fullPath}` : 'your space'} (${g.personal.workspaceId}) · ${formatMergePolicy({ mergePolicy: g.personal.mergePolicy, requiredApprovals: 0 })}`];
  for (const item of g.items) lines.push(`${item.fullName} (${item.workspaceId}) · ${formatMergePolicy(item)}`);
  if (g.items.length === 0) lines.push('no eligible teams (Developer access or above is needed)');
  return lines.join('\n');
}

export function signInOptionsText(daemonOrigin: string): string {
  return [
    'Sign in options:',
    `  browser: ${daemonOrigin}/api/auth/login`,
    `  CLI: ${DESIGN_LOOM_PRODUCT.cliName} auth login --device --session-file <private-path>, then set OD_SESSION_COOKIE_FILE`,
    `  or: ${DESIGN_LOOM_PRODUCT.cliName} auth login --key-file -`,
  ].join('\n');
}

export const KEY_NOT_STORED_NOTE =
  `The key was not stored. Export OD_CONTROL_KEY / OD_CONTROL_KEY_FILE for later ${DESIGN_LOOM_PRODUCT.cliName} commands, or use native device login with OD_SESSION_COOKIE_FILE.`;
