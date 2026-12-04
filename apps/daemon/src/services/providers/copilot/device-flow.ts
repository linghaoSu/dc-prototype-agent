/**
 * GitHub device flow (RFC 8628) for a Copilot credential.
 *
 * The GitHub `device_code` is a bearer for the pending authorization, so it
 * never leaves the daemon: `start` keeps it in memory under an opaque
 * `flowId` bound to the requesting user, and `poll` takes that id. On success
 * the GitHub OAuth token goes straight into the `SecretStore`; the caller only
 * ever sees the resulting `secretRef`, the login and a fingerprint.
 *
 * Poll state machine:
 *   authorization_pending → pending
 *   slow_down             → pending, interval += 5s (RFC 8628 §3.5)
 *   expired_token / past expiresAt → expired (flow dropped)
 *   access_denied         → denied (flow dropped)
 *   access_token          → authorized (flow dropped, token stored)
 * A poll that arrives before the interval elapsed, or while another poll of
 * the same flow is in flight, answers `pending` without calling GitHub.
 */
import { randomBytes } from 'node:crypto';

import type { CopilotDevicePollResponse, CopilotDeviceStartResponse } from '@open-design/contracts';

/**
 * Daemon-internal poll outcome. On success the GitHub token sits in the
 * staging `SecretStore` under `secretRef`; the HTTP route adopts it into a
 * P1 `kind:'copilot'` credential and answers the contract shape.
 */
export type CopilotDeviceFlowOutcome =
  | Exclude<CopilotDevicePollResponse, { status: 'authorized' }>
  | { status: 'authorized'; secretRef: string; login: string | null; fingerprint: string };

import { ProviderError, PROVIDER_HTTP_TIMEOUT_MS, numberField, readJsonObject, stringField, unreachable } from '../errors.js';
import { secretFingerprint, type SecretStore } from '../secret-store.js';
import { COPILOT_GITHUB_CLIENT_ID, COPILOT_OAUTH_SCOPE, COPILOT_USER_AGENT, DEFAULT_COPILOT_ENDPOINTS, type CopilotEndpoints } from './constants.js';

interface PendingFlow {
  owner: string | null;
  deviceCode: string;
  intervalMs: number;
  expiresAtMs: number;
  nextPollAtMs: number;
  inFlight: boolean;
}

export interface CopilotDeviceFlowDeps {
  secrets: SecretStore;
  fetch?: typeof fetch | undefined;
  now?: () => number;
  endpoints?: CopilotEndpoints;
  /** Upper bound on concurrent pending flows across all users. */
  maxPending?: number;
}

export interface CopilotDeviceFlows {
  start(owner: string | null): Promise<CopilotDeviceStartResponse>;
  poll(owner: string | null, flowId: string): Promise<CopilotDeviceFlowOutcome>;
  /** Test/diagnostic view. */
  pendingCount(): number;
}

export function createCopilotDeviceFlows(deps: CopilotDeviceFlowDeps): CopilotDeviceFlows {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const endpoints = deps.endpoints ?? DEFAULT_COPILOT_ENDPOINTS;
  const maxPending = deps.maxPending ?? 64;
  const flows = new Map<string, PendingFlow>();

  const prune = () => {
    const at = now();
    for (const [id, flow] of flows) if (flow.expiresAtMs <= at) flows.delete(id);
  };

  const postGitHub = async (pathname: string, body: Record<string, string>, context: string) => {
    let response: Response;
    try {
      response = await doFetch(`${endpoints.github}${pathname}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': COPILOT_USER_AGENT },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      throw unreachable(context, error);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new ProviderError('PROVIDER_UNREACHABLE', `${context}: GitHub answered HTTP ${response.status}`);
    }
    return { response, body: await readJsonObject(response, context) };
  };

  const fetchLogin = async (githubToken: string): Promise<string | null> => {
    try {
      const response = await doFetch(`${endpoints.githubApi}/user`, {
        headers: { authorization: `token ${githubToken}`, accept: 'application/json', 'user-agent': COPILOT_USER_AGENT },
        redirect: 'error',
        signal: AbortSignal.timeout(PROVIDER_HTTP_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      return stringField(await readJsonObject(response, 'GitHub user lookup'), 'login') ?? null;
    } catch {
      // Display metadata only: a failed lookup must not lose the token.
      return null;
    }
  };

  return {
    async start(owner) {
      prune();
      if (flows.size >= maxPending) {
        throw new ProviderError('PROVIDER_UNREACHABLE', 'Too many GitHub authorizations are pending; retry shortly.', { status: 429 });
      }
      const { response, body } = await postGitHub('/login/device/code', { client_id: COPILOT_GITHUB_CLIENT_ID, scope: COPILOT_OAUTH_SCOPE }, 'GitHub device code request');
      const deviceCode = stringField(body, 'device_code');
      const userCode = stringField(body, 'user_code');
      const verificationUri = stringField(body, 'verification_uri');
      if (!response.ok || !deviceCode || !userCode || !verificationUri) {
        throw new ProviderError('PROVIDER_AUTH_FAILED', `GitHub refused the device code request (HTTP ${response.status})`);
      }
      const interval = Math.max(1, Math.round(numberField(body, 'interval') ?? 5));
      const expiresIn = Math.max(1, Math.round(numberField(body, 'expires_in') ?? 900));
      const flowId = `cdf_${randomBytes(18).toString('base64url')}`;
      const at = now();
      flows.set(flowId, {
        owner,
        deviceCode,
        intervalMs: interval * 1000,
        expiresAtMs: at + expiresIn * 1000,
        nextPollAtMs: at + interval * 1000,
        inFlight: false,
      });
      return { flowId, userCode, verificationUri, expiresIn, interval };
    },

    async poll(owner, flowId) {
      const flow = flows.get(flowId);
      // Another user's flow is indistinguishable from an unknown one.
      if (!flow || flow.owner !== owner) {
        throw new ProviderError('NOT_FOUND', 'Unknown or finished authorization; start a new connection.');
      }
      const at = now();
      if (flow.expiresAtMs <= at) {
        flows.delete(flowId);
        return { status: 'expired' };
      }
      const interval = Math.ceil(flow.intervalMs / 1000);
      if (flow.inFlight || at < flow.nextPollAtMs) return { status: 'pending', interval };
      flow.inFlight = true;
      try {
        const { body } = await postGitHub('/login/oauth/access_token', {
          client_id: COPILOT_GITHUB_CLIENT_ID,
          device_code: flow.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }, 'GitHub token poll');
        const error = stringField(body, 'error');
        if (error === 'authorization_pending' || error === 'slow_down') {
          if (error === 'slow_down') flow.intervalMs += 5_000;
          flow.nextPollAtMs = now() + flow.intervalMs;
          return { status: 'pending', interval: Math.ceil(flow.intervalMs / 1000) };
        }
        if (error === 'expired_token') {
          flows.delete(flowId);
          return { status: 'expired' };
        }
        if (error === 'access_denied') {
          flows.delete(flowId);
          return { status: 'denied' };
        }
        if (error) {
          flows.delete(flowId);
          throw new ProviderError('PROVIDER_AUTH_FAILED', 'GitHub authorization failed; start a new connection.');
        }
        const githubToken = stringField(body, 'access_token');
        if (!githubToken) throw new ProviderError('PROVIDER_AUTH_FAILED', 'GitHub returned an incomplete authorization response.');
        flows.delete(flowId);
        const login = await fetchLogin(githubToken);
        const secretRef = await deps.secrets.put({ kind: 'copilot-github-token', owner, value: githubToken });
        return { status: 'authorized', secretRef, login, fingerprint: secretFingerprint(githubToken) };
      } finally {
        flow.inFlight = false;
      }
    },

    pendingCount() {
      prune();
      return flows.size;
    },
  };
}
