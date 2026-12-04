/**
 * The PERSONAL layer of the run-preference chain on a multi-user daemon
 * (`specs/current/run-preferences.md`): the user's default runner and, per
 * runner, model / reasoning live in their hub user settings
 * (`defaultAgentId`, `agentModels`), which the daemon reads as `personal`.
 * They must never reach the daemon's shared app-config — that is the
 * admin-only SYSTEM layer every user inherits. Single-user keeps both in the
 * same app-config, so none of this applies there.
 */
import type { HubUserSettingsDoc } from '@open-design/contracts';

import type { AppConfig } from '../../types';
import { getUserAccountSnapshot, putSettings, refreshUserAccount } from '../account/use-user-account';

type PersonalFields = Pick<AppConfig, 'agentId' | 'agentModels'>;

/** Key-order-insensitive equality for the small agentModels map. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return (a ?? null) === (b ?? null);
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Did this edit change the personal runner or the per-runner model / reasoning map? */
export function personalRunPreferencesChanged(previous: PersonalFields, next: PersonalFields): boolean {
  return (previous.agentId ?? null) !== (next.agentId ?? null) || !sameJson(previous.agentModels ?? {}, next.agentModels ?? {});
}

/**
 * The hub settings document after a Personal edit from `previous` to `next`.
 * Only what the edit CHANGED is written — the runner only when the user picked
 * one, a runner's model / reasoning only when that entry changed — and a value
 * equal to the system's is removed rather than stored, so the user inherits the
 * system default again and a later admin change to it is not hidden behind a
 * stale personal copy. Every other field of `doc` is kept.
 */
export function hubSettingsWithPersonalRunPreferences(
  doc: HubUserSettingsDoc,
  previous: PersonalFields,
  next: PersonalFields,
  system: PersonalFields | null,
): HubUserSettingsDoc {
  const out: HubUserSettingsDoc = { ...doc, agentModels: { ...(doc.agentModels ?? {}) } };
  if ((previous.agentId ?? null) !== (next.agentId ?? null)) {
    if (next.agentId && next.agentId !== (system?.agentId ?? null)) out.defaultAgentId = next.agentId;
    else delete out.defaultAgentId;
  }
  const before = previous.agentModels ?? {};
  const after = next.agentModels ?? {};
  for (const agent of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (sameJson(before[agent], after[agent])) continue;
    const entry = after[agent];
    if (!entry || sameJson(entry, system?.agentModels?.[agent])) delete out.agentModels[agent];
    else out.agentModels[agent] = { ...entry } as Record<string, unknown>;
  }
  return out;
}

/**
 * Save a Personal edit to the signed-in user's hub settings (revision CAS
 * through the account store). A revision conflict refetches and retries once
 * against the fresh document; a second conflict throws, so the caller reports
 * the save as failed instead of silently dropping it.
 */
export async function writePersonalRunPreferences(previous: PersonalFields, next: PersonalFields, system: PersonalFields | null): Promise<void> {
  if (!getUserAccountSnapshot().data) await refreshUserAccount();
  const write = () => putSettings((doc) => hubSettingsWithPersonalRunPreferences(doc, previous, next, system));
  if (await write()) return;
  await refreshUserAccount();
  if (await write()) return;
  throw new Error('Your personal runner and model could not be saved: the settings changed elsewhere. Try again.');
}

/**
 * The config the Personal panel and composer start from on a multi-user
 * daemon: the system values app-config supplied, overlaid with what the user
 * saved in their hub settings. A user who never saved one keeps the system
 * value. Returns `config` itself when nothing changes.
 */
export function overlayPersonalRunPreferences<T extends PersonalFields>(config: T, settings: Pick<HubUserSettingsDoc, 'defaultAgentId' | 'agentModels'> | null | undefined): T {
  if (!settings) return config;
  const agentId = typeof settings.defaultAgentId === 'string' && settings.defaultAgentId ? settings.defaultAgentId : config.agentId;
  const saved = settings.agentModels && typeof settings.agentModels === 'object' ? settings.agentModels : {};
  const agentModels = Object.keys(saved).length > 0
    ? { ...(config.agentModels ?? {}), ...(saved as NonNullable<AppConfig['agentModels']>) }
    : config.agentModels;
  if (agentId === config.agentId && sameJson(agentModels ?? {}, config.agentModels ?? {})) return config;
  return { ...config, agentId, agentModels };
}
