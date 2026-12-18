/**
 * P3 — pure view math for credentials and Runner bindings. No React, no fetch.
 *
 * The runner ⇄ credential fit mirrors the daemon's
 * `services/credentials/agents.ts` (`credentialFitsRunner`) so the binding
 * dropdown only offers credentials the PUT would accept; the daemon stays the
 * authority and still refuses a misfit.
 */
import {
  CREDENTIAL_RUNNERS,
  CUSTOM_PROVIDER_RUNNERS,
  HUB_CREDENTIAL_FILE_TABLE,
  type CredentialBindingView,
  type CredentialKind,
  type CredentialRunner,
  type CredentialSummary,
  type CustomProviderMethod,
} from '@open-design/contracts';

export const RUNNER_LABELS: Record<CredentialRunner, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  'cursor-agent': 'Cursor',
  antigravity: 'Antigravity',
};

export function runnerLabel(runner: string): string {
  return (RUNNER_LABELS as Record<string, string>)[runner] ?? runner;
}

/**
 * Env names a native API key may be injected as, per runner (daemon
 * `credentialEnvNamesForAgent`); the first is the default.
 */
export const API_KEY_ENV_NAMES: Partial<Record<CredentialRunner, readonly string[]>> = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  'cursor-agent': ['CURSOR_API_KEY'],
  antigravity: ['GEMINI_API_KEY'],
};

export const API_KEY_RUNNERS: readonly CredentialRunner[] = CREDENTIAL_RUNNERS.filter((r) => (API_KEY_ENV_NAMES[r]?.length ?? 0) > 0);

/** Runners whose login file can back a `native-login-json` credential, with that file's key. */
export const LOGIN_JSON_RUNNERS: ReadonlyArray<{ runner: CredentialRunner; fileKey: string }> = HUB_CREDENTIAL_FILE_TABLE
  .filter((row) => row.method === 'oauth_file' && (CREDENTIAL_RUNNERS as readonly string[]).includes(row.agent))
  .map((row) => ({ runner: row.agent as CredentialRunner, fileKey: row.fileKey }));

export function isProviderKind(kind: CredentialKind): boolean {
  return kind === 'copilot' || kind === 'custom-provider';
}

function customMethod(credential: Pick<CredentialSummary, 'settings'>): CustomProviderMethod | null {
  const method = credential.settings?.method;
  return typeof method === 'string' && method in CUSTOM_PROVIDER_RUNNERS ? (method as CustomProviderMethod) : null;
}

/** Runners a credential can drive (what the list shows under "Runners"). */
export function credentialRunners(credential: Pick<CredentialSummary, 'kind' | 'agents' | 'envName' | 'origin' | 'settings'>): CredentialRunner[] {
  return CREDENTIAL_RUNNERS.filter((runner) => credentialFitsRunner(credential, runner));
}

export function credentialFitsRunner(
  credential: Pick<CredentialSummary, 'kind' | 'agents' | 'envName' | 'origin' | 'settings'>,
  runner: string,
): boolean {
  switch (credential.kind) {
    case 'copilot':
      return runner === 'codex' || runner === 'claude';
    case 'custom-provider': {
      const method = customMethod(credential);
      return method ? (CUSTOM_PROVIDER_RUNNERS[method] as readonly string[]).includes(runner) : runner === 'codex' || runner === 'claude';
    }
    case 'native-login-json':
      return credential.agents.includes(runner) && LOGIN_JSON_RUNNERS.some((r) => r.runner === runner);
    case 'native-api-key': {
      const names = API_KEY_ENV_NAMES[runner as CredentialRunner] ?? [];
      const ownsRunner = credential.origin === 'legacy-secret' || credential.agents.includes(runner);
      return ownsRunner && names.length > 0 && (credential.envName === null || names.includes(credential.envName));
    }
    default:
      return false;
  }
}

export type VerificationState = 'ok' | 'failed' | 'never';

export function verificationState(credential: Pick<CredentialSummary, 'verification'>): VerificationState {
  if (credential.verification.ok === true) return 'ok';
  if (credential.verification.ok === false) return 'failed';
  return 'never';
}

/** A Copilot / custom credential with no successful verification yet still owes a model mapping once bound. */
export function needsModelMapping(kind: CredentialKind): boolean {
  return isProviderKind(kind);
}

/** Paste-only API key grammar shared with ci-agent: no whitespace, quotes or newlines. */
export function apiKeyProblem(value: string): 'empty' | 'whitespace' | null {
  if (value.length === 0) return 'empty';
  if (/[\s"'\\]/u.test(value)) return 'whitespace';
  return null;
}

/** Endpoint grammar for a custom provider: absolute http(s) URL with a path (usually `/v1`). */
export function endpointProblem(value: string): 'empty' | 'invalid' | null {
  const trimmed = value.trim();
  if (!trimmed) return 'empty';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'invalid';
    return null;
  } catch {
    return 'invalid';
  }
}

/**
 * The options of one Runner row's dropdown: what is bound at this scope (in
 * routing order, whoever owns it) followed by the caller's own credentials
 * that fit the runner and are not bound yet.
 */
export interface RunnerOption {
  /** `binding:<id>` for an existing binding, `credential:<id>` for a bindable credential. */
  value: string;
  credentialId: string;
  name: string;
  kind: CredentialKind | null;
  binding: CredentialBindingView | null;
  disabled: boolean;
  mine: boolean;
}

export function runnerOptions(
  runner: string,
  bindings: readonly CredentialBindingView[],
  mine: readonly CredentialSummary[],
  myHubUserId: string | null,
): RunnerOption[] {
  const bound = bindings.filter((b) => b.runner === runner).slice().sort((a, b) => a.order - b.order);
  const options: RunnerOption[] = bound.map((binding) => ({
    value: `binding:${binding.id}`,
    credentialId: binding.credentialId,
    name: binding.credential?.name ?? binding.credentialId,
    kind: binding.credential?.kind ?? null,
    binding,
    disabled: binding.credential === null || binding.credential.status !== 'active',
    mine: binding.credential?.ownerHubUserId === myHubUserId,
  }));
  const boundIds = new Set(bound.map((b) => b.credentialId));
  for (const credential of mine) {
    if (boundIds.has(credential.id) || !credentialFitsRunner(credential, runner)) continue;
    options.push({
      value: `credential:${credential.id}`,
      credentialId: credential.id,
      name: credential.name,
      kind: credential.kind,
      binding: null,
      disabled: credential.status !== 'active',
      mine: true,
    });
  }
  return options;
}

/** The binding that routes at this scope for `runner` (the first by order). */
export function topBinding(runner: string, bindings: readonly CredentialBindingView[]): CredentialBindingView | null {
  return bindings.filter((b) => b.runner === runner).slice().sort((a, b) => a.order - b.order)[0] ?? null;
}

/** Short description of a mapping for a Runner row: `gpt-5.4` or `sonnet-4.6 · haiku: …`. */
export function mappingSummary(mapping: Record<string, string> | null): string | null {
  if (!mapping) return null;
  const main = mapping.model ?? mapping.ANTHROPIC_MODEL ?? null;
  if (!main) return null;
  const extra = Object.entries(mapping).filter(([slot]) => slot !== 'model' && slot !== 'ANTHROPIC_MODEL').length;
  return extra > 0 ? `${main} +${extra}` : main;
}

/** Cross-component signal: a binding or credential changed, so routes and lists should re-read. */
export const CREDENTIALS_CHANGED_EVENT = 'od:credentials-changed';

export function announceCredentialsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CREDENTIALS_CHANGED_EVENT));
}
