/**
 * GitHub Copilot wire constants, shared by the device flow, the bearer
 * exchange, the model catalog and the pass-through proxy.
 *
 * Client id and headers are the ones ci-agent (and cc-switch before it) use:
 * the VS Code OAuth app, pre-registered for the Copilot device flow, and the
 * editor identity Copilot's API requires on every call.
 */
export const COPILOT_GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
export const COPILOT_OAUTH_SCOPE = 'read:user';
export const COPILOT_EDITOR_VERSION = 'vscode/1.110.1';
export const COPILOT_INTEGRATION_ID = 'vscode-chat';
export const COPILOT_USER_AGENT = 'GitHubCopilotChat/0.32.4';
export const COPILOT_DEFAULT_API_BASE = 'https://api.githubcopilot.com';

/** Refresh the ~30-minute Copilot bearer this long before its reported expiry. */
export const COPILOT_BEARER_REFRESH_BUFFER_MS = 60_000;

export interface CopilotEndpoints {
  /** `https://github.com` — device code + OAuth token. */
  github: string;
  /** `https://api.github.com` — `/user`, `copilot_internal/v2/token`. */
  githubApi: string;
  /**
   * Overrides the inference base the token response names. Tests only; in
   * production the account's `endpoints.api` (validated) is authoritative.
   */
  copilotApi?: string;
}

export const DEFAULT_COPILOT_ENDPOINTS: CopilotEndpoints = {
  github: 'https://github.com',
  githubApi: 'https://api.github.com',
};

/** Headers Copilot requires on inference and catalog calls. */
export function copilotRequestHeaders(bearer: string): Record<string, string> {
  return {
    authorization: `Bearer ${bearer}`,
    'editor-version': COPILOT_EDITOR_VERSION,
    'copilot-integration-id': COPILOT_INTEGRATION_ID,
    'user-agent': COPILOT_USER_AGENT,
  };
}

/**
 * The token response names the inference host (`endpoints.api`, e.g. an
 * enterprise `api.<tenant>.githubcopilot.com`). Only an https URL on a
 * `githubcopilot.com` host is honoured, so a malformed response can never
 * point the proxy — which attaches the bearer — at another host.
 */
export function copilotApiBaseFrom(raw: unknown): string {
  if (typeof raw !== 'string') return COPILOT_DEFAULT_API_BASE;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return COPILOT_DEFAULT_API_BASE;
    if (host !== 'githubcopilot.com' && !host.endsWith('.githubcopilot.com')) return COPILOT_DEFAULT_API_BASE;
    return `https://${host}${url.pathname.replace(/\/+$/u, '')}`;
  } catch {
    return COPILOT_DEFAULT_API_BASE;
  }
}
