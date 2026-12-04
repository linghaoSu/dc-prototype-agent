/**
 * F12b · P5 — the `credential_source` run diagnostic (F11c wire shape, see
 * `packages/contracts/src/api/chat.ts` `CredentialSourceKind`).
 *
 * The SSE provider only parses the frame and hands it to the caller through
 * `onCredentialSource`; this module owns what the web does with it (the P3
 * badge override in the user-account store), so `providers/daemon.ts` never
 * imports a runtime store.
 */
import type { CredentialOrigin, CredentialSourceKind } from '@open-design/contracts';

import type { RunCredentialOrigin } from './credential-badge';
import { noteLoginHealth, noteRunCredentialOrigin } from './use-user-account';

export type CredentialFallbackReason = 'hub_unavailable' | 'hub_auth_rejected';

export interface CredentialSourceDiagnostic {
  source: CredentialSourceKind;
  hubNames: string[];
  localNames: string[];
  unavailable: string[];
  origin: CredentialOrigin;
  fallbackReason?: CredentialFallbackReason;
  hub_reachable?: boolean | null;
}

const SOURCES: ReadonlySet<string> = new Set<CredentialSourceKind>(['hub', 'local', 'hub+local', 'none']);

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** Tolerant parse of a `diagnostic` frame's `data`; `null` when it is not a credential_source frame. */
export function parseCredentialSourceDiagnostic(data: unknown): CredentialSourceDiagnostic | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.type !== 'credential_source') return null;
  if (typeof d.source !== 'string' || !SOURCES.has(d.source)) return null;
  const reason = d.fallbackReason;
  return {
    source: d.source as CredentialSourceKind,
    hubNames: stringList(d.hubNames),
    localNames: stringList(d.localNames),
    unavailable: stringList(d.unavailable),
    origin: d.origin && typeof d.origin === 'object' ? (d.origin as CredentialOrigin) : {},
    ...(reason === 'hub_unavailable' || reason === 'hub_auth_rejected' ? { fallbackReason: reason } : {}),
    hub_reachable: typeof d.hub_reachable === 'boolean' ? d.hub_reachable : null,
  };
}

/** True when the daemon used a key from this device because the hub could not answer. */
export function isLocalFallback(d: CredentialSourceDiagnostic): boolean {
  return d.source === 'local' && d.fallbackReason !== undefined;
}

/**
 * Which badge origin a run reports. Emission is gated daemon-side to runs with a
 * hub in play, so a `local` source there means "the key came from app-config,
 * not the hub" whether or not the hub was reachable.
 */
export function runCredentialOriginFor(d: CredentialSourceDiagnostic): RunCredentialOrigin | null {
  switch (d.source) {
    case 'hub':
    case 'hub+local':
      return 'hub';
    case 'local':
      return 'local-fallback';
    default:
      return null;
  }
}

/** Runtime-layer sink for the provider's `onCredentialSource` handler. */
export function recordRunCredentialSource(agentId: string | null | undefined, d: CredentialSourceDiagnostic): void {
  if (!agentId) return;
  const origin = runCredentialOriginFor(d);
  if (origin) noteRunCredentialOrigin(agentId, origin);
}

/**
 * F15 §6 (M8) — the `login_writeback` run diagnostic. Names only. A `conflict`
 * (the hub row moved under the run) marks the agent's Logins row
 * "Updated elsewhere — re-check"; every other outcome is informational.
 */
export interface LoginWritebackDiagnosticView {
  agent: string;
  fileKey: string;
  outcome: 'ok' | 'conflict' | 'unavailable' | 'deferred' | 'invalid' | 'skipped';
}

const WRITEBACK_OUTCOMES: ReadonlySet<string> = new Set(['ok', 'conflict', 'unavailable', 'deferred', 'invalid', 'skipped']);

/** Tolerant parse; `null` when the frame is not a login_writeback diagnostic. */
export function parseLoginWritebackDiagnostic(data: unknown): LoginWritebackDiagnosticView | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.type !== 'login_writeback') return null;
  if (typeof d.agent !== 'string' || typeof d.fileKey !== 'string' || typeof d.outcome !== 'string' || !WRITEBACK_OUTCOMES.has(d.outcome)) return null;
  return { agent: d.agent, fileKey: d.fileKey, outcome: d.outcome as LoginWritebackDiagnosticView['outcome'] };
}

/** Runtime-layer sink for the provider's `onLoginWriteback` handler. */
export function recordLoginWriteback(d: LoginWritebackDiagnosticView): void {
  if (d.outcome === 'conflict') noteLoginHealth(d.agent, 'conflict');
}
