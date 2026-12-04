/**
 * Environment-driven hub configuration (PLAN §5, §8.2). Parsed once at startup;
 * every value has a documented default so a hub without GitLab still boots
 * (a `--seed-dev` key authenticates, but GitLab-backed and workspace routes
 * answer 428 until the user connects GitLab). `parseHubConfig` is pure so tests can feed it a plain object.
 */

import path from 'node:path';

import { parseAllowedDaemonRedirects } from './daemon-redirect.js';
import { DEFAULT_LEASE_RATE, type LeaseRate } from './gitlab-lease-limiter.js';

/**
 * Which GitLab groups become Workspaces. `in-use-subgroups`: every top-level
 * group, plus a subgroup only once it is used through OD (adopted, created
 * here, or holding hub content).
 */
export type WorkspaceGroupMode = 'top-level' | 'include-subgroups' | 'in-use-subgroups';

export interface HubConfig {
  /** GitLab origin, e.g. `https://gitlab.example.com`. Null disables the OAuth routes (501). */
  gitlabUrl: string | null;
  gitlabClientId: string | null;
  /** F14a: GitLab Pages origin (`GITLAB_PAGES_URL`), reported to daemons on `/me.gitlab.pagesUrl`; null = unknown (asked from GitLab later). */
  gitlabPagesUrl: string | null;
  /** Optional: public OAuth applications have no secret. */
  gitlabClientSecret: string | null;
  /** Minimum GitLab access_level that yields a directory row (default 20 = Reporter). */
  gitlabMinAccessLevel: number;
  workspaceGroupMode: WorkspaceGroupMode;
  /** Origin the CLI should store as `apiUrl` after login. */
  publicUrl: string | null;
  /** Gateway origin written as `linkUrl`; falls back to `publicUrl`. */
  llmGatewayUrl: string | null;
  /** 32-byte key (base64) for AES-256-GCM envelope encryption of GitLab tokens and user secrets; null = ephemeral. */
  tokenEncKey: Buffer | null;
  /** Retired keys still accepted for decrypt (TOKEN_ENC_KEYS_PREVIOUS, comma-separated base64 32-byte keys). */
  tokenEncKeysPrevious: Buffer[];
  /** Refuse to start without TOKEN_ENC_KEY (HUB_REQUIRE_TOKEN_ENC_KEY; default on when NODE_ENV=production). */
  requireTokenEncKey: boolean;
  /** Sliding control/runtime key lifetime. */
  controlKeyTtlMs: number;
  /** How long a GitLab group listing is reused per user before re-fetching. */
  directoryCacheMs: number;
  /** Root of the content-addressed blob store (`BLOB_DIR`; default `<OD_HUB_DATA_DIR|.tmp/od-hub>/blobs`). */
  blobDir: string;
  /** Presence lease lifetime (`PRESENCE_TTL_MS`, default 30000 = daemon presence-tracker.ts:31). */
  presenceTtlMs: number;
  /** Browser-facing console origin (`HUB_CONSOLE_URL`, falls back to `HUB_PUBLIC_URL`, then the request origin). */
  consoleUrl: string | null;
  /**
   * Exact origins a daemon may name as `redirect_uri` on `/console/oauth/authorize`
   * (`HUB_ALLOWED_DAEMON_REDIRECTS`, comma-separated). Empty disables daemon browser login.
   */
  allowedDaemonRedirects: string[];
  /** `HUB_ALLOW_INSECURE_DAEMON_REDIRECTS=1`: plain-http private-IPv4 daemon origins accepted (intranet trials). */
  allowInsecureDaemonRedirects: boolean;
  /**
   * Hub operators (`HUB_ADMIN_USERS`, comma-separated hub user ids). The only
   * identity that sees `visibility: all` on the audit surfaces and may open
   * `/console/admin/*`. Empty = every admin console surface is 403. Separate
   * from the daemon's `OD_ADMIN_USERS`: the hub never reads daemon config.
   */
  adminUserIds: string[];
  /**
   * F14b L6: per-user budgets for GitLab token leases (`HUB_GITLAB_LEASE_RATE=
   * <perMin>,<burst>,<forcedPer5Min>`). Numbers only; zero or a missing field
   * is a configuration error so the limiter can never be disabled.
   */
  gitlabLeaseRate: LeaseRate;
  /** F14b §5: how long a user's eligible-group listing is reused (`HUB_GITLAB_GROUPS_CACHE_MS`, default 30 s). */
  gitlabGroupsCacheMs: number;
  /**
   * P1 owner sweep: how often every credential owner's GitLab standing is
   * checked (`HUB_CREDENTIAL_OWNER_SWEEP_MS`, default one day; `0` = off).
   */
  credentialOwnerSweepMs: number;
  /** docs/next/feishu.md §8: Feishu account linking (QR by default; self-built app optional). */
  feishu: FeishuConfig;
}

export interface FeishuConfig {
  /**
   * QR linking through Feishu's app-registration device flow (no console setup
   * needed). On unless `FEISHU_ONBOARD=0`.
   */
  onboard: boolean;
  /** Optional second method: the deployment's self-built app (authorization code + PKCE). */
  oauth: FeishuOAuthApp | null;
  /** Optional event callback for the same deployment app. These values stay in the Hub. */
  intakeEvents?: FeishuIntakeEventsConfig;
  /** Feishu accounts host (`FEISHU_ACCOUNTS_URL`, default `https://accounts.feishu.cn`). */
  accountsUrl: string;
  /** Lark accounts host, used when the scanner's tenant is Lark (`FEISHU_LARK_ACCOUNTS_URL`). */
  larkAccountsUrl: string;
  /** API host (`FEISHU_OPEN_URL`, default `https://open.feishu.cn`). */
  openUrl: string;
  /** Lark API host for Lark-tenant links (`FEISHU_LARK_OPEN_URL`, default `https://open.larksuite.com`). */
  larkOpenUrl: string;
  /** Credential-free `http://host:port` CONNECT proxy for Feishu calls only (`FEISHU_HTTPS_PROXY`). */
  httpsProxy: string | null;
  /** `FEISHU_WRITE_DRY_RUN=1`: every document write is a dry run (plans only, nothing sent). */
  writeDryRun: boolean;
  /**
   * `FEISHU_WRITE_ALLOWLIST`: read-only allow-list entries from configuration,
   * comma-separated `space[:parentNode]`, added to the ones an admin manages.
   */
  writeAllowlist: Array<{ spaceId: string; parentNodeToken: string | null }>;
  /**
   * Shared secret the Hub-only egress gateway demands (`FEISHU_PROXY_TOKEN`,
   * sent as `Proxy-Authorization: Basic hub:<token>`). Never logged.
   */
  proxyToken: string | null;
  /**
   * Why Feishu linking cannot work as configured (every method is off and the
   * status says so instead of timing out): `egress_credential_missing` when
   * `FEISHU_PROXY_AUTH_REQUIRED=1` but no `FEISHU_PROXY_TOKEN` is set.
   */
  setupIssue: 'egress_credential_missing' | null;
}

export interface FeishuOAuthApp {
  appId: string;
  appSecret: string;
  /** Exact redirect URL registered in the Feishu console (the daemon's `/api/user/feishu/callback`). */
  redirectUri: string;
}

export interface FeishuIntakeEventsConfig {
  encryptKey: string;
  verificationToken: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function trimmed(value: string | undefined): string | null {
  const v = value?.trim() ?? '';
  return v ? v : null;
}

function stripSlash(value: string | null): string | null {
  return value ? value.replace(/\/+$/, '') : null;
}

/** An `http(s)` URL or nothing; anything else is a configuration error, never a silently wrong link. */
function parseHttpOrigin(value: string | null, name: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be an http(s) URL`);
  return value;
}

/**
 * Blob-root override from the `od-hub start` command line. `BLOB_DIR` (env)
 * keeps precedence so a deployment that pins it is never surprised by a flag;
 * otherwise `--blob-dir`, then a `blobs/` directory next to the SQLite file
 * (both back up together). Returns undefined to keep the `parseHubConfig`
 * default.
 */
export function resolveBlobDirFlag(flag: string | undefined, sqlite: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (trimmed(env.BLOB_DIR)) return undefined;
  if (trimmed(flag)) return trimmed(flag)!;
  const file = trimmed(sqlite);
  if (file && file !== ':memory:') return path.join(path.dirname(path.resolve(file)), 'blobs');
  return undefined;
}

/** base64 -> exactly 32 bytes; the error names the variable, never the value. */
function decodeKey(raw: string, label: string): Buffer {
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error(`${label} must decode to exactly 32 bytes (base64)`);
  return key;
}

/** `1|true|yes` / `0|false|no` (case-insensitive); unset or blank -> undefined; anything else throws. */
function parseBoolEnv(raw: string | undefined, name: string): boolean | undefined {
  const value = raw?.trim().toLowerCase() ?? '';
  if (!value) return undefined;
  if (value === '1' || value === 'true' || value === 'yes') return true;
  if (value === '0' || value === 'false' || value === 'no') return false;
  throw new Error(`${name} must be 1/true/yes or 0/false/no`);
}

/**
 * Startup policy, separate from parsing so `parseHubConfig({})` (the server's
 * default config path) never throws: a hub that requires a persistent key
 * refuses to boot rather than silently sealing rows under an ephemeral one.
 */
export function assertTokenEncKeyPolicy(config: HubConfig): void {
  if (config.requireTokenEncKey && !config.tokenEncKey) {
    throw new Error('TOKEN_ENC_KEY is required (HUB_REQUIRE_TOKEN_ENC_KEY=1, default when NODE_ENV=production); stored user secrets and GitLab tokens would be unrecoverable after a restart. Generate one with: openssl rand -base64 32');
  }
}

/** Comma-separated hub user ids; blanks dropped, deduped, order kept. */
export function parseAdminUserIds(raw: string | undefined): string[] {
  return [...new Set((raw ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
}

/** `<perMin>,<burst>,<forcedPer5Min>`, each a positive integer; unset = defaults. Anything else throws (judge M2). */
export function parseLeaseRate(raw: string | undefined): LeaseRate {
  const value = raw?.trim() ?? '';
  if (!value) return { ...DEFAULT_LEASE_RATE };
  const parts = value.split(',').map((part) => part.trim());
  const fail = () => new Error('HUB_GITLAB_LEASE_RATE must be <perMin>,<burst>,<forcedPer5Min> with three positive integers (the lease limiter cannot be disabled)');
  if (parts.length !== 3) throw fail();
  const numbers = parts.map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : Number.NaN));
  if (numbers.some((n) => !Number.isSafeInteger(n) || n < 1)) throw fail();
  return { perMin: numbers[0]!, burst: numbers[1]!, forcedPer5Min: numbers[2]! };
}

export function parseHubConfig(env: NodeJS.ProcessEnv): HubConfig {
  const groupsCacheMs = Number.parseInt(env.HUB_GITLAB_GROUPS_CACHE_MS ?? '30000', 10);
  if (!Number.isInteger(groupsCacheMs) || groupsCacheMs < 0) throw new Error('HUB_GITLAB_GROUPS_CACHE_MS must be a non-negative integer');
  const allowInsecureDaemonRedirects = trimmed(env.HUB_ALLOW_INSECURE_DAEMON_REDIRECTS) === '1';
  const minAccess = Number.parseInt(env.GITLAB_MIN_ACCESS_LEVEL ?? '20', 10);
  if (!Number.isInteger(minAccess) || minAccess < 0) throw new Error('GITLAB_MIN_ACCESS_LEVEL must be a non-negative integer');
  const ttlDays = Number.parseFloat(env.CONTROL_KEY_TTL_DAYS ?? '30');
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) throw new Error('CONTROL_KEY_TTL_DAYS must be a positive number');
  const modeRaw = trimmed(env.GITLAB_WORKSPACE_GROUP_MODE) ?? 'include-subgroups';
  if (modeRaw !== 'top-level' && modeRaw !== 'include-subgroups' && modeRaw !== 'in-use-subgroups') {
    throw new Error('GITLAB_WORKSPACE_GROUP_MODE must be top-level, include-subgroups or in-use-subgroups');
  }
  const presenceTtlMs = Number.parseInt(env.PRESENCE_TTL_MS ?? '30000', 10);
  if (!Number.isInteger(presenceTtlMs) || presenceTtlMs <= 0) throw new Error('PRESENCE_TTL_MS must be a positive integer');
  const rawKey = trimmed(env.TOKEN_ENC_KEY);
  const tokenEncKey = rawKey ? decodeKey(rawKey, 'TOKEN_ENC_KEY') : null;
  const tokenEncKeysPrevious = (env.TOKEN_ENC_KEYS_PREVIOUS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry, index) => decodeKey(entry, `TOKEN_ENC_KEYS_PREVIOUS: entry ${index + 1}`));
  if (tokenEncKeysPrevious.length > 0 && !tokenEncKey) throw new Error('TOKEN_ENC_KEYS_PREVIOUS requires TOKEN_ENC_KEY');
  const requireTokenEncKey = parseBoolEnv(env.HUB_REQUIRE_TOKEN_ENC_KEY, 'HUB_REQUIRE_TOKEN_ENC_KEY') ?? env.NODE_ENV === 'production';
  const publicUrl = stripSlash(trimmed(env.HUB_PUBLIC_URL));
  const consoleUrl = stripSlash(trimmed(env.HUB_CONSOLE_URL)) ?? publicUrl;
  return {
    gitlabUrl: stripSlash(trimmed(env.GITLAB_URL)),
    gitlabClientId: trimmed(env.GITLAB_OAUTH_CLIENT_ID),
    gitlabPagesUrl: parseHttpOrigin(stripSlash(trimmed(env.GITLAB_PAGES_URL)), 'GITLAB_PAGES_URL'),
    gitlabClientSecret: trimmed(env.GITLAB_OAUTH_CLIENT_SECRET),
    gitlabMinAccessLevel: minAccess,
    workspaceGroupMode: modeRaw,
    publicUrl,
    llmGatewayUrl: stripSlash(trimmed(env.LLM_GATEWAY_URL)),
    tokenEncKey,
    tokenEncKeysPrevious,
    requireTokenEncKey,
    controlKeyTtlMs: Math.round(ttlDays * DAY_MS),
    directoryCacheMs: 60_000,
    blobDir: trimmed(env.BLOB_DIR) ?? path.join(trimmed(env.OD_HUB_DATA_DIR) ?? path.join('.tmp', 'od-hub'), 'blobs'),
    presenceTtlMs,
    consoleUrl,
    allowedDaemonRedirects: parseAllowedDaemonRedirects(env.HUB_ALLOWED_DAEMON_REDIRECTS, { allowInsecurePrivate: allowInsecureDaemonRedirects }),
    allowInsecureDaemonRedirects,
    adminUserIds: parseAdminUserIds(env.HUB_ADMIN_USERS),
    gitlabLeaseRate: parseLeaseRate(env.HUB_GITLAB_LEASE_RATE),
    gitlabGroupsCacheMs: groupsCacheMs,
    credentialOwnerSweepMs: parseSweepInterval(env.HUB_CREDENTIAL_OWNER_SWEEP_MS),
    feishu: parseFeishuConfig(env),
  };
}

/**
 * QR linking is on unless `FEISHU_ONBOARD=0`. The authorization-code method
 * needs `FEISHU_APP_ID` + `FEISHU_APP_SECRET` (+ `FEISHU_REDIRECT_URI`); one
 * of the pair without the other is a configuration error. Errors name
 * variables, never values.
 */
export function parseFeishuConfig(env: NodeJS.ProcessEnv): FeishuConfig {
  const onboard = parseBoolEnv(env.FEISHU_ONBOARD, 'FEISHU_ONBOARD') ?? true;
  const appId = trimmed(env.FEISHU_APP_ID);
  const appSecret = trimmed(env.FEISHU_APP_SECRET);
  let oauth: FeishuOAuthApp | null = null;
  if (appId || appSecret) {
    if (!appId || !appSecret) throw new Error('FEISHU_APP_ID and FEISHU_APP_SECRET must be set together');
    const redirectUri = parseHttpOrigin(trimmed(env.FEISHU_REDIRECT_URI), 'FEISHU_REDIRECT_URI');
    if (!redirectUri) throw new Error('FEISHU_REDIRECT_URI is required when FEISHU_APP_ID is set (the exact redirect URL registered in the Feishu console)');
    oauth = { appId, appSecret, redirectUri };
  }
  const encryptKey = trimmed(env.FEISHU_EVENT_ENCRYPT_KEY);
  const verificationToken = trimmed(env.FEISHU_EVENT_VERIFICATION_TOKEN);
  if ((encryptKey || verificationToken) && (!encryptKey || !verificationToken || !oauth)) {
    throw new Error('Feishu intake callbacks require FEISHU_EVENT_ENCRYPT_KEY, FEISHU_EVENT_VERIFICATION_TOKEN and a deployment Feishu app');
  }
  const accountsUrl = stripSlash(parseHttpOrigin(trimmed(env.FEISHU_ACCOUNTS_URL), 'FEISHU_ACCOUNTS_URL')) ?? 'https://accounts.feishu.cn';
  const larkAccountsUrl = stripSlash(parseHttpOrigin(trimmed(env.FEISHU_LARK_ACCOUNTS_URL), 'FEISHU_LARK_ACCOUNTS_URL')) ?? 'https://accounts.larksuite.com';
  const openUrl = stripSlash(parseHttpOrigin(trimmed(env.FEISHU_OPEN_URL), 'FEISHU_OPEN_URL')) ?? 'https://open.feishu.cn';
  const larkOpenUrl = stripSlash(parseHttpOrigin(trimmed(env.FEISHU_LARK_OPEN_URL), 'FEISHU_LARK_OPEN_URL')) ?? 'https://open.larksuite.com';
  const proxy = trimmed(env.FEISHU_HTTPS_PROXY);
  if (proxy) {
    let url: URL;
    try {
      url = new URL(proxy);
    } catch {
      throw new Error('FEISHU_HTTPS_PROXY must be a credential-free http://host:port CONNECT proxy');
    }
    if (url.protocol !== 'http:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '')) {
      throw new Error('FEISHU_HTTPS_PROXY must be a credential-free http://host:port CONNECT proxy');
    }
  }
  const writeDryRun = parseBoolEnv(env.FEISHU_WRITE_DRY_RUN, 'FEISHU_WRITE_DRY_RUN') ?? false;
  const writeAllowlist: FeishuConfig['writeAllowlist'] = [];
  for (const raw of (trimmed(env.FEISHU_WRITE_ALLOWLIST) ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [spaceId, parent, extra] = raw.split(':');
    if (extra !== undefined || !spaceId || !/^[A-Za-z0-9_]{1,128}$/.test(spaceId) || (parent !== undefined && !/^[A-Za-z0-9_]{1,128}$/.test(parent))) {
      throw new Error('FEISHU_WRITE_ALLOWLIST must be comma-separated space[:parentNode] entries');
    }
    writeAllowlist.push({ spaceId, parentNodeToken: parent ?? null });
  }
  const token = trimmed(env.FEISHU_PROXY_TOKEN);
  if (token && (token.length < 16 || /[\s:]/.test(token))) throw new Error('FEISHU_PROXY_TOKEN must be at least 16 characters without spaces or colons');
  if (token && !proxy) throw new Error('FEISHU_PROXY_TOKEN requires FEISHU_HTTPS_PROXY');
  const authRequired = parseBoolEnv(env.FEISHU_PROXY_AUTH_REQUIRED, 'FEISHU_PROXY_AUTH_REQUIRED') ?? false;
  const setupIssue = authRequired && proxy && !token ? 'egress_credential_missing' as const : null;
  return {
    onboard: setupIssue ? false : onboard,
    oauth: setupIssue ? null : oauth,
    ...(!setupIssue && encryptKey && verificationToken ? { intakeEvents: { encryptKey, verificationToken } } : {}),
    accountsUrl,
    larkAccountsUrl,
    openUrl,
    larkOpenUrl,
    httpsProxy: proxy,
    writeDryRun,
    writeAllowlist,
    proxyToken: token,
    setupIssue,
  };
}

/** `HUB_CREDENTIAL_OWNER_SWEEP_MS`: unset → one day; `0` → off; a whole number ≥ 60000 otherwise. */
function parseSweepInterval(raw: string | undefined): number {
  const value = raw?.trim() ?? '';
  if (!value) return DAY_MS;
  if (!/^\d+$/.test(value)) throw new Error('HUB_CREDENTIAL_OWNER_SWEEP_MS must be a whole number of milliseconds (0 = off)');
  const ms = Number(value);
  if (ms !== 0 && ms < 60_000) throw new Error('HUB_CREDENTIAL_OWNER_SWEEP_MS must be 0 (off) or at least 60000');
  return ms;
}
