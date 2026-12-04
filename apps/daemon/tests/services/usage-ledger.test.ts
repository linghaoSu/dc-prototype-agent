import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunUsageLedger, importHistoricalRunUsage, usageMonth, type UsageRun } from '../../src/services/usage-ledger.js';

const at = Date.UTC(2026, 9, 4);
const run = (overrides: Partial<UsageRun> = {}): UsageRun => ({ id: 'run-a', actorUserId: 'alice', projectId: 'project-a', workspaceScope: { workspaceId: 'team-a' }, agentId: 'claude', model: 'model-a', createdAt: at, terminalAt: at + 100, status: 'succeeded', ...overrides });
const resources: Array<() => void> = [];
const fixture = (file = ':memory:') => { const db = new Database(file); resources.push(() => db.close()); return createRunUsageLedger(db); };
const emit = (ledger: ReturnType<typeof fixture>, r: UsageRun, data: unknown, id = 1) => ledger.observe(r, { id, timestamp: at + id, event: 'agent', data });
const own = (ledger: ReturnType<typeof fixture>, actor = 'alice') => ledger.list({ actorUserId: actor, ...usageMonth(at) });
const rawUsage = { input_tokens: 100, output_tokens: 20, total_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
afterEach(() => { for (const dispose of resources.splice(0).reverse()) dispose(); });

describe('run/attempt usage authority', () => {
  it('deduplicates provider requests and preserves exact facts across database reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'designloom-usage-')); resources.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'ledger.sqlite'); const ledger = fixture(file); const r = run();
    emit(ledger, r, { type: 'usage', usageScope: 'request', requestId: 'provider-1', usage: rawUsage, costUsd: 0.02 });
    emit(ledger, r, { type: 'usage', usageScope: 'request', requestId: 'provider-1', usage: rawUsage, costUsd: 0.02 }, 2);
    emit(ledger, r, { type: 'usage', usageScope: 'request', requestId: 'provider-2', usage: rawUsage, costUsd: 0.03 }, 3);
    ledger.settle(r); const before = own(ledger); resources.pop()!(); const reopened = fixture(file);
    expect(own(reopened)).toEqual(before);
    expect(before[0]?.tokens.total).toMatchObject({ value: 240, unit: 'tokens', source: 'provider_reported', confidence: 'reported' });
    expect(before[0]?.cost).toMatchObject({ value: 0.05, unit: 'USD', availability: 'known', source: 'agent_reported' });
  });
  it('uses run aggregates once instead of adding request copies, preserving reported zero', () => {
    const ledger = fixture(); const r = run();
    emit(ledger, r, { type: 'request_usage', requestId: 'p1', usage: rawUsage });
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0 }, 2);
    ledger.settle(r); ledger.settle(r);
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: { input_tokens: 999 }, costUsd: 99 }, 3);
    expect(own(ledger)).toHaveLength(1);
    expect(own(ledger)[0]?.tokens.input.value).toBe(100);
    expect(own(ledger)[0]?.cost).toMatchObject({ value: 0, availability: 'known' });
  });
  it('keeps full opaque request identity distinct beyond display limits and deduplicates repeats', () => {
    const ledger = fixture(); const r = run();
    const sharedPrefix = 'p'.repeat(240);
    emit(ledger, r, { type: 'request_usage', requestId: `${sharedPrefix}-first`, usage: rawUsage, costUsd: 0.02 });
    emit(ledger, r, { type: 'request_usage', requestId: `${sharedPrefix}-second`, usage: rawUsage, costUsd: 0.03 }, 2);
    emit(ledger, r, { type: 'request_usage', requestId: `${sharedPrefix}-first`, usage: rawUsage, costUsd: 0.02 }, 3);
    ledger.settle(r);
    expect(own(ledger)[0]?.tokens.total.value).toBe(240);
    expect(own(ledger)[0]?.cost.value).toBeCloseTo(0.05);
  });
  it('persists collection failure coverage, deduplicates survivors, and recovers only a fresh complete run total', () => {
    const dir = mkdtempSync(join(tmpdir(), 'designloom-usage-collection-failure-')); resources.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'ledger.sqlite'); let db = new Database(file); resources.push(() => db.close()); let ledger = createRunUsageLedger(db);
    const failRequest = (r: UsageRun) => {
      db.exec("CREATE TRIGGER reject_usage BEFORE INSERT ON usage_requests BEGIN SELECT RAISE(FAIL, 'transient usage write failure'); END");
      expect(() => emit(ledger, r, { type: 'request_usage', requestId: 'lost-call', usage: rawUsage, costUsd: 0.02 })).toThrow('transient usage write failure');
      ledger.recordCollectionFailure(r); db.exec('DROP TRIGGER reject_usage');
    };
    const first = run(); failRequest(first);
    emit(ledger, first, { type: 'request_usage', requestId: 'surviving-call', usage: rawUsage, costUsd: 0.03 }, 2);
    emit(ledger, first, { type: 'request_usage', requestId: 'surviving-call', usage: rawUsage, costUsd: 0.03 }, 3); ledger.settle(first);
    const before = own(ledger); resources.pop()!(); db = new Database(file); resources.push(() => db.close()); ledger = createRunUsageLedger(db);
    expect(own(ledger)).toEqual(before);
    expect(before[0]?.tokens.total).toMatchObject({ value: 120, availability: 'partial' });
    expect(before[0]?.cost).toMatchObject({ value: 0.03, availability: 'partial' });
    expect(before[0]?.limitations).toContain('usage_collection_failed');
    const complete = run({ id: 'complete-run-total' });
    emit(ledger, complete, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0.01 }); failRequest(complete);
    emit(ledger, complete, { type: 'request_usage', requestId: 'survivor', usage: rawUsage, costUsd: 0.03 }, 2);
    emit(ledger, complete, { type: 'usage', usageScope: 'run', usage: { input_tokens: 200, output_tokens: 40, total_tokens: 240 } }, 3); ledger.settle(complete);
    const recovered = own(ledger).find(a => a.runId === complete.id)!;
    expect(recovered.tokens.total).toMatchObject({ value: 240, availability: 'known' });
    expect(recovered.tokens.cacheRead.value).toBeNull(); expect(recovered.cost.value).toBeNull();
    expect(recovered.limitations).not.toContain('usage_collection_failed');
    ledger.setPrice('alice', { agentId: 'claude', model: 'model-b', sourceLabel: 'Operator B', inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 }, at);
    const failedModel = run({ id: 'failed-model-before-switch', resolvedModelId: 'model-a' }); failRequest(failedModel);
    const switchedModel = { ...failedModel, resolvedModelId: 'model-b' };
    emit(ledger, switchedModel, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0.04 }); ledger.settle(switchedModel);
    const mixedAfterFailure = own(ledger).find(a => a.runId === failedModel.id)!;
    expect(mixedAfterFailure.tokens.total).toMatchObject({ value: 120, availability: 'known' });
    expect(mixedAfterFailure.limitations).not.toContain('usage_collection_failed');
    expect(mixedAfterFailure.limitations).toContain('mixed_model_price_unattributed');
    expect(mixedAfterFailure.estimatedCost.value).toBeNull();
    const mutable = run({ id: 'changing-failed-run' }); failRequest(mutable);
    mutable.actorUserId = 'bob'; mutable.workspaceScope = { workspaceId: 'team-b' };
    ledger.recordCollectionFailure(mutable); mutable.retryAttemptCount = 1;
    emit(ledger, mutable, { type: 'request_usage', requestId: 'new-attempt-call', usage: rawUsage }); ledger.settle(mutable);
    const failedOriginal = own(ledger).find(a => a.runId === mutable.id)!;
    expect(failedOriginal).toMatchObject({ attempt: 0, actorUserId: 'alice', workspaceId: 'team-a' });
    expect(failedOriginal.limitations).toContain('usage_collection_failed');
    expect(own(ledger, 'bob').find(a => a.runId === mutable.id)?.attempt).toBe(1);
  });
  it('keeps missing, negative, estimated-context, and session-cumulative evidence unknown', () => {
    const ledger = fixture(); const r = run();
    emit(ledger, r, { type: 'usage', usageScope: 'sessionCumulative', usage: rawUsage, costUsd: 100 });
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: { input_tokens: -1, output_tokens: NaN, estimated_context_tokens: 500 }, costUsd: -2 }, 2);
    ledger.settle(r); const row = own(ledger)[0]!;
    expect(row.tokens.input.value).toBeNull(); expect(row.cost.value).toBeNull();
    ledger.setBudget('alice', 10);
    expect(ledger.budget('alice', at)).toMatchObject({ enforcement: 'advisory', status: 'unknown', knownSpendUsd: 0, unknownCostAttempts: 1 });
  });
  it('uses only Codex independent turn evidence and never charges a cumulative session snapshot', () => {
    const ledger = fixture(); const r = run({ agentId: 'codex' });
    emit(ledger, r, { type: 'usage', usageScope: 'sessionCumulative', usage: { input_tokens: 9000, output_tokens: 1000 }, evaluationTurnUsage: { input: 40, output: 0, total: 40, modelCalls: 1 } });
    ledger.settle(r);
    expect(own(ledger)[0]?.tokens.input.value).toBe(40);
    expect(own(ledger)[0]?.tokens.output.value).toBe(0);
    expect(own(ledger)[0]?.cost.value).toBeNull();
    const unknown = run({ id: 'run-unknown', agentId: 'codex' });
    emit(ledger, unknown, { type: 'usage', usageScope: 'sessionCumulative', usage: rawUsage, evaluationTurnUsage: null }); ledger.settle(unknown);
    expect(own(ledger).find(a => a.runId === unknown.id)?.tokens.total.value).toBeNull();
  });
  it('preserves retry and manual-resume attempts without reusing their charges or actor', () => {
    const ledger = fixture(); const first = run();
    emit(ledger, first, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0.01 });
    const retry = run({ retryAttemptCount: 1 });
    emit(ledger, retry, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0.02 }, 2); ledger.settle(retry);
    const resume = run({ cumulativeRetryAttemptCount: 1, manualResumeAttemptCount: 1, retryAttemptCount: 0 });
    emit(ledger, resume, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0.03 }, 3); ledger.settle(resume);
    emit(ledger, run({ id: 'run-b', actorUserId: 'bob' }), { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 5 });
    expect(own(ledger).map(a => a.attempt)).toEqual([0, 1, 2]);
    expect(ledger.totals(own(ledger)).cost.value).toBeCloseTo(0.06);
    expect(ledger.list({ projectId: 'project-a', ...usageMonth(at) })).toHaveLength(4);
  });
  it('keeps invalidated Codex turn evidence partial after settlement and database reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'designloom-usage-invalid-turn-')); resources.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'ledger.sqlite'); const ledger = fixture(file); const r = run({ agentId: 'codex' });
    emit(ledger, r, { type: 'usage', usageScope: 'sessionCumulative', evaluationTurnUsage: { input: 40, output: 0, total: 40 }, usage: rawUsage });
    emit(ledger, r, { type: 'usage', usageScope: 'sessionCumulative', evaluationTurnUsage: null, usage: rawUsage }, 2);
    expect(own(ledger)[0]?.tokens.input).toMatchObject({ value: 40, availability: 'partial' });
    // A later good-looking snapshot cannot erase the missing coverage.
    emit(ledger, r, { type: 'usage', usageScope: 'sessionCumulative', evaluationTurnUsage: { input: 60, output: 0, total: 60 }, usage: rawUsage }, 3);
    ledger.settle(r); const before = own(ledger); resources.pop()!(); const reopened = fixture(file);
    expect(own(reopened)).toEqual(before);
    expect(before[0]?.tokens.input).toMatchObject({ value: 60, availability: 'partial', source: 'provider_reported' });
    expect(before[0]?.tokens.total.availability).toBe('partial');
    expect(before[0]?.estimatedCost.value).toBeNull();
    expect(before[0]?.limitations).toContain('turn_usage_invalidated');
  });
  it('preserves reported mixed-model facts without applying the last model price to earlier calls', () => {
    const dir = mkdtempSync(join(tmpdir(), 'designloom-usage-mixed-model-')); resources.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'ledger.sqlite'); const ledger = fixture(file); const first = run({ resolvedModelId: 'model-a' });
    const quote = { agentId: 'claude', sourceLabel: 'Operator contract', inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75 };
    ledger.setPrice('alice', { ...quote, model: 'model-a' }, at);
    ledger.setPrice('alice', { ...quote, model: 'model-b', inputUsdPerMillion: 99 }, at);
    emit(ledger, first, { type: 'request_usage', requestId: 'model-a-call', usage: rawUsage, costUsd: 0.02 });
    const second = run({ resolvedModelId: 'model-b' });
    emit(ledger, second, { type: 'request_usage', requestId: 'model-b-call', usage: rawUsage, costUsd: 0.03 }, 2);
    emit(ledger, first, { type: 'request_usage', requestId: 'model-a-next-call', usage: rawUsage, costUsd: 0.01 }, 3);
    ledger.settle(first); const before = own(ledger); resources.pop()!(); const reopened = fixture(file);
    expect(own(reopened)).toEqual(before); const row = before[0]!;
    expect(row.tokens.total).toMatchObject({ value: 360, availability: 'known' });
    expect(row.cost.value).toBeCloseTo(0.06); expect(row.cost.availability).toBe('known');
    expect(row.estimatedCost.value).toBeNull(); expect(row.priceQuote).toBeNull();
    expect(row.limitations).toContain('mixed_model_price_unattributed');
    const actual = run({ id: 'first-actual-model-b' });
    emit(reopened, actual, { type: 'request_usage', requestId: 'b1', model: 'model-b', usage: rawUsage });
    emit(reopened, actual, { type: 'request_usage', requestId: 'b2', usage: rawUsage }, 2); reopened.settle(actual);
    const actualRow = own(reopened).find(a => a.runId === actual.id)!;
    expect(actualRow.model).toBe('model-b');
    expect(actualRow.limitations).not.toContain('mixed_model_price_unattributed');
    expect(actualRow.estimatedCost.availability).toBe('known');
  });
  it('snapshots operator quote provenance separately from a missing bill', () => {
    const ledger = fixture(); const r = run();
    ledger.setPrice('alice', { agentId: 'claude', model: 'model-a', sourceLabel: 'Operator contract 2026-10', inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75 }, at);
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: rawUsage }); ledger.settle(r);
    const before = own(ledger)[0]!;
    expect(before.cost.value).toBeNull();
    expect(before.estimatedCost).toMatchObject({ value: 0.0006, source: 'operator_quote', confidence: 'estimated' });
    ledger.setPrice('alice', { ...before.priceQuote!, inputUsdPerMillion: 99 }, at + 100);
    expect(own(ledger)[0]?.priceQuote?.inputUsdPerMillion).toBe(3);
    expect(ledger.prices('bob')).toEqual([]);
  });
  it('never estimates omitted cache or unknown accounting fields as zero', () => {
    const ledger = fixture(); const r = run();
    ledger.setPrice('alice', { agentId: 'claude', model: 'model-a', sourceLabel: 'Operator', inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: null }, at);
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: { input_tokens: 100, output_tokens: 20 } }); ledger.settle(r);
    expect(own(ledger)[0]?.estimatedCost.value).toBeNull();
  });
  it('keeps overflowing derived quotes and token sums unknown while preserving reported zero', () => {
    const ledger = fixture(); const r = run();
    ledger.setPrice('alice', { agentId: 'claude', model: 'model-a', sourceLabel: 'Finite operator quote', inputUsdPerMillion: 1e308, outputUsdPerMillion: 1e308, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 }, at);
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: rawUsage, costUsd: 0 }); ledger.settle(r);
    const quoted = own(ledger)[0]!;
    expect(quoted.estimatedCost).toMatchObject({ value: null, availability: 'unknown', source: 'unknown', confidence: 'unknown' });
    expect(quoted.cost).toMatchObject({ value: 0, availability: 'known' });
    const overflow = run({ id: 'unsafe-token-sum' });
    for (const requestId of ['first', 'second']) emit(ledger, overflow, { type: 'request_usage', requestId, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 0, total_tokens: Number.MAX_SAFE_INTEGER }, costUsd: 0 });
    ledger.settle(overflow);
    expect(own(ledger).find(a => a.runId === overflow.id)?.tokens.input).toMatchObject({ value: null, availability: 'unknown' });
    expect(ledger.totals(own(ledger)).tokens.total).toMatchObject({ value: 120, availability: 'partial' });
    const serialized = JSON.stringify(own(ledger));
    expect(serialized).not.toContain('Infinity');
    expect(JSON.parse(serialized)[0].estimatedCost.availability).toBe('unknown');
  });
  it('imports historical run identity without false zero, and marks interrupted attempts after restart', () => {
    const ledger = fixture(); const dir = mkdtempSync(join(tmpdir(), 'designloom-legacy-usage-')); resources.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'legacy')); writeFileSync(join(dir, 'legacy/state.json'), JSON.stringify({ ...run({ id: 'legacy' }), userPrompt: 'private prompt', events: [{ type: 'usage', input_tokens: 123 }] }));
    importHistoricalRunUsage(ledger, dir); importHistoricalRunUsage(ledger, dir);
    expect(own(ledger)[0]?.tokens.total.value).toBeNull();
    expect(own(ledger)[0]?.limitations).toContain('historical_usage_not_collected');
    emit(ledger, run({ id: 'active' }), { type: 'usage', usageScope: 'run', usage: rawUsage }); ledger.recoverInterrupted();
    expect(own(ledger).find(a => a.runId === 'active')?.status).toBe('interrupted');
    expect(JSON.stringify(own(ledger))).not.toContain('private prompt');
  });
});

describe('P4 usage attribution', () => {
  const day = 86_400_000;
  const counts = (ledger: ReturnType<typeof fixture>, runId: string) => ledger.listRuns({ filter: {}, from: 0, to: at + 10 * day, limit: 50 })!.items.find(i => i.runId === runId)!;
  it('prefers agent stream usage over proxy usage and records the routed credential', () => {
    const ledger = fixture();
    const r = run({ id: 'stream', credentialRoute: { credentialId: 'cred-1', kind: 'copilot' } });
    ledger.observe(r, { timestamp: at, event: 'start', data: {} });
    expect(ledger.observeProxyUsage('stream', { model: 'gpt-mapped', usage: { prompt_tokens: 7, completion_tokens: 1 } })).toBe(true);
    emit(ledger, r, { type: 'usage', usageScope: 'run', usage: rawUsage, model: 'gpt-mapped' });
    ledger.settle(r);
    expect(counts(ledger, 'stream')).toMatchObject({ source: 'agent_stream', credentialId: 'cred-1', providerKind: 'copilot', model: 'gpt-mapped', inputTokens: 100, outputTokens: 20, totalTokens: 120, requests: 1, endStatus: 'succeeded', durationMs: 100 });
  });
  it('falls back to the Copilot proxy usage, taking the mapped model, then to unknown', () => {
    const ledger = fixture();
    const proxied = run({ id: 'proxied', model: 'claude-sonnet', credentialRoute: { credentialId: 'cred-1', kind: 'copilot' } });
    ledger.observe(proxied, { timestamp: at, event: 'start', data: {} });
    ledger.observeProxyUsage('proxied', { model: 'gpt-5-mapped', usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, completion_tokens_details: { reasoning_tokens: 2 } } });
    ledger.observeProxyUsage('proxied', { model: 'gpt-5-mapped', usage: { input_tokens: 10, output_tokens: 1 } });
    ledger.settle(proxied);
    expect(counts(ledger, 'proxied')).toMatchObject({ source: 'provider_proxy', model: 'gpt-5-mapped', requests: 2, inputTokens: 40, outputTokens: 6, reasoningTokens: 2 });
    expect(ledger.observeProxyUsage('proxied', { model: null, usage: { input_tokens: 1 } })).toBe(false);
    const none = run({ id: 'none', status: 'failed' });
    ledger.settle(none);
    expect(counts(ledger, 'none')).toMatchObject({ source: 'unknown', credentialId: 'personal', providerKind: null, inputTokens: null, requests: null, endStatus: 'failed' });
    const summary = ledger.summarize({ filter: {}, from: at, to: at + day, group: 'credential', bucket: 'day' });
    expect(summary.totals).toMatchObject({ runs: 2, attempts: 2, unknownAttempts: 1, requests: 2, inputTokens: 40 });
    expect(summary.groups.map(g => g.key)).toEqual(['cred-1', 'personal']);
  });
  it('buckets across UTC days and hours, zero-fills, and groups by user', () => {
    const ledger = fixture();
    const settle = (id: string, actor: string, start: number, input: number) => {
      const r = run({ id, actorUserId: actor, createdAt: start, terminalAt: start + 10 });
      ledger.observe(r, { timestamp: start, event: 'agent', data: { type: 'usage', usageScope: 'run', usage: { input_tokens: input, output_tokens: 0 } } });
      ledger.settle(r);
    };
    settle('d0-late', 'alice', at + day - 1, 5);
    settle('d1-early', 'alice', at + day, 7);
    settle('d1-bob', 'bob', at + day + 3_600_000, 11);
    const byDay = ledger.summarize({ filter: {}, from: at, to: at + 3 * day, group: 'user', bucket: 'day' });
    expect(byDay.series.map(p => [p.bucketStart - at, p.inputTokens])).toEqual([[0, 5], [day, 18], [2 * day, 0]]);
    expect(byDay.groups.map(g => [g.key, g.totals.inputTokens, g.series.map(p => p.inputTokens)])).toEqual([['alice', 12, [5, 7, 0]], ['bob', 11, [0, 11, 0]]]);
    const mine = ledger.summarize({ filter: { actorUserId: 'bob' }, from: at + day, to: at + day + 3 * 3_600_000, group: 'agent', bucket: 'hour' });
    expect(mine.series.map(p => p.inputTokens)).toEqual([0, 11, 0]);
    expect(mine.totals.runs).toBe(1);
  });
  it('paginates run records newest first with an opaque cursor', () => {
    const ledger = fixture();
    for (const i of [1, 2, 3]) ledger.settle(run({ id: `r${i}`, createdAt: at + i, terminalAt: at + i + 1 }));
    const first = ledger.listRuns({ filter: {}, from: at, to: at + day, limit: 2 })!;
    expect(first.items.map(i => i.runId)).toEqual(['r3', 'r2']);
    const second = ledger.listRuns({ filter: {}, from: at, to: at + day, limit: 2, cursor: first.nextCursor })!;
    expect(second.items.map(i => i.runId)).toEqual(['r1']); expect(second.nextCursor).toBeNull();
    expect(ledger.listRuns({ filter: {}, from: at, to: at + day, limit: 2, cursor: 'garbage' })).toBeNull();
  });
  it('prunes attempts past retention with their evidence, keeping active ones', () => {
    const db = new Database(':memory:'); resources.push(() => db.close()); const ledger = createRunUsageLedger(db);
    const old = run({ id: 'old', createdAt: at - 100 * day, terminalAt: at - 100 * day + 1, credentialRoute: { credentialId: 'c', kind: 'copilot' } });
    ledger.observe(old, { timestamp: old.createdAt, event: 'start', data: {} });
    ledger.observeProxyUsage('old', { model: 'm', usage: { input_tokens: 1 } });
    emit(ledger, old, { type: 'request_usage', requestId: 'x', usage: rawUsage });
    ledger.settle(old);
    const active = run({ id: 'active', createdAt: at - 100 * day });
    ledger.observe(active, { timestamp: active.createdAt, event: 'start', data: {} });
    ledger.settle(run({ id: 'fresh' }));
    expect(ledger.prune(at - 90 * day)).toBe(1);
    expect((db.prepare('SELECT run_id FROM usage_attempts ORDER BY run_id').all() as Array<{ run_id: string }>).map(r => r.run_id)).toEqual(['active', 'fresh']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_proxy_responses').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_requests').get()).toEqual({ n: 0 });
  });
  it('adds attribution columns to a pre-P4 database in place', () => {
    const db = new Database(':memory:'); resources.push(() => db.close());
    db.exec(`CREATE TABLE usage_attempts (run_id TEXT NOT NULL, attempt INTEGER NOT NULL, actor_user_id TEXT, project_id TEXT, workspace_id TEXT, agent_id TEXT, model TEXT,
      started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(run_id, attempt));`);
    db.prepare("INSERT INTO usage_attempts VALUES ('legacy',0,'alice',NULL,NULL,'claude','m',?,?,'settled','{\"aggregate\":null,\"uncertain\":false,\"quote\":null}')").run(at, at + 1);
    const ledger = createRunUsageLedger(db);
    expect(counts(ledger, 'legacy')).toMatchObject({ source: 'unknown', credentialId: null, endStatus: 'settled' });
    expect(ledger.summarize({ filter: {}, from: at, to: at + day, group: 'credential', bucket: 'day' }).groups[0]?.key).toBeNull();
  });
});

describe('P4 workspace daily budget', () => {
  it('counts the current UTC day only and is exceeded at the limit', () => {
    const ledger = fixture(); const day = 86_400_000;
    const settle = (id: string, start: number, total: number) => {
      const r = run({ id, workspaceScope: { workspaceId: 'team-a' }, createdAt: start, terminalAt: start + 1 });
      ledger.observe(r, { timestamp: start, event: 'agent', data: { type: 'usage', usageScope: 'run', usage: { input_tokens: total, output_tokens: 0, total_tokens: total } } });
      ledger.settle(r);
    };
    settle('yesterday', at - 1, 500);
    settle('today', at + 10, 60);
    expect(ledger.workspaceBudget('team-a', at + day - 1)).toMatchObject({ dailyTokenLimit: null, usedTokens: 60, status: 'not_configured', periodStart: at });
    ledger.setWorkspaceBudget('team-a', 100);
    expect(ledger.workspaceBudget('team-a', at + 20).status).toBe('within');
    settle('today-2', at + 30, 40);
    expect(ledger.workspaceBudget('team-a', at + 40)).toMatchObject({ usedTokens: 100, status: 'exceeded' });
    expect(ledger.workspaceBudget('team-a', at + day).status).toBe('within');
    ledger.setWorkspaceBudget('team-a', null);
    expect(ledger.workspaceBudget('team-a', at + 40).status).toBe('not_configured');
  });
});
