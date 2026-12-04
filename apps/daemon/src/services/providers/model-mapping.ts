/**
 * Model mapping for provider-routed runners (ci-agent parity).
 *
 * Codex has one slot (`model`); Claude Code has the main model plus the
 * haiku / sonnet / opus family slots, injected as the env vars Claude Code
 * reads (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL`).
 *
 * A mapping belongs to a Runner binding (P1). Until P1's binding entity
 * lands, `createModelMappingStore` keys rows by an opaque `bindingId` string
 * in its own table; the shape is what P1 will carry.
 *
 * Copilot gets built-in suggestions for unset slots. A custom provider has no
 * suggestions: its main model is required and empty family slots fall back to
 * it. Before a Copilot launch every injected slot must be in the account's
 * catalog — and must be served on the endpoint the runner speaks — so a bad
 * pin fails before the agent starts, naming the model.
 */
import type Database from 'better-sqlite3';

import {
  ClaudeModelMappingSchema,
  CodexModelMappingSchema,
  PROVIDER_MODEL_SLOTS,
  type ProviderAgent,
  type ProviderKind,
  type ProviderModelCatalog,
  type ProviderModelMappingResponse,
} from '@open-design/contracts';

import { ProviderError } from './errors.js';

/** Copilot catalog ids are dot-form for Claude. Every id must be a chat model Copilot serves. */
export const COPILOT_SUGGESTED_MAPPING: Record<ProviderAgent, Record<string, string>> = {
  codex: { model: 'gpt-5' },
  claude: {
    ANTHROPIC_MODEL: 'claude-sonnet-4.5',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4.5',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4.5',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4.5',
  },
};

/** The upstream path each runner speaks through the proxy. */
const RUNNER_ENDPOINT: Record<ProviderAgent, string> = { codex: '/responses', claude: '/v1/messages' };

export function suggestedMapping(runner: ProviderAgent, kind: ProviderKind): Record<string, string> {
  return kind === 'copilot' ? { ...COPILOT_SUGGESTED_MAPPING[runner] } : {};
}

/** Rejects unknown slots and malformed ids; returns only non-empty slots. */
export function parseMapping(runner: ProviderAgent, raw: Record<string, string> | undefined, options: { requireMain: boolean }): Record<string, string> {
  const input = Object.fromEntries(Object.entries(raw ?? {}).filter(([, value]) => typeof value === 'string' && value.trim() !== ''));
  const allowed = new Set<string>(PROVIDER_MODEL_SLOTS[runner]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new ProviderError('BAD_REQUEST', `Unknown ${runner} model slot: ${key}`);
  }
  const main = runner === 'codex' ? 'model' : 'ANTHROPIC_MODEL';
  if (!(main in input)) {
    if (options.requireMain) throw new ProviderError('BAD_REQUEST', `The ${runner} main model is required.`);
    for (const [key, value] of Object.entries(input)) {
      if (!/^[^\s"'\\]{1,128}$/u.test(value)) throw new ProviderError('BAD_REQUEST', `Invalid model id in ${key}.`);
    }
    return input;
  }
  const schema = runner === 'codex' ? CodexModelMappingSchema : ClaudeModelMappingSchema;
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ProviderError('BAD_REQUEST', `Invalid ${runner} model mapping: ${parsed.error.issues[0]?.message ?? 'bad value'}`);
  return parsed.data as Record<string, string>;
}

/** What a launch injects: stored values over suggestions; custom family slots fall back to the main model. */
export function effectiveMapping(runner: ProviderAgent, kind: ProviderKind, stored: Record<string, string> | undefined): Record<string, string> {
  const merged = { ...suggestedMapping(runner, kind), ...parseMapping(runner, stored, { requireMain: kind === 'custom' }) };
  if (runner === 'claude') {
    for (const slot of PROVIDER_MODEL_SLOTS.claude) merged[slot] ??= merged.ANTHROPIC_MODEL!;
  }
  return merged;
}

/**
 * Every injected slot must be in the catalog; for Copilot, a model whose
 * catalog entry names its endpoints must serve the runner's endpoint.
 */
export function assertMappingInCatalog(runner: ProviderAgent, mapping: Record<string, string>, catalog: ProviderModelCatalog): void {
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  const problems: string[] = [];
  for (const [slot, id] of Object.entries(mapping)) {
    const model = byId.get(id);
    if (!model) {
      problems.push(`${slot}=${id} is not in this account's model catalog`);
    } else if (catalog.kind === 'copilot' && model.supportedEndpoints.length > 0 && !model.supportedEndpoints.includes(RUNNER_ENDPOINT[runner])) {
      problems.push(`${slot}=${id} is not served on ${RUNNER_ENDPOINT[runner]}, which ${runner === 'codex' ? 'Codex' : 'Claude Code'} requires`);
    }
  }
  if (catalog.models.length === 0) problems.push('the account catalog lists no chat models');
  if (problems.length > 0) {
    throw new ProviderError('PROVIDER_MODEL_UNAVAILABLE', `Unavailable models: ${[...new Set(problems)].join('; ')}. Change the model mapping.`);
  }
}

export interface StoredModelMapping {
  bindingId: string;
  runner: ProviderAgent;
  mapping: Record<string, string>;
  updatedAt: number;
  updatedBy: string | null;
}

export interface ModelMappingStore {
  get(bindingId: string): StoredModelMapping | null;
  put(input: { bindingId: string; runner: ProviderAgent; mapping: Record<string, string>; updatedBy: string | null }): StoredModelMapping;
  delete(bindingId: string): void;
}

export function createModelMappingStore(db: Database.Database, now: () => number = Date.now): ModelMappingStore {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_model_mappings (
    binding_id TEXT PRIMARY KEY,
    runner TEXT NOT NULL,
    mapping_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT
  )`);
  const select = db.prepare('SELECT binding_id, runner, mapping_json, updated_at, updated_by FROM provider_model_mappings WHERE binding_id = ?');
  const upsert = db.prepare(`INSERT INTO provider_model_mappings (binding_id, runner, mapping_json, updated_at, updated_by)
    VALUES (@bindingId, @runner, @mapping, @updatedAt, @updatedBy)
    ON CONFLICT(binding_id) DO UPDATE SET runner = excluded.runner, mapping_json = excluded.mapping_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
  const remove = db.prepare('DELETE FROM provider_model_mappings WHERE binding_id = ?');
  return {
    get(bindingId) {
      const row = select.get(bindingId) as { binding_id: string; runner: ProviderAgent; mapping_json: string; updated_at: number; updated_by: string | null } | undefined;
      if (!row) return null;
      return { bindingId: row.binding_id, runner: row.runner, mapping: JSON.parse(row.mapping_json) as Record<string, string>, updatedAt: row.updated_at, updatedBy: row.updated_by };
    },
    put(input) {
      const record = { ...input, updatedAt: now() };
      upsert.run({ bindingId: input.bindingId, runner: input.runner, mapping: JSON.stringify(input.mapping), updatedAt: record.updatedAt, updatedBy: input.updatedBy });
      return record;
    },
    delete(bindingId) {
      remove.run(bindingId);
    },
  };
}

export function mappingResponse(bindingId: string, runner: ProviderAgent, kind: ProviderKind, stored: StoredModelMapping | null): ProviderModelMappingResponse {
  const usable = stored && stored.runner === runner ? stored : null;
  let effective: Record<string, string>;
  try {
    effective = effectiveMapping(runner, kind, usable?.mapping);
  } catch {
    effective = suggestedMapping(runner, kind);
  }
  return {
    bindingId,
    runner,
    mapping: usable ? usable.mapping : null,
    effective,
    suggested: suggestedMapping(runner, kind),
    updatedAt: usable?.updatedAt ?? null,
  };
}
