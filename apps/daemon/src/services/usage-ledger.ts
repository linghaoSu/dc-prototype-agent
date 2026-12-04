import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { USAGE_PERSONAL_CREDENTIAL_ID, type UsageAmount, type UsageAttempt, type UsageBucket, type UsageBudget, type UsageCounts, type UsageGroup, type UsagePriceQuote, type UsagePriceQuoteInput, type UsageResponse, type UsageRunRecord, type UsageSeriesPoint, type UsageSource, type UsageSummaryGroupRow, type UsageTokens, type UsageWorkspaceBudget } from '@open-design/contracts';
import { runAttemptIndex } from '../runtimes/env.js';

type Row = Record<string, unknown>;
type Counters = Partial<Record<keyof UsageTokens, number>>;
type Evidence = { tokens: Counters; cost: number | null; accounting: 'inclusive' | 'additive' | 'unknown' };
type Snapshot = { aggregate: Evidence | null; uncertain: boolean; quote: UsagePriceQuote | null; historical?: boolean; turnUsageInvalidated?: boolean; mixedModels?: boolean; collectionFailed?: boolean };
export interface UsageRun {
  id: string; actorUserId?: string | null; actor?: { hubUserId: string } | null;
  projectId?: string | null; workspaceScope?: { workspaceId?: string | null } | null;
  agentId?: string | null; model?: string | null; resolvedModelId?: string | null;
  createdAt: number; terminalAt?: number | null; status?: string;
  cumulativeRetryAttemptCount?: number; retryAttemptCount?: number; manualResumeAttemptCount?: number;
  /** P4: value-free routed credential of the current attempt; absent/null = the actor's own keys. */
  credentialRoute?: { credentialId: string; kind: string } | null;
}
/** P4: one proxied provider response's reported usage (counters only, never content). */
export interface ProxyUsageObservation { model: string | null; usage: Record<string, unknown> }
/** P4: which rows a summary or run listing may read. `undefined` = no filter on that column. */
export interface UsageFilter { actorUserId?: string | null; projectId?: string; workspaceId?: string; credentialId?: string; agentId?: string }
export interface UsageEvent { id?: number; timestamp: number; event: string; data: unknown }
type AttemptRow = { run_id: string; attempt: number; actor_user_id: string | null; project_id: string | null; workspace_id: string | null; agent_id: string | null; model: string | null; started_at: number; ended_at: number | null; status: UsageAttempt['status']; snapshot_json: string;
  credential_id: string | null; provider_kind: string | null; usage_source: UsageSource | null; request_count: number | null; end_status: string | null;
  input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; reasoning_tokens: number | null; total_tokens: number | null };
/** P4 attribution columns, added to pre-P4 databases in place. Denormalized at settlement so summaries are plain SQL. */
const ATTRIBUTION_COLUMNS: Array<[string, string]> = [['credential_id', 'TEXT'], ['provider_kind', 'TEXT'], ['usage_source', 'TEXT'], ['request_count', 'INTEGER'], ['end_status', 'TEXT'],
  ['input_tokens', 'INTEGER'], ['output_tokens', 'INTEGER'], ['cache_read_tokens', 'INTEGER'], ['cache_write_tokens', 'INTEGER'], ['reasoning_tokens', 'INTEGER'], ['total_tokens', 'INTEGER']];
const GROUP_COLUMN: Record<UsageGroup, string> = { credential: 'credential_id', user: 'actor_user_id', project: 'project_id', workspace: 'workspace_id', agent: 'agent_id' };
const BUCKET_MS: Record<UsageBucket, number> = { day: 86_400_000, hour: 3_600_000 };
const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const counter = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const money = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const text = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v.trim().slice(0, 240) : null;
// Request identity is opaque provider evidence, not a display label. Hash every
// original byte so long IDs cannot collide after display-field normalization.
const requestIdentity = (v: unknown): string | null => typeof v === 'string' && v.trim()
  ? `request:${createHash('sha256').update(v).digest('hex')}` : null;
const keys: Array<keyof UsageTokens> = ['input', 'output', 'total', 'cacheRead', 'cacheWrite', 'reasoning'];

export function usageAmount(value: number | null, unit: UsageAmount['unit'], source: UsageAmount['source'] = 'provider_reported', partial = false): UsageAmount {
  const normalized = value !== null && Number.isFinite(value) && value >= 0 && (unit !== 'tokens' || Number.isSafeInteger(value)) ? value : null;
  return { value: normalized, unit, availability: normalized === null ? 'unknown' : partial ? 'partial' : 'known', source: normalized === null ? 'unknown' : source, confidence: normalized === null ? 'unknown' : source === 'operator_quote' ? 'estimated' : 'reported' };
}
const tokens = (values: Counters): UsageTokens => Object.fromEntries(keys.map(key => [key, usageAmount(values[key] ?? null, 'tokens')])) as unknown as UsageTokens;
function evidence(data: Row): Evidence {
  const raw = object(data.usage ?? data.modelUsage);
  const pick = (...names: string[]) => names.map(name => counter(raw[name])).find(value => value !== undefined);
  // OpenAI nests reasoning under `*_tokens_details`; Anthropic-style streams report it flat.
  const nested = (...paths: Array<[string, string]>) => paths.map(([outer, inner]) => counter(object(raw[outer])[inner])).find(value => value !== undefined);
  const values: Counters = {};
  for (const [key, value] of Object.entries({ input: pick('input_tokens', 'prompt_tokens', 'inputTokens'), output: pick('output_tokens', 'completion_tokens', 'outputTokens'), total: pick('total_tokens', 'totalTokens'), cacheRead: pick('cache_read_input_tokens', 'cached_read_tokens', 'cached_input_tokens', 'cacheReadInputTokens'), cacheWrite: pick('cache_creation_input_tokens', 'cached_write_tokens', 'cacheCreationInputTokens'), reasoning: pick('reasoning_tokens', 'reasoning_output_tokens', 'reasoningTokens') ?? nested(['output_tokens_details', 'reasoning_tokens'], ['completion_tokens_details', 'reasoning_tokens']) })) {
    if (value !== undefined) values[key as keyof UsageTokens] = value;
  }
  const accounting = 'cache_read_input_tokens' in raw || 'cache_creation_input_tokens' in raw || 'cached_write_tokens' in raw ? 'additive'
    : 'cached_input_tokens' in raw || 'prompt_tokens' in raw ? 'inclusive' : 'unknown';
  return { tokens: values, cost: money(data.costUsd), accounting };
}
function combine(records: Evidence[]): Evidence {
  const values: Counters = {};
  for (const key of keys) {
    if (records.length && records.every(record => record.tokens[key] !== undefined)) values[key] = records.reduce((sum, record) => sum + record.tokens[key]!, 0);
  }
  return { tokens: values, cost: records.length && records.every(record => record.cost !== null) ? records.reduce((sum, record) => sum + record.cost!, 0) : null,
    accounting: records.length && records.every(record => record.accounting === records[0]!.accounting) ? records[0]!.accounting : 'unknown' };
}
function estimate(e: Evidence, quote: UsagePriceQuote | null): UsageAmount {
  const input = counter(e.tokens.input), output = counter(e.tokens.output);
  if (!quote || input === undefined || output === undefined || e.accounting === 'unknown') return usageAmount(null, 'USD');
  // A quote cannot assume an omitted cache counter is zero.
  const cacheRead = counter(e.tokens.cacheRead), cacheWrite = counter(e.tokens.cacheWrite);
  if (cacheRead === undefined || cacheWrite === undefined) return usageAmount(null, 'USD');
  if (cacheRead > 0 && quote.cacheReadUsdPerMillion === null || cacheWrite > 0 && quote.cacheWriteUsdPerMillion === null) return usageAmount(null, 'USD');
  const uncached = e.accounting === 'inclusive' ? input - cacheRead - cacheWrite : input;
  if (uncached < 0) return usageAmount(null, 'USD');
  return usageAmount((uncached * quote.inputUsdPerMillion + output * quote.outputUsdPerMillion + cacheRead * (quote.cacheReadUsdPerMillion ?? 0) + cacheWrite * (quote.cacheWriteUsdPerMillion ?? 0)) / 1_000_000, 'USD', 'operator_quote');
}
export function usageMonth(at = Date.now()): { periodStart: number; periodEnd: number } {
  const date = new Date(at); return { periodStart: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), periodEnd: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) };
}

export const emptyCounts = (): UsageCounts => ({ runs: 0, attempts: 0, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, unknownAttempts: 0 });
function whereClause(filter: UsageFilter, from: number, to: number): { clause: string; values: Array<string | number | null> } {
  const parts = ['started_at>=?', 'started_at<?']; const values: Array<string | number | null> = [from, to];
  if (filter.actorUserId !== undefined) { parts.push('actor_user_id IS ?'); values.push(filter.actorUserId); }
  for (const [column, value] of [['project_id', filter.projectId], ['workspace_id', filter.workspaceId], ['credential_id', filter.credentialId], ['agent_id', filter.agentId]] as const) {
    if (value !== undefined) { parts.push(`${column}=?`); values.push(value); }
  }
  return { clause: parts.join(' AND '), values };
}
const encodeCursor = (row: AttemptRow) => Buffer.from(JSON.stringify([row.started_at, row.run_id, row.attempt]), 'utf8').toString('base64url');
function decodeCursor(cursor: string): { startedAt: number; runId: string; attempt: number } | null {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [startedAt, runId, attempt] = value;
    return typeof startedAt === 'number' && typeof runId === 'string' && typeof attempt === 'number' ? { startedAt, runId, attempt } : null;
  } catch { return null; }
}
function runRecord(row: AttemptRow): UsageRunRecord {
  const settled = row.status !== 'active';
  return { runId: row.run_id, attempt: row.attempt, actorUserId: row.actor_user_id, projectId: row.project_id, workspaceId: row.workspace_id, agentId: row.agent_id,
    credentialId: row.credential_id, providerKind: row.provider_kind, model: row.model, startedAt: row.started_at, endedAt: row.ended_at,
    durationMs: row.ended_at !== null ? Math.max(0, row.ended_at - row.started_at) : null, endStatus: settled ? row.end_status ?? row.status : null,
    source: settled ? row.usage_source ?? 'unknown' : 'unknown', requests: row.request_count, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens, cacheWriteTokens: row.cache_write_tokens, reasoningTokens: row.reasoning_tokens, totalTokens: row.total_tokens };
}

/** The daemon's existing SQLite connection is the only storage authority. */
export function createRunUsageLedger(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS usage_attempts (
    run_id TEXT NOT NULL, attempt INTEGER NOT NULL, actor_user_id TEXT, project_id TEXT, workspace_id TEXT, agent_id TEXT, model TEXT,
    started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(run_id, attempt));
    CREATE INDEX IF NOT EXISTS usage_actor_period ON usage_attempts(actor_user_id, started_at);
    CREATE INDEX IF NOT EXISTS usage_project_period ON usage_attempts(project_id, started_at);
    CREATE TABLE IF NOT EXISTS usage_requests (run_id TEXT NOT NULL, attempt INTEGER NOT NULL, request_id TEXT NOT NULL, evidence_json TEXT NOT NULL, PRIMARY KEY(run_id, attempt, request_id));
    CREATE TABLE IF NOT EXISTS usage_budgets (actor_key TEXT PRIMARY KEY, monthly_limit_usd REAL);
    CREATE TABLE IF NOT EXISTS usage_prices (actor_key TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL, quote_json TEXT NOT NULL, PRIMARY KEY(actor_key, agent_id, model));
    CREATE TABLE IF NOT EXISTS usage_proxy_responses (run_id TEXT NOT NULL, attempt INTEGER NOT NULL, model TEXT, evidence_json TEXT NOT NULL, recorded_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS usage_proxy_attempt ON usage_proxy_responses(run_id, attempt);
    CREATE TABLE IF NOT EXISTS usage_workspace_budgets (workspace_id TEXT PRIMARY KEY, daily_token_limit INTEGER);`);
  const existingColumns = new Set((db.prepare('PRAGMA table_info(usage_attempts)').all() as Array<{ name: string }>).map(column => column.name));
  for (const [name, type] of ATTRIBUTION_COLUMNS) if (!existingColumns.has(name)) db.exec(`ALTER TABLE usage_attempts ADD COLUMN ${name} ${type}`);
  db.exec(`CREATE INDEX IF NOT EXISTS usage_period ON usage_attempts(started_at);
    CREATE INDEX IF NOT EXISTS usage_workspace_period ON usage_attempts(workspace_id, started_at);
    CREATE INDEX IF NOT EXISTS usage_credential_period ON usage_attempts(credential_id, started_at);
    CREATE INDEX IF NOT EXISTS usage_agent_period ON usage_attempts(agent_id, started_at);`);
  const actorKey = (id: string | null) => id === null ? 'local:' : `user:${id}`;
  const pendingCollectionFailures = new Map<string, UsageRun>();
  const collectionKey = (run: UsageRun) => JSON.stringify([run.id, runAttemptIndex(run)]);
  const read = (runId: string, attempt: number) => db.prepare('SELECT * FROM usage_attempts WHERE run_id=? AND attempt=?').get(runId, attempt) as AttemptRow | undefined;
  const readQuote = (actor: string | null, agent: string | null, model: string | null): UsagePriceQuote | null => {
    if (!agent || !model) return null;
    const row = db.prepare('SELECT quote_json FROM usage_prices WHERE actor_key=? AND agent_id=? AND model=?').get(actorKey(actor), agent, model) as { quote_json: string } | undefined;
    return row ? JSON.parse(row.quote_json) as UsagePriceQuote : null;
  };
  /** Sum each counter over the responses that reported it; the proxy sees every response, so absence is not uncertainty. */
  const sumReported = (records: Evidence[]): Evidence => {
    const values: Counters = {};
    for (const key of keys) {
      const reported = records.map(record => record.tokens[key]).filter((value): value is number => value !== undefined);
      if (reported.length) values[key] = reported.reduce((sum, value) => sum + value, 0);
    }
    return { tokens: values, cost: null, accounting: records.length && records.every(record => record.accounting === records[0]!.accounting) ? records[0]!.accounting : 'unknown' };
  };
  /**
   * P4 source priority: the agent stream's own usage events, else the Copilot
   * proxy's per-response `usage` fields, else nothing. The proxy's response
   * count is the request count whenever it saw the attempt.
   */
  const attemptFact = (row: AttemptRow, snapshot: Snapshot): { fact: Evidence; source: UsageSource; requests: number | null; proxyModel: string | null } => {
    const requests = db.prepare('SELECT evidence_json FROM usage_requests WHERE run_id=? AND attempt=? ORDER BY request_id').all(row.run_id, row.attempt) as Array<{ evidence_json: string }>;
    const proxied = db.prepare('SELECT model, evidence_json FROM usage_proxy_responses WHERE run_id=? AND attempt=? ORDER BY rowid').all(row.run_id, row.attempt) as Array<{ model: string | null; evidence_json: string }>;
    const proxyModel = [...proxied].reverse().find(r => r.model)?.model ?? null;
    if (snapshot.aggregate !== null || requests.length > 0) {
      return { fact: snapshot.aggregate ?? combine(requests.map(r => JSON.parse(r.evidence_json) as Evidence)), source: 'agent_stream', requests: proxied.length || requests.length || null, proxyModel };
    }
    if (proxied.length) return { fact: sumReported(proxied.map(r => JSON.parse(r.evidence_json) as Evidence)), source: 'provider_proxy', requests: proxied.length, proxyModel };
    return { fact: combine([]), source: 'unknown', requests: null, proxyModel: null };
  };
  /** Records the attempt's routed credential once the run has resolved one (`personal` = the actor's own keys). */
  const recordCredential = (row: AttemptRow, run: UsageRun) => {
    if (run.credentialRoute === undefined) return;
    db.prepare('UPDATE usage_attempts SET credential_id=?, provider_kind=? WHERE run_id=? AND attempt=?')
      .run(text(run.credentialRoute?.credentialId) ?? USAGE_PERSONAL_CREDENTIAL_ID, text(run.credentialRoute?.kind), row.run_id, row.attempt);
  };
  /** Denormalizes a no-longer-active attempt's counters so summaries are plain indexed SQL. */
  const finalize = (row: AttemptRow, extra: { endStatus: string | null }) => {
    const snapshot = JSON.parse(row.snapshot_json) as Snapshot;
    const { fact, source, requests, proxyModel } = attemptFact(row, snapshot);
    const t = fact.tokens;
    const total = t.total ?? (t.input !== undefined && t.output !== undefined ? t.input + t.output : undefined);
    // A provider route's mapping decides the real model; the proxy saw it on the wire.
    const model = row.provider_kind && proxyModel ? proxyModel : row.model;
    db.prepare(`UPDATE usage_attempts SET usage_source=?, request_count=?, end_status=COALESCE(?, end_status), credential_id=COALESCE(credential_id, ?), model=?,
      input_tokens=?, output_tokens=?, cache_read_tokens=?, cache_write_tokens=?, reasoning_tokens=?, total_tokens=? WHERE run_id=? AND attempt=?`)
      .run(source, requests, extra.endStatus, USAGE_PERSONAL_CREDENTIAL_ID, model, t.input ?? null, t.output ?? null, t.cacheRead ?? null, t.cacheWrite ?? null, t.reasoning ?? null, total ?? null, row.run_id, row.attempt);
  };
  const ensure = (run: UsageRun, at: number): AttemptRow => {
    const attempt = runAttemptIndex(run);
    const existing = read(run.id, attempt); if (existing) return existing;
    const actor = run.actorUserId ?? run.actor?.hubUserId ?? null;
    const model = text(run.resolvedModelId) ?? text(run.model);
    // A later host attempt proves the prior attempt has stopped; preserve its facts.
    const superseded = db.prepare("SELECT * FROM usage_attempts WHERE run_id=? AND status='active' AND attempt<?").all(run.id, attempt) as AttemptRow[];
    db.prepare("UPDATE usage_attempts SET status='settled', ended_at=? WHERE run_id=? AND status='active' AND attempt<?").run(at, run.id, attempt);
    for (const prior of superseded) finalize(read(prior.run_id, prior.attempt)!, { endStatus: 'retried' });
    const snapshot: Snapshot = { aggregate: null, uncertain: false, quote: readQuote(actor, run.agentId ?? null, model) };
    db.prepare('INSERT INTO usage_attempts (run_id, attempt, actor_user_id, project_id, workspace_id, agent_id, model, started_at, ended_at, status, snapshot_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(run.id, attempt, actor, run.projectId ?? null, run.workspaceScope?.workspaceId ?? null, run.agentId ?? null, model, at, null, 'active', JSON.stringify(snapshot));
    return read(run.id, attempt)!;
  };
  const flushCollectionFailures = (): string[] => {
    const applied: string[] = [];
    for (const [key, failedRun] of pendingCollectionFailures) {
      const failedRow = ensure(failedRun, failedRun.createdAt);
      const snapshot = JSON.parse(failedRow.snapshot_json) as Snapshot;
      snapshot.collectionFailed = true;
      db.prepare('UPDATE usage_attempts SET snapshot_json=? WHERE run_id=? AND attempt=?').run(JSON.stringify(snapshot), failedRow.run_id, failedRow.attempt);
      applied.push(key);
    }
    return applied;
  };
  const observeAtomic = db.transaction((run: UsageRun, event: UsageEvent) => {
    if (!run.id || !Number.isFinite(event.timestamp)) return [] as string[];
    const data = object(event.data);
    if (event.event !== 'start' && event.event !== 'run_resume_attempted' && event.event !== 'end' && !(event.event === 'agent' && (data.type === 'usage' || data.type === 'request_usage'))) return [] as string[];
    const appliedFailures = flushCollectionFailures();
    const row = ensure(run, event.timestamp);
    if (row.status !== 'active' || event.event !== 'agent') return appliedFailures;
    const snapshot = JSON.parse(row.snapshot_json) as Snapshot;
    const hadEvidence = snapshot.collectionFailed === true || snapshot.aggregate !== null || Boolean(db.prepare('SELECT 1 FROM usage_requests WHERE run_id=? AND attempt=? LIMIT 1').get(row.run_id, row.attempt));
    let fact = evidence(data);
    let scope = data.usageScope;
    if ('evaluationTurnUsage' in data) {
      const turn = object(data.evaluationTurnUsage);
      if (counter(turn.input) !== undefined && counter(turn.output) !== undefined && counter(turn.total) !== undefined) {
        fact = { tokens: { input: turn.input as number, output: turn.output as number, total: turn.total as number }, cost: null, accounting: 'unknown' }; scope = 'turn';
      } else {
        scope = 'sessionCumulative';
        // The turn accumulator stays invalid after an inconsistent provider
        // update. Earlier reported counters are only a lower bound thereafter.
        snapshot.turnUsageInvalidated = true;
      }
    }
    if (data.type === 'request_usage') scope = 'request';
    if (scope === 'request') {
      // Provider request identity outranks a daemon event id. Unidentified calls
      // remain readable as an uncertainty, never duplicated into an invented bill.
      const requestId = requestIdentity(data.requestId);
      if (requestId) db.prepare('INSERT INTO usage_requests VALUES (?,?,?,?) ON CONFLICT(run_id,attempt,request_id) DO UPDATE SET evidence_json=excluded.evidence_json').run(run.id, row.attempt, requestId, JSON.stringify(fact));
      else snapshot.uncertain = true;
    } else if (scope === 'run' || scope === 'turn') {
      const previous = snapshot.aggregate;
      if (scope === 'run' && snapshot.collectionFailed && ['input', 'output', 'total'].every(key => fact.tokens[key as keyof UsageTokens] !== undefined)) {
        // A complete independently reported run total covers missed requests.
        // Replace old facts so omitted cache/cost fields remain unknown.
        snapshot.aggregate = fact;
        snapshot.collectionFailed = false;
      } else snapshot.aggregate = { tokens: { ...previous?.tokens, ...fact.tokens }, cost: fact.cost ?? previous?.cost ?? null, accounting: fact.accounting === 'unknown' ? previous?.accounting ?? 'unknown' : fact.accounting };
    } else snapshot.uncertain = true;
    // Record a quote only against the runtime-resolved model; a provider change
    // cannot borrow the requested model's price silently.
    const model = text(data.model) ?? text(run.resolvedModelId) ?? row.model;
    if (model !== row.model) {
      if (hadEvidence) snapshot.mixedModels = true;
      snapshot.quote = readQuote(row.actor_user_id, row.agent_id, model);
    }
    db.prepare('UPDATE usage_attempts SET snapshot_json=?, model=? WHERE run_id=? AND attempt=?').run(JSON.stringify(snapshot), model, row.run_id, row.attempt);
    recordCredential(row, run);
    return appliedFailures;
  });
  const observe = (run: UsageRun, event: UsageEvent): void => { for (const key of observeAtomic(run, event)) pendingCollectionFailures.delete(key); };
  const settleAtomic = db.transaction((run: UsageRun) => {
    const appliedFailures = flushCollectionFailures();
    const row = ensure(run, run.terminalAt ?? run.createdAt);
    const settled = db.prepare("UPDATE usage_attempts SET status='settled', ended_at=? WHERE run_id=? AND attempt=? AND status='active'").run(run.terminalAt ?? Date.now(), row.run_id, row.attempt);
    if (settled.changes > 0) {
      recordCredential(row, run);
      finalize(read(row.run_id, row.attempt)!, { endStatus: text(run.status) });
    }
    return appliedFailures;
  });
  const settle = (run: UsageRun): void => { for (const key of settleAtomic(run)) pendingCollectionFailures.delete(key); };
  const project = (row: AttemptRow): UsageAttempt => {
    const snapshot = JSON.parse(row.snapshot_json) as Snapshot;
    const { fact, source, requests } = attemptFact(row, snapshot);
    const uncertain = row.status !== 'settled' || snapshot.collectionFailed === true || snapshot.turnUsageInvalidated === true || snapshot.uncertain && snapshot.aggregate === null;
    const amounts = tokens(fact.tokens);
    if (uncertain) for (const key of keys) amounts[key] = usageAmount(amounts[key].value, 'tokens', 'provider_reported', true);
    return { runId: row.run_id, attempt: row.attempt, actorUserId: row.actor_user_id, projectId: row.project_id, workspaceId: row.workspace_id, agentId: row.agent_id, model: row.model, startedAt: row.started_at, endedAt: row.ended_at, status: row.status,
      tokens: amounts, cost: usageAmount(fact.cost, 'USD', 'agent_reported', uncertain), estimatedCost: uncertain || snapshot.mixedModels ? usageAmount(null, 'USD') : estimate(fact, snapshot.quote), priceQuote: snapshot.mixedModels ? null : snapshot.quote,
      credentialId: row.credential_id, providerKind: row.provider_kind, usageSource: row.status === 'active' ? 'unknown' : source, requestCount: requests, endStatus: row.end_status,
      limitations: [...(source === 'provider_proxy' ? ['usage_from_provider_proxy'] : []), ...(snapshot.historical ? ['historical_usage_not_collected'] : []), ...(snapshot.turnUsageInvalidated ? ['turn_usage_invalidated'] : []), ...(snapshot.mixedModels ? ['mixed_model_price_unattributed'] : []), ...(snapshot.collectionFailed ? ['usage_collection_failed'] : []), ...(snapshot.uncertain && snapshot.aggregate === null ? ['usage_scope_or_request_identity_unknown'] : []), ...(row.status !== 'settled' ? ['attempt_not_settled'] : []), ...(fact.cost === null ? ['provider_cost_not_reported'] : [])] };
  };
  const list = (input: { actorUserId?: string | null; projectId?: string; workspaceId?: string; periodStart: number; periodEnd: number }): UsageAttempt[] => {
    const where = input.projectId !== undefined ? 'project_id=?' : 'actor_user_id IS ?';
    const workspaceFilter = input.workspaceId !== undefined ? ' AND workspace_id=?' : '';
    const values: Array<string | number | null> = [input.projectId ?? input.actorUserId ?? null, input.periodStart, input.periodEnd];
    if (input.workspaceId !== undefined) values.push(input.workspaceId);
    return (db.prepare(`SELECT * FROM usage_attempts WHERE ${where} AND started_at>=? AND started_at<?${workspaceFilter} ORDER BY started_at,run_id,attempt`).all(...values) as AttemptRow[]).map(project);
  };
  const sum = (values: UsageAmount[], unit: UsageAmount['unit'], source: UsageAmount['source'] = 'provider_reported'): UsageAmount => {
    const known = values.filter(value => value.value !== null);
    return usageAmount(known.length ? known.reduce((total, value) => total + value.value!, 0) : values.length ? null : 0, unit, source, known.length !== values.length || values.some(v => v.availability !== 'known'));
  };
  const totals = (attempts: UsageAttempt[]): UsageResponse['totals'] => ({ tokens: Object.fromEntries(keys.map(key => [key, sum(attempts.map(a => a.tokens[key]), 'tokens')])) as unknown as UsageTokens,
    cost: sum(attempts.map(a => a.cost), 'USD', 'agent_reported'), estimatedCost: sum(attempts.map(a => a.estimatedCost), 'USD', 'operator_quote') });
  const budget = (actor: string | null, at = Date.now()): UsageBudget => {
    const period = usageMonth(at); const attempts = list({ actorUserId: actor, ...period });
    const row = db.prepare('SELECT monthly_limit_usd FROM usage_budgets WHERE actor_key=?').get(actorKey(actor)) as { monthly_limit_usd: number | null } | undefined;
    const limit = row?.monthly_limit_usd ?? null;
    const subtotal = attempts.filter(a => a.cost.availability === 'known').reduce((sum, a) => sum + a.cost.value!, 0);
    const knownSpendUsd = Number.isFinite(subtotal) ? subtotal : null;
    const unknownCostAttempts = attempts.filter(a => a.cost.availability !== 'known' || a.status !== 'settled').length;
    return { enforcement: 'advisory', monthlyLimitUsd: limit, ...period, knownSpendUsd, unknownCostAttempts, status: knownSpendUsd === null ? 'unknown' : limit === null ? 'not_configured' : knownSpendUsd > limit ? 'exceeded' : unknownCostAttempts ? 'unknown' : 'within' };
  };
  return { observe, settle, list, totals, budget,
    recordCollectionFailure(run: UsageRun): void {
      // Capture only immutable identity fields: the caller's Run may mutate
      // retry counters before storage becomes writable again.
      const key = collectionKey(run);
      if (pendingCollectionFailures.has(key)) return;
      pendingCollectionFailures.set(key, {
        id: run.id, createdAt: run.createdAt, actorUserId: run.actorUserId ?? run.actor?.hubUserId ?? null,
        projectId: run.projectId ?? null, workspaceScope: { workspaceId: run.workspaceScope?.workspaceId ?? null },
        agentId: run.agentId ?? null, model: run.model ?? null, resolvedModelId: run.resolvedModelId ?? null,
        cumulativeRetryAttemptCount: run.cumulativeRetryAttemptCount ?? 0, retryAttemptCount: run.retryAttemptCount ?? 0, manualResumeAttemptCount: run.manualResumeAttemptCount ?? 0,
      });
    },
    importHistorical(run: UsageRun) {
      if (db.prepare('SELECT 1 FROM usage_attempts WHERE run_id=? LIMIT 1').get(run.id)) return;
      const row = ensure(run, run.createdAt);
      db.prepare('UPDATE usage_attempts SET status=?, ended_at=?, snapshot_json=? WHERE run_id=? AND attempt=?').run(['succeeded', 'failed', 'canceled'].includes(run.status ?? '') ? 'settled' : 'interrupted', run.terminalAt ?? null,
        JSON.stringify({ aggregate: null, uncertain: false, quote: null, historical: true } satisfies Snapshot), row.run_id, row.attempt);
      finalize(read(row.run_id, row.attempt)!, { endStatus: text(run.status) ?? 'interrupted' });
    },
    recoverInterrupted() {
      const active = db.prepare("SELECT * FROM usage_attempts WHERE status='active'").all() as AttemptRow[];
      db.prepare("UPDATE usage_attempts SET status='interrupted' WHERE status='active'").run();
      for (const row of active) finalize({ ...row, status: 'interrupted' }, { endStatus: 'interrupted' });
    },
    /**
     * P4: one proxied provider response's usage, attributed to the run's active
     * attempt. Returns false when no attempt is active (the run already settled).
     */
    observeProxyUsage(runId: string, observation: ProxyUsageObservation, at = Date.now()): boolean {
      const row = db.prepare("SELECT run_id, attempt FROM usage_attempts WHERE run_id=? AND status='active' ORDER BY attempt DESC LIMIT 1").get(runId) as { run_id: string; attempt: number } | undefined;
      if (!row) return false;
      db.prepare('INSERT INTO usage_proxy_responses VALUES (?,?,?,?,?)').run(row.run_id, row.attempt, text(observation.model), JSON.stringify(evidence({ usage: observation.usage })), at);
      return true;
    },
    /** P4: the workspace's daily token budget against the current UTC day's attempts. */
    workspaceBudget(workspaceId: string, at = Date.now()): Omit<UsageWorkspaceBudget, 'canEdit' | 'adminContact'> {
      const periodStart = at - (at % 86_400_000); const periodEnd = periodStart + 86_400_000;
      const row = db.prepare('SELECT daily_token_limit FROM usage_workspace_budgets WHERE workspace_id=?').get(workspaceId) as { daily_token_limit: number | null } | undefined;
      const used = (db.prepare('SELECT COALESCE(SUM(total_tokens),0) AS used FROM usage_attempts WHERE workspace_id=? AND started_at>=? AND started_at<?').get(workspaceId, periodStart, periodEnd) as { used: number }).used;
      const limit = row?.daily_token_limit ?? null;
      return { workspaceId, enforcement: 'enforced', dailyTokenLimit: limit, usedTokens: used, periodStart, periodEnd, status: limit === null ? 'not_configured' : used >= limit ? 'exceeded' : 'within' };
    },
    setWorkspaceBudget(workspaceId: string, limit: number | null) {
      if (limit === null) db.prepare('DELETE FROM usage_workspace_budgets WHERE workspace_id=?').run(workspaceId);
      else db.prepare('INSERT INTO usage_workspace_budgets VALUES (?,?) ON CONFLICT(workspace_id) DO UPDATE SET daily_token_limit=excluded.daily_token_limit').run(workspaceId, limit);
    },
    /** P4 retention: drops attempts that ended (or started) before `cutoff`, with their evidence rows. */
    prune(cutoff: number): number {
      return db.transaction(() => {
        const removed = db.prepare("DELETE FROM usage_attempts WHERE status!='active' AND COALESCE(ended_at, started_at) < ?").run(cutoff).changes;
        for (const table of ['usage_requests', 'usage_proxy_responses']) {
          db.prepare(`DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM usage_attempts a WHERE a.run_id=${table}.run_id AND a.attempt=${table}.attempt)`).run();
        }
        return removed;
      })();
    },
    summarize(input: { filter: UsageFilter; from: number; to: number; group: UsageGroup; bucket: UsageBucket }): { totals: UsageCounts; series: UsageSeriesPoint[]; groups: UsageSummaryGroupRow[] } {
      const { clause, values } = whereClause(input.filter, input.from, input.to);
      const size = BUCKET_MS[input.bucket];
      const column = GROUP_COLUMN[input.group];
      const counts = `COUNT(DISTINCT run_id) AS runs, COUNT(*) AS attempts, COALESCE(SUM(request_count),0) AS requests,
        COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(cache_read_tokens),0) AS cacheReadTokens,
        COALESCE(SUM(cache_write_tokens),0) AS cacheWriteTokens, COALESCE(SUM(reasoning_tokens),0) AS reasoningTokens, COALESCE(SUM(total_tokens),0) AS totalTokens,
        SUM(CASE WHEN status!='active' AND COALESCE(usage_source,'unknown')='unknown' THEN 1 ELSE 0 END) AS unknownAttempts`;
      const bucketExpr = `(started_at - (started_at % ${size}))`;
      type CountRow = UsageCounts & { k?: string | null; b?: number };
      const pickCounts = (r: CountRow): UsageCounts => ({ runs: r.runs, attempts: r.attempts, requests: r.requests, inputTokens: r.inputTokens, outputTokens: r.outputTokens,
        cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, reasoningTokens: r.reasoningTokens, totalTokens: r.totalTokens, unknownAttempts: r.unknownAttempts ?? 0 });
      const first = input.from - (input.from % size);
      const buckets: number[] = [];
      for (let b = first; b < input.to; b += size) buckets.push(b);
      const fill = (rows: CountRow[]): UsageSeriesPoint[] => {
        const byBucket = new Map(rows.map(r => [r.b!, pickCounts(r)]));
        return buckets.map(bucketStart => ({ bucketStart, ...(byBucket.get(bucketStart) ?? emptyCounts()) }));
      };
      const totalRow = db.prepare(`SELECT ${counts} FROM usage_attempts WHERE ${clause}`).get(...values) as CountRow;
      const series = fill(db.prepare(`SELECT ${bucketExpr} AS b, ${counts} FROM usage_attempts WHERE ${clause} GROUP BY b`).all(...values) as CountRow[]);
      const groupTotals = db.prepare(`SELECT ${column} AS k, ${counts} FROM usage_attempts WHERE ${clause} GROUP BY k`).all(...values) as CountRow[];
      const groupSeries = db.prepare(`SELECT ${column} AS k, ${bucketExpr} AS b, ${counts} FROM usage_attempts WHERE ${clause} GROUP BY k, b`).all(...values) as CountRow[];
      const groups = groupTotals.map(row => ({ key: row.k ?? null, totals: pickCounts(row), series: fill(groupSeries.filter(r => (r.k ?? null) === (row.k ?? null))) }))
        .sort((a, b) => b.totals.totalTokens - a.totals.totalTokens || b.totals.attempts - a.totals.attempts || String(a.key).localeCompare(String(b.key)));
      return { totals: pickCounts(totalRow), series, groups };
    },
    /** Newest first; `cursor` is the opaque position returned by the previous page. */
    listRuns(input: { filter: UsageFilter; from: number; to: number; limit: number; cursor?: string | null }): { items: UsageRunRecord[]; nextCursor: string | null } | null {
      const { clause, values } = whereClause(input.filter, input.from, input.to);
      let position = '';
      if (input.cursor) {
        const decoded = decodeCursor(input.cursor); if (!decoded) return null;
        position = ' AND (started_at < ? OR (started_at = ? AND (run_id < ? OR (run_id = ? AND attempt < ?))))';
        values.push(decoded.startedAt, decoded.startedAt, decoded.runId, decoded.runId, decoded.attempt);
      }
      const rows = db.prepare(`SELECT * FROM usage_attempts WHERE ${clause}${position} ORDER BY started_at DESC, run_id DESC, attempt DESC LIMIT ?`).all(...values, input.limit + 1) as AttemptRow[];
      const page = rows.slice(0, input.limit);
      const last = page[page.length - 1];
      return { items: page.map(runRecord), nextCursor: rows.length > input.limit && last ? encodeCursor(last) : null };
    },
    setBudget(actor: string | null, limit: number | null) { db.prepare('INSERT INTO usage_budgets VALUES (?,?) ON CONFLICT(actor_key) DO UPDATE SET monthly_limit_usd=excluded.monthly_limit_usd').run(actorKey(actor), limit); },
    setPrice(actor: string | null, input: UsagePriceQuoteInput, at = Date.now()): UsagePriceQuote { const quote: UsagePriceQuote = { ...input, currency: 'USD', source: 'operator', recordedAt: at }; db.prepare('INSERT INTO usage_prices VALUES (?,?,?,?) ON CONFLICT(actor_key,agent_id,model) DO UPDATE SET quote_json=excluded.quote_json').run(actorKey(actor), input.agentId, input.model, JSON.stringify(quote)); return quote; },
    prices(actor: string | null): UsagePriceQuote[] { return (db.prepare('SELECT quote_json FROM usage_prices WHERE actor_key=? ORDER BY agent_id,model').all(actorKey(actor)) as Array<{ quote_json: string }>).map(r => JSON.parse(r.quote_json) as UsagePriceQuote); },
  };
}
export type RunUsageLedger = ReturnType<typeof createRunUsageLedger>;

/** Import identities only from the daemon's already-resolved run storage root.
 * Legacy events lack attempt/scope authority and must not invent a zero bill. */
export function importHistoricalRunUsage(ledger: RunUsageLedger, runsRoot: string, options: { notBefore?: number } = {}): void {
  let entries: string[];
  try { entries = readdirSync(runsRoot); } catch { return; }
  for (const id of entries) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
    try {
      const raw = object(JSON.parse(readFileSync(join(runsRoot, id, 'state.json'), 'utf8')));
      if (raw.id !== id || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) continue;
      // P4 retention: an attempt older than the window would be pruned straight away.
      if (options.notBefore !== undefined && raw.createdAt < options.notBefore) continue;
      ledger.importHistorical({ id, createdAt: raw.createdAt, status: text(raw.status) ?? 'interrupted', terminalAt: typeof raw.terminalAt === 'number' ? raw.terminalAt : null,
        actorUserId: text(raw.actorUserId), projectId: text(raw.projectId), workspaceScope: { workspaceId: text(object(raw.workspaceScope).workspaceId) }, agentId: text(raw.agentId), model: text(raw.model), resolvedModelId: text(raw.resolvedModelId),
        cumulativeRetryAttemptCount: counter(raw.cumulativeRetryAttemptCount) ?? 0, retryAttemptCount: counter(raw.retryAttemptCount) ?? 0, manualResumeAttemptCount: counter(raw.manualResumeAttemptCount) ?? 0 });
    } catch { /* An unreadable legacy state is not accounting evidence. */ }
  }
}

/** P4 retention window: `OD_USAGE_RETENTION_DAYS` (default 90, minimum 1). */
export function usageRetentionMs(env: NodeJS.ProcessEnv = process.env): number {
  const days = Number(env.OD_USAGE_RETENTION_DAYS);
  return (Number.isFinite(days) && days >= 1 ? Math.floor(days) : 90) * 86_400_000;
}
