import { randomBytes } from 'node:crypto';

import type { FeishuConfig } from './config.js';
import { createFeishuHttp, FeishuUnavailableError, type FeishuHttp } from './feishu-client.js';
import type { FeishuTenantBrand } from './feishu-link-store.js';

/**
 * QR linking through Feishu's app-registration device flow (docs/next/feishu.md
 * §3a). Not in Feishu's public docs; the shape here follows the official SDKs
 * (`larksuite/node-sdk` scene/registration, `oapi-sdk-go`, `larksuite/cli`)
 * and our own clawos implementation:
 *
 *   POST {accounts}/oauth/v1/app/registration
 *     action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id tenant_brand
 *     → device_code, verification_uri_complete, expires_in, interval
 *   POST … action=poll&device_code=…
 *     → authorization_pending | slow_down | expired_token | access_denied | …
 *     → success: client_id, client_secret, user_info.{open_id, tenant_brand}
 *
 * The scan creates a "personal agent" app owned by the scanner; its
 * client_secret is that user's bot credential. The device code and the secret
 * never leave the hub: a session view carries the QR URL (what the user scans)
 * and a status word only.
 */

export interface RegistrationBegin {
  deviceCode: string;
  verificationUriComplete: string;
  expiresInSec: number;
  intervalSec: number;
}

export interface RegistrationPoll {
  clientId: string | null;
  clientSecret: string | null;
  openId: string | null;
  tenantBrand: FeishuTenantBrand | null;
  error: string | null;
}

const REGISTRATION_PATH = '/oauth/v1/app/registration';
const TIMEOUT_MS = 10_000;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export class FeishuRegistrationClient {
  private readonly http: FeishuHttp;

  constructor(http?: FeishuHttp, httpsProxy: string | null = null, proxyToken: string | null = null) {
    this.http = http ?? createFeishuHttp(httpsProxy, proxyToken);
  }

  async begin(accountsUrl: string): Promise<RegistrationBegin> {
    const body = await this.post(accountsUrl, {
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    });
    const deviceCode = str(body.device_code);
    const uri = str(body.verification_uri_complete);
    if (!deviceCode || !uri || !/^https?:\/\//.test(uri)) throw new FeishuUnavailableError('registration begin without device_code');
    return {
      deviceCode,
      verificationUriComplete: uri,
      // The live API answers `expires_in`; clawos read `expire_in`. Accept both, default 600 s.
      expiresInSec: positiveInt(body.expires_in ?? body.expire_in, 600),
      intervalSec: positiveInt(body.interval, 5),
    };
  }

  async poll(accountsUrl: string, deviceCode: string): Promise<RegistrationPoll> {
    const body = await this.post(accountsUrl, { action: 'poll', device_code: deviceCode });
    const userInfo = body.user_info && typeof body.user_info === 'object' ? (body.user_info as Record<string, unknown>) : null;
    const brand = str(userInfo?.tenant_brand);
    return {
      clientId: str(body.client_id),
      clientSecret: str(body.client_secret),
      openId: str(userInfo?.open_id),
      tenantBrand: brand === 'lark' ? 'lark' : brand === 'feishu' ? 'feishu' : null,
      error: str(body.error),
    };
  }

  private async post(accountsUrl: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    let response;
    try {
      response = await this.http(new URL(REGISTRATION_PATH, accountsUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        timeoutMs: TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof FeishuUnavailableError) throw error;
      throw new FeishuUnavailableError(error instanceof Error ? error.name : 'network');
    }
    // Pending/denied answers come with 4xx and a JSON body; only 5xx is an outage.
    if (response.status >= 500) throw new FeishuUnavailableError(`http ${response.status}`);
    const body = response.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FeishuUnavailableError('non-object response');
    return body as Record<string, unknown>;
  }
}

/** Scan pages Feishu may hand out (live probe: `https://open.feishu.cn/page/launcher`; Lark: `open.larksuite.com`). */
export const ONBOARD_QR_HOSTS: readonly string[] = ['open.feishu.cn', 'open.larksuite.com'];

/**
 * QR URL: Feishu's `verification_uri_complete` with `from=onboard` (as clawos
 * does) plus the scan page's `name`/`desc` (SDK README), so the scanner sees
 * whose Design Loom account the new app is for. Anything not on an https
 * Feishu/Lark scan host is refused: the QR content must never point elsewhere.
 */
export function onboardQrUrl(verificationUriComplete: string, label: string | null = null): string {
  const url = new URL(verificationUriComplete);
  if (url.protocol !== 'https:' || !ONBOARD_QR_HOSTS.includes(url.hostname)) throw new FeishuUnavailableError('registration returned an unexpected scan URL');
  url.searchParams.set('from', 'onboard');
  if (label) {
    url.searchParams.set('name', label.slice(0, 64));
    url.searchParams.set('desc', `${label.slice(0, 64)} — Feishu link for Design Loom`);
  }
  return url.toString();
}

/** `storing`: Feishu answered with the credential and the hub is saving it; it cannot be cancelled any more. */
export type FeishuOnboardStatus = 'pending' | 'storing' | 'completed' | 'expired' | 'failed' | 'cancelled';

export type FeishuOnboardFailure = 'linked_elsewhere' | 'denied' | 'no_open_id' | 'feishu_error';

/** Wire view of a session; mirrored by `FeishuOnboardSession` in contracts. */
export interface FeishuOnboardView {
  id: string;
  status: FeishuOnboardStatus;
  /** Present while pending: what the QR code encodes. */
  qrUrl: string | null;
  expiresAt: string;
  intervalSec: number;
  error: FeishuOnboardFailure | null;
}

export interface FeishuOnboardResult {
  clientId: string;
  clientSecret: string;
  openId: string;
  tenantBrand: FeishuTenantBrand;
}

interface Session {
  id: string;
  userId: string;
  deviceCode: string;
  accountsUrl: string;
  brand: FeishuTenantBrand;
  switched: boolean;
  intervalMs: number;
  expiresAtMs: number;
  qrUrl: string;
  status: FeishuOnboardStatus;
  error: FeishuOnboardFailure | null;
  cancelTimer: (() => void) | null;
  /** Bumped on every state change so a stale poll cannot act. */
  generation: number;
}

/** Runs `fn` after `ms`; returns a cancel. `fn`'s promise settles when that poll step is done. */
export type Schedule = (fn: () => Promise<void>, ms: number) => () => void;

export const defaultSchedule: Schedule = (fn, ms) => {
  // `step` handles its own failures; this catch is the last line so a bug can never become an unhandled rejection.
  const timer = setTimeout(() => void fn().catch(() => undefined), ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

const SLOW_DOWN_STEP_MS = 5_000;
const MAX_INTERVAL_MS = 60_000;
/** A QR code lives at most this long, whatever Feishu answers (it offered 3600 s in a probe). */
export const ONBOARD_MAX_LIFETIME_MS = 10 * 60_000;
/** Per-user budget for starting sessions: each start makes a Feishu call and a new scan page. */
export const ONBOARD_STARTS_PER_WINDOW = 10;
export const ONBOARD_START_WINDOW_MS = 10 * 60_000;

export class FeishuOnboardRateLimitedError extends Error {
  constructor(readonly retryAfterSec: number) {
    super('feishu onboard rate limited');
    this.name = 'FeishuOnboardRateLimitedError';
  }
}

export interface FeishuOnboardServiceDeps {
  config: FeishuConfig;
  registration?: FeishuRegistrationClient;
  /** Store the link; `linked_elsewhere` when the open_id belongs to another user. */
  complete: (userId: string, result: FeishuOnboardResult) => Promise<'ok' | 'linked_elsewhere'>;
  now: () => Date;
  schedule?: Schedule;
  log: (line: string) => void;
}

/**
 * One live session per user, polled by the hub at Feishu's interval until it
 * completes, expires or fails; the browser and `od feishu link` only read the
 * session's status. Hub-process memory: a restart drops pending sessions
 * (the user generates a new QR code).
 */
export class FeishuOnboardService {
  private readonly sessions = new Map<string, Session>();
  private readonly starts = new Map<string, number[]>();
  private readonly registration: FeishuRegistrationClient;
  private readonly schedule: Schedule;

  constructor(private readonly deps: FeishuOnboardServiceDeps) {
    this.registration = deps.registration ?? new FeishuRegistrationClient(undefined, deps.config.httpsProxy, deps.config.proxyToken);
    this.schedule = deps.schedule ?? defaultSchedule;
  }

  get enabled(): boolean {
    return this.deps.config.onboard;
  }

  /** Per-user start budget; throws when spent. */
  private takeStart(userId: string): void {
    const nowMs = this.deps.now().getTime();
    const recent = (this.starts.get(userId) ?? []).filter((at) => nowMs - at < ONBOARD_START_WINDOW_MS);
    if (recent.length >= ONBOARD_STARTS_PER_WINDOW) {
      this.starts.set(userId, recent);
      throw new FeishuOnboardRateLimitedError(Math.max(1, Math.ceil((recent[0]! + ONBOARD_START_WINDOW_MS - nowMs) / 1000)));
    }
    recent.push(nowMs);
    this.starts.set(userId, recent);
  }

  /**
   * `label` (e.g. `Design Loom · @alice`) is shown on Feishu's scan page.
   * @throws FeishuUnavailableError, FeishuOnboardRateLimitedError
   */
  async begin(userId: string, label: string | null = null): Promise<FeishuOnboardView> {
    this.takeStart(userId);
    const begun = await this.registration.begin(this.deps.config.accountsUrl);
    const qrUrl = onboardQrUrl(begun.verificationUriComplete, label);
    this.stop(this.sessions.get(userId), 'cancelled');
    const session: Session = {
      id: randomBytes(16).toString('hex'),
      userId,
      deviceCode: begun.deviceCode,
      accountsUrl: this.deps.config.accountsUrl,
      brand: 'feishu',
      switched: false,
      intervalMs: begun.intervalSec * 1000,
      expiresAtMs: this.deps.now().getTime() + Math.min(begun.expiresInSec * 1000, ONBOARD_MAX_LIFETIME_MS),
      qrUrl,
      status: 'pending',
      error: null,
      cancelTimer: null,
      generation: 0,
    };
    this.sessions.set(userId, session);
    this.arm(session);
    return this.view(session);
  }

  get(userId: string, id: string): FeishuOnboardView | null {
    const session = this.sessions.get(userId);
    return session && session.id === id ? this.view(session) : null;
  }

  cancel(userId: string, id: string): FeishuOnboardView | null {
    const session = this.sessions.get(userId);
    if (!session || session.id !== id) return null;
    if (session.status === 'pending') this.stop(session, 'cancelled');
    return this.view(session);
  }

  /** Stop every timer (hub shutdown). */
  close(): void {
    for (const session of this.sessions.values()) this.stop(session, 'cancelled');
  }

  private view(session: Session): FeishuOnboardView {
    return {
      id: session.id,
      status: session.status,
      qrUrl: session.status === 'pending' ? session.qrUrl : null,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      intervalSec: Math.round(session.intervalMs / 1000),
      error: session.error,
    };
  }

  private stop(session: Session | undefined, status: FeishuOnboardStatus, error: FeishuOnboardFailure | null = null): void {
    if (!session || session.status !== 'pending') return;
    session.cancelTimer?.();
    session.cancelTimer = null;
    session.status = status;
    session.error = error;
    session.generation += 1;
  }

  private arm(session: Session): void {
    const generation = session.generation;
    session.cancelTimer = this.schedule(() => this.step(session, generation), session.intervalMs);
  }

  private async step(session: Session, generation: number): Promise<void> {
    if (session.status !== 'pending' || session.generation !== generation) return;
    session.cancelTimer = null;
    if (this.deps.now().getTime() >= session.expiresAtMs) return this.stop(session, 'expired');
    let polled: RegistrationPoll;
    try {
      polled = await this.registration.poll(session.accountsUrl, session.deviceCode);
    } catch (error) {
      // Transient (network, 5xx): keep polling until the deadline.
      this.deps.log(`[od-hub] feishu onboard poll failed user=${session.userId} reason=${error instanceof FeishuUnavailableError ? error.reason : 'error'}`);
      if (session.status === 'pending' && session.generation === generation) this.arm(session);
      return;
    }
    if (session.status !== 'pending' || session.generation !== generation) return;
    const hasCredentials = Boolean(polled.clientId && polled.clientSecret);
    if (!session.switched && polled.tenantBrand === 'lark' && !hasCredentials) {
      // A Lark tenant: the rest of the flow lives on the Lark accounts host.
      session.switched = true;
      session.brand = 'lark';
      session.accountsUrl = this.deps.config.larkAccountsUrl;
      this.deps.log(`[od-hub] feishu onboard switched to lark user=${session.userId}`);
      return this.arm(session);
    }
    if (hasCredentials) {
      if (!polled.openId) return this.stop(session, 'failed', 'no_open_id');
      session.generation += 1;
      // A cancel arriving now must not be reported as a cancel that then links anyway.
      session.status = 'storing';
      let outcome: 'ok' | 'linked_elsewhere';
      try {
        outcome = await this.deps.complete(session.userId, {
          clientId: polled.clientId!,
          clientSecret: polled.clientSecret!,
          openId: polled.openId,
          tenantBrand: polled.tenantBrand ?? session.brand,
        });
      } catch (error) {
        // Storing failed (constraint, busy database, audit write): the session
        // ends as a failure the user can retry; only the error's name is logged.
        this.deps.log(`[od-hub] feishu onboard store failed user=${session.userId} error=${error instanceof Error ? error.name : 'unknown'}`);
        session.status = 'failed';
        session.error = 'feishu_error';
        return;
      }
      session.status = outcome === 'ok' ? 'completed' : 'failed';
      session.error = outcome === 'ok' ? null : 'linked_elsewhere';
      return;
    }
    switch (polled.error) {
      case null:
      case 'authorization_pending':
        return this.arm(session);
      case 'slow_down':
        session.intervalMs = Math.min(session.intervalMs + SLOW_DOWN_STEP_MS, MAX_INTERVAL_MS);
        return this.arm(session);
      case 'expired_token':
      case 'invalid_grant':
        return this.stop(session, 'expired');
      case 'access_denied':
        return this.stop(session, 'failed', 'denied');
      default:
        this.deps.log(`[od-hub] feishu onboard failed user=${session.userId} error=${polled.error.slice(0, 64)}`);
        return this.stop(session, 'failed', 'feishu_error');
    }
  }
}
