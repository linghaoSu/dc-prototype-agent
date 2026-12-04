/**
 * Daemon-side runner ⇄ credential compatibility (P1). The hub does not own the
 * agent → env-name table, so the daemon decides which runners a native API key
 * serves and which env name it is injected as.
 */
import {
  CREDENTIAL_RUNNERS,
  PROVIDER_CREDENTIAL_RUNNERS,
  type CredentialKind,
  type CredentialSummary,
} from '@open-design/contracts';

import { credentialEnvNamesForAgent } from '../../app-config.js';
import { loginFileSpecsFor } from '../login-files.js';

/** Runners whose credential env names include `envName`. */
export function runnersForEnvName(envName: string): string[] {
  return CREDENTIAL_RUNNERS.filter((runner) => credentialEnvNamesForAgent(runner).names.includes(envName));
}

/** The env name a native API key is injected as for `runner`: its own, else the runner's primary. */
export function envNameForRunner(runner: string, envName: string | null): string | null {
  const allowed = credentialEnvNamesForAgent(runner);
  if (envName) return allowed.names.includes(envName) ? envName : null;
  return allowed.primary ?? allowed.names[0] ?? null;
}

/**
 * Can a credential of `kind` drive `runner`? Native keys need an env name the
 * runner accepts, native logins need a login-file table entry, providers drive
 * codex and claude only (the P2 `ProviderRuntime.prepare` agent set).
 */
export function credentialFitsRunner(credential: Pick<CredentialSummary, 'kind' | 'agents' | 'envName' | 'origin'>, runner: string): boolean {
  return kindFitsRunner(credential.kind, runner)
    && (credential.kind === 'native-api-key'
      ? (credential.origin === 'legacy-secret' || credential.agents.includes(runner)) && envNameForRunner(runner, credential.envName) !== null
      : credential.kind === 'native-login-json'
        ? credential.agents.includes(runner)
        : true);
}

export function kindFitsRunner(kind: CredentialKind, runner: string): boolean {
  if (kind === 'copilot' || kind === 'custom-provider') return (PROVIDER_CREDENTIAL_RUNNERS as readonly string[]).includes(runner);
  if (kind === 'native-login-json') return loginFileSpecsFor(runner).some((spec) => spec.method === 'oauth_file');
  return credentialEnvNamesForAgent(runner).names.length > 0;
}

/** Fill `agents` of a migration-view secret (the hub leaves it empty). */
export function withDerivedAgents<T extends Pick<CredentialSummary, 'origin' | 'envName' | 'agents'>>(credential: T): T {
  if (credential.origin !== 'legacy-secret' || !credential.envName) return credential;
  return { ...credential, agents: runnersForEnvName(credential.envName) };
}
