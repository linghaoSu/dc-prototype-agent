import { nativeHubCapabilities } from './native-hub-capabilities.js';
// In-process fake hub for the F10c daemon auth tests: /healthz, /api/v1/me,
// the browser authorize/exchange pair, and /api/v1/auth/revoke. Logs only the
// last four chars of any presented key.

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';

// ---------------------------------------------------------------------------
// fake hub
// ---------------------------------------------------------------------------

export type HubLog = { method: string; path: string; keyTail: string | null; body: unknown };

export type DirectoryRow = {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'team';
  workspaceMemberId: string;
  role: 'owner' | 'admin' | 'member';
  gitlabAccessLevel: 20 | 30 | 40 | 50;
  memberStatus: 'active' | 'removed';
  lifecycleState: 'active' | 'deleted';
};

export type FakeHub = {
  url: string;
  log: HubLog[];
  keys: Map<string, { userId: string; email: string }>;
  runtimeKeys: Map<string, { userId: string; email: string }>;
  /** Browser identities are selected by the fake identity provider, never a daemon request body. */
  authorizeUserId: 'user-a' | 'user-b';
  /** Metadata and sealed-secret stores stay separate, as in the real Hub. */
  settings: Map<string, Record<string, unknown>>;
  secrets: Map<string, Record<string, string>>;
  feishuIntake: Map<string, { hubUserId: string; chatId: string; text: string; sentAt: number }>;
  /**
   * F10d: `GET /api/v1/workspaces` rows per hub user id. Defaults to one
   * personal row `u<userId>` / `mem-<userId>`; tests add team rows. A user with
   * an entry of `null` answers 503 (directory outage).
   */
  directories: Map<string, DirectoryRow[] | null>;
  codes: Map<string, { challenge: string; redirectUri: string; userId: string; consumed: boolean }>;
  meMode: 'ok' | 'unavailable';
  exchangeMode: 'ok' | 'consumed' | 'invalid_grant' | 'unavailable';
  deviceMode: 'approved' | 'pending' | 'denied' | 'expired';
  close: () => Promise<void>;
  authorizeUrlFor: (location: string) => URL;
};

export const CONTROL_A = 'odc_' + 'a'.repeat(40);
export const CONTROL_B = 'odc_' + 'b'.repeat(40);
export const SESSION_CONTROL_A = 'odc_' + 'e'.repeat(40);
export const SESSION_CONTROL_B = 'odc_' + 'f'.repeat(40);
export const SESSION_RUNTIME_A = 'odr_' + 'e'.repeat(40);
export const SESSION_RUNTIME_B = 'odr_' + 'f'.repeat(40);

export function personalRowFor(userId: string): DirectoryRow {
  return {
    workspaceId: `u${userId}`,
    workspaceName: `${userId} personal`,
    workspaceType: 'personal',
    workspaceMemberId: `mem-${userId}`,
    role: 'owner',
    gitlabAccessLevel: 50 as const,
    memberStatus: 'active',
    lifecycleState: 'active',
  };
}

export function defaultDirectoryFor(userId: string): DirectoryRow[] {
  return [personalRowFor(userId)];
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeHub(): Promise<FakeHub> {
  const log: HubLog[] = [];
  const keys = new Map<string, { userId: string; email: string }>([
    [CONTROL_A, { userId: 'user-a', email: 'a@example.test' }],
    [CONTROL_B, { userId: 'user-b', email: 'b@example.test' }],
  ]);
  const codes = new Map<string, { challenge: string; redirectUri: string; userId: string; consumed: boolean }>();
  const directories = new Map<string, DirectoryRow[] | null>();
  const hub: FakeHub = {
    url: '',
    log,
    keys,
    runtimeKeys: new Map(),
    authorizeUserId: 'user-a',
    settings: new Map(),
    secrets: new Map(),
    feishuIntake: new Map(),
    directories,
    codes,
    meMode: 'ok',
    exchangeMode: 'ok',
    deviceMode: 'approved',
    close: async () => {},
    authorizeUrlFor: (location) => new URL(location),
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = req.headers.authorization;
    const bearer = typeof auth === 'string' ? auth.replace(/^Bearer\s+/i, '') : null;
    const rawBody = await readBody(req);
    let body: unknown = null;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = rawBody;
    }
    log.push({ method: req.method ?? '', path: url.pathname, keyTail: bearer ? bearer.slice(-4) : null,
      body: url.pathname === '/api/v1/auth/device/token' ? { hasDeviceCode: !!(body as { deviceCode?: unknown })?.deviceCode } : body });
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === '/healthz') return json(200, { ok: true });
    if (url.pathname === '/api/v1/capabilities') return json(200, nativeHubCapabilities);
    if (url.pathname === '/api/v1/auth/device') {
      const code = randomBytes(32).toString('base64url');
      codes.set(code, { challenge: '', redirectUri: '', userId: hub.authorizeUserId, consumed: false });
      return json(200, { deviceCode: code, userCode: 'LOOM-1234', verificationUri: hub.url + '/device', verificationUriComplete: hub.url + '/device?user_code=LOOM-1234', interval: 1, expiresIn: 60 });
    }
    if (url.pathname === '/api/v1/auth/device/token') {
      const code = (body as { deviceCode?: string })?.deviceCode;
      const entry = code ? codes.get(code) : null;
      if (!entry || entry.consumed) return json(400, { error: 'expired_token' });
      if (hub.deviceMode === 'pending') return json(400, { error: 'authorization_pending' });
      if (hub.deviceMode !== 'approved') return json(400, { error: hub.deviceMode === 'denied' ? 'access_denied' : 'expired_token' });
      entry.consumed = true;
      const controlKey = entry.userId === 'user-a' ? SESSION_CONTROL_A : SESSION_CONTROL_B;
      const runtimeKey = entry.userId === 'user-a' ? SESSION_RUNTIME_A : SESSION_RUNTIME_B;
      const email = entry.userId === 'user-a' ? 'a@example.test' : 'b@example.test';
      keys.set(controlKey, { userId: entry.userId, email }); hub.runtimeKeys.set(runtimeKey, { userId: entry.userId, email });
      return json(200, { controlKey, runtimeKey, user: { id: entry.userId, email } });
    }
    if (url.pathname === '/api/v1/me') {
      if (hub.meMode === 'unavailable') return json(503, { error: 'gitlab_unavailable' });
      const identity = bearer ? keys.get(bearer) ?? hub.runtimeKeys.get(bearer) : undefined;
      if (!identity) return json(401, { error: 'invalid_api_key' });
      return json(200, { user: { id: identity.userId, email: identity.email, name: identity.userId, image: null, plan: 'team' } });
    }
    if (url.pathname === '/api/v1/workspaces') {
      const identity = bearer ? keys.get(bearer) ?? hub.runtimeKeys.get(bearer) : undefined;
      if (!identity) return json(401, { error: 'invalid_api_key' });
      const rows = directories.has(identity.userId)
        ? directories.get(identity.userId)
        : defaultDirectoryFor(identity.userId);
      if (rows === null) return json(503, { error: 'directory_unavailable' });
      return json(200, url.searchParams.get('fresh') === 'required'
        ? { schemaVersion: 1, authority: 'fresh', userId: identity.userId, items: rows } : { items: rows });
    }
    if (url.pathname === '/api/v1/me/feishu/intake' && req.method === 'GET') {
      const identity = bearer ? keys.get(bearer) : undefined;
      if (!identity) return json(401, { error: 'invalid_api_key' });
      const chatId = url.searchParams.get('chat_id');
      const sentAfter = Number(url.searchParams.get('sent_after') ?? 0);
      const entries = [...hub.feishuIntake].flatMap(([id, entry]) =>
        entry.hubUserId === identity.userId && entry.chatId === chatId && entry.sentAt >= sentAfter
          ? [{ id, text: entry.text, sentAt: entry.sentAt }]
          : []);
      return json(200, { entries });
    }
    const intakeAck = /^\/api\/v1\/me\/feishu\/intake\/([0-9a-f]{64})\/ack$/u.exec(url.pathname);
    if (intakeAck && req.method === 'POST') {
      const identity = bearer ? keys.get(bearer) : undefined;
      if (!identity) return json(401, { error: 'invalid_api_key' });
      const id = intakeAck[1]!;
      if (hub.feishuIntake.get(id)?.hubUserId === identity.userId) hub.feishuIntake.delete(id);
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/v1/me/settings' && req.method === 'GET') {
      const identity = bearer ? keys.get(bearer) ?? hub.runtimeKeys.get(bearer) : undefined;
      if (!identity) return json(401, { error: 'invalid_api_key' });
      return json(200, hub.settings.get(identity.userId) ?? { revision: 0, settings: {}, secrets: [] });
    }
    if (url.pathname === '/api/v1/me/secrets/reveal' && req.method === 'POST') {
      const identity = bearer ? hub.runtimeKeys.get(bearer) : undefined;
      if (!identity) return json(403, { error: 'runtime_key_required' });
      const names = (body as { names?: unknown })?.names;
      if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) return json(400, { error: 'invalid_names' });
      const available = hub.secrets.get(identity.userId) ?? {};
      const values: Record<string, string> = {};
      const unavailable: string[] = [];
      for (const name of names as string[]) {
        if (available[name]) values[name] = available[name];
        else unavailable.push(name);
      }
      return json(200, { values, unavailable });
    }
    if (url.pathname === '/console/oauth/authorize') {
      // The test drives this by hand (it reads Location and calls the callback).
      const redirect = url.searchParams.get('redirect_uri')!;
      const code = 'c'.repeat(43);
      codes.set(code, {
        challenge: url.searchParams.get('code_challenge')!,
        redirectUri: redirect,
        userId: hub.authorizeUserId,
        consumed: false,
      });
      const location = new URL(redirect);
      location.searchParams.set('code', code);
      location.searchParams.set('state', url.searchParams.get('state')!);
      res.writeHead(302, { location: location.toString() });
      return res.end();
    }
    if (url.pathname === '/api/v1/auth/browser/exchange') {
      if (hub.exchangeMode === 'unavailable') return json(503, { error: 'gitlab_unavailable' });
      if (hub.exchangeMode === 'consumed') return json(410, { error: 'code_consumed' });
      if (hub.exchangeMode === 'invalid_grant') return json(400, { error: 'invalid_grant' });
      const b = body as { code?: string; code_verifier?: string; redirect_uri?: string };
      const entry = b.code ? codes.get(b.code) : undefined;
      if (!entry) return json(400, { error: 'invalid_grant' });
      if (entry.consumed) return json(410, { error: 'code_consumed' });
      entry.consumed = true;
      const challenge = createHash('sha256').update(b.code_verifier ?? '', 'ascii').digest('base64url');
      if (challenge !== entry.challenge || b.redirect_uri !== entry.redirectUri) return json(400, { error: 'invalid_grant' });
      const controlKey = entry.userId === 'user-a' ? SESSION_CONTROL_A : SESSION_CONTROL_B;
      const runtimeKey = entry.userId === 'user-a' ? SESSION_RUNTIME_A : SESSION_RUNTIME_B;
      const email = entry.userId === 'user-a' ? 'a@example.test' : 'b@example.test';
      keys.set(controlKey, { userId: entry.userId, email });
      hub.runtimeKeys.set(runtimeKey, { userId: entry.userId, email });
      return json(200, {
        controlKey,
        runtimeKey,
        apiUrl: hub.url,
        linkUrl: hub.url,
        user: { id: entry.userId, email, name: entry.userId === 'user-a' ? 'A' : 'B', image: null, plan: 'team' },
      });
    }
    if (url.pathname === '/api/v1/auth/revoke') {
      if (bearer) keys.delete(bearer);
      if (bearer === SESSION_CONTROL_A) hub.runtimeKeys.delete(SESSION_RUNTIME_A);
      if (bearer === SESSION_CONTROL_B) hub.runtimeKeys.delete(SESSION_RUNTIME_B);
      return json(200, { ok: true });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  hub.url = `http://127.0.0.1:${address.port}`;
  hub.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return hub;
}
