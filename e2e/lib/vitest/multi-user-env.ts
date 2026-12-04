// Shared multi-user daemon env for the F10c/F10d e2e suites. Factored from
// tests/auth/multi-user-principal.test.ts so every multi-user spec boots the
// daemon the same way: NO `OD_WORKSPACE_CONTEXT_SOURCE` (multi-user forces the
// native Hub source) and no daemon-wide Hub control identity.

import type { FakeCollabHub } from '../playwright/fake-collab-hub.ts';

export const MULTI_USER_ENC_KEY = '11'.repeat(32);

export function multiUserDaemonEnv(
  hub: Pick<FakeCollabHub, 'url' | 'allowRedirectOrigin'>,
  webPort: number,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const webOrigin = `http://127.0.0.1:${webPort}`;
  hub.allowRedirectOrigin(webOrigin);
  return {
    OD_MULTI_USER: '1',
    OD_HUB_URL: hub.url,
    OD_PUBLIC_ORIGIN: webOrigin,
    OD_ALLOWED_ORIGINS: webOrigin,
    OD_SESSION_ENC_KEY: MULTI_USER_ENC_KEY,
    OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
    OD_PRINCIPAL_CACHE_MS: '1000',
    // Preflight refuses shared provider keys in the daemon env; a developer
    // shell may carry them. Multi-user also never reads these two.
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
    OD_WORKSPACE_CONTEXT_SOURCE: undefined,
    OD_API_TOKEN: undefined,
    OD_DISABLE_API_AUTH: undefined,
    ...extra,
  };
}
