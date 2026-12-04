// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, UsageAmount, UsagePriceQuote, UsageResponse } from '@open-design/contracts';
import { UsageSection } from '../../src/components/settings/usage/UsageSection';
import { authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const me = (id: string): AuthMeResponse => ({ mode: 'multi-user', principal: { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test` } }, hubOrigin: 'https://hub.example.test', isolation: { kind: 'process', sharedProcessAcknowledged: true }, loginPath: '/api/auth/login' });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { resolve, promise }; };
const amount = (value: number | null, unit: UsageAmount['unit'], source: UsageAmount['source'] = 'provider_reported', availability: UsageAmount['availability'] = value === null ? 'unknown' : 'known'): UsageAmount => ({ value, unit, availability, source: value === null ? 'unknown' : source, confidence: value === null ? 'unknown' : source === 'operator_quote' ? 'estimated' : 'reported' });
const quote: UsagePriceQuote = { agentId: 'byok-opencode', model: 'A-model', sourceLabel: 'Operator reference', inputUsdPerMillion: 3, outputUsdPerMillion: 5, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: 2, currency: 'USD', source: 'operator', recordedAt: Date.UTC(2026, 9, 1) };
function usageFixture(name = 'A'): UsageResponse {
  const tokens = { input: amount(10, 'tokens'), output: amount(13, 'tokens', 'agent_reported'), total: amount(23, 'tokens', 'provider_reported', 'partial'), cacheRead: amount(null, 'tokens'), cacheWrite: amount(0, 'tokens'), reasoning: amount(null, 'tokens') };
  return { scope: 'personal', periodStart: Date.UTC(2026, 9, 1), periodEnd: Date.UTC(2026, 10, 1),
    totals: { tokens, cost: amount(0, 'USD'), estimatedCost: amount(1.25, 'USD', 'operator_quote') },
    budget: { enforcement: 'advisory', monthlyLimitUsd: 20, knownSpendUsd: 0, unknownCostAttempts: 0, periodStart: Date.UTC(2026, 9, 1), periodEnd: Date.UTC(2026, 10, 1), status: 'within' },
    prices: [quote], attempts: [{ runId: `${name}-run-id`, attempt: 0, actorUserId: name, projectId: 'project-1', workspaceId: null, agentId: 'byok-opencode', model: `${name}-model`, startedAt: Date.UTC(2026, 9, 2, 12), endedAt: Date.UTC(2026, 9, 2, 12, 1), status: 'settled', tokens, cost: amount(0, 'USD'), estimatedCost: amount(1.25, 'USD', 'operator_quote'), priceQuote: quote, limitations: ['turn_usage_invalidated'] }] };
}
async function subject(id: string) { authSessionStore.setFetcher(async () => ({ kind: 'ok', me: me(id) })); await act(async () => { await refreshAuthSession(); }); }
beforeEach(() => authSessionStore.reset());
afterEach(() => { cleanup(); authSessionStore.reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('UsageSection', () => {
  it('keeps reported zero, estimates, partial counters and quote provenance distinct', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(usageFixture())));
    await subject('A'); render(<UsageSection />);
    await screen.findByRole('table', { name: 'Run attempts' });
    const reported = screen.getByText('Reported cost', { selector: 'span' }).parentElement!;
    const estimated = screen.getByText('Estimated cost', { selector: 'span' }).parentElement!;
    expect(within(reported).getByText('$0')).toBeTruthy();
    expect(within(estimated).getByText('$1.25')).toBeTruthy();
    expect(within(estimated).getByText('Operator quote · Estimated')).toBeTruthy();
    expect(screen.getAllByText(/Partial/).length).toBeGreaterThan(0);
    expect(screen.getByText('Run A-run-id, attempt 1')).toBeTruthy();
    expect(screen.getByText('Oct 1, 2026 — Oct 31, 2026 · UTC')).toBeTruthy();
    expect(screen.getByText(/Quote used: Operator reference/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('turn_usage_invalidated');
  });

  it('shows unknown costs and overflow budget subtotals as unknown, not zero', async () => {
    const data = usageFixture(); data.totals.cost = amount(null, 'USD'); data.attempts[0]!.cost = amount(null, 'USD');
    data.budget = { ...data.budget!, knownSpendUsd: null, unknownCostAttempts: 1, status: 'unknown' };
    vi.stubGlobal('fetch', vi.fn(async () => json(data)));
    await subject('A'); render(<UsageSection />);
    const budget = await screen.findByTestId('usage-budget');
    expect(within(budget).getByText('Known reported spend: Unknown.')).toBeTruthy();
    expect(within(budget).getByText('1 attempts have no complete reported cost.')).toBeTruthy();
    expect(within(budget).getByText('Reminder only')).toBeTruthy();
    expect(within(budget).queryByText('$0')).toBeNull();
  });

  it('writes an advisory budget and clears it with null through the same API', async () => {
    const data = usageFixture(); const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') { const body = JSON.parse(String(init.body)) as { monthlyLimitUsd: number | null }; bodies.push(body); data.budget!.monthlyLimitUsd = body.monthlyLimitUsd; return json(data.budget); }
      return json(data);
    }));
    await subject('A'); render(<UsageSection />);
    await screen.findByTestId('usage-budget');
    fireEvent.change(screen.getByLabelText('Monthly reminder amount (USD)'), { target: { value: '25' } }); fireEvent.click(screen.getByRole('button', { name: 'Save budget' }));
    await waitFor(() => { expect(bodies).toHaveLength(1); expect((screen.getByRole('button', { name: 'Save budget' }) as HTMLButtonElement).disabled).toBe(false); expect((screen.getByLabelText('Monthly reminder amount (USD)') as HTMLInputElement).value).toBe('25'); });
    fireEvent.change(screen.getByLabelText('Monthly reminder amount (USD)'), { target: { value: '' } }); fireEvent.click(screen.getByRole('button', { name: 'Save budget' }));
    await waitFor(() => expect(bodies).toEqual([{ monthlyLimitUsd: 25 }, { monthlyLimitUsd: null }]));
  });

  it('records quoted rates and their source without any key or actor fields', async () => {
    const data = usageFixture(); let body: unknown;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'PUT') { body = JSON.parse(String(init.body)); return json(quote); } return json(data); }));
    await subject('A'); render(<UsageSection />); await screen.findByTestId('usage-budget');
    fireEvent.change(screen.getByLabelText('Model identifier'), { target: { value: 'custom-model' } });
    fireEvent.change(screen.getByLabelText('Price source or reference'), { target: { value: 'My gateway rate card' } });
    fireEvent.change(screen.getByLabelText('Input USD per million tokens'), { target: { value: '2.5' } });
    fireEvent.change(screen.getByLabelText('Output USD per million tokens'), { target: { value: '7' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save price quote' }).closest('form')!);
    await waitFor(() => expect(body).toEqual({ agentId: 'byok-opencode', model: 'custom-model', sourceLabel: 'My gateway rate card', inputUsdPerMillion: 2.5, outputUsdPerMillion: 7, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: null }));
  });

  it('keeps a denied project scope empty rather than showing previous personal totals', async () => {
    const requests: string[] = []; const denied = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => { const url = String(input); requests.push(url); return url.includes('scope=project') ? denied.promise : json(usageFixture()); }));
    await subject('A'); render(<UsageSection projectId="gitlab-project" projectName="Shared repository" />); await screen.findByRole('table', { name: 'Run attempts' });
    fireEvent.click(screen.getByRole('button', { name: 'Shared repository' }));
    expect(screen.queryByRole('table')).toBeNull(); expect(screen.queryByTestId('usage-budget')).toBeNull();
    await act(async () => { denied.resolve(json({ error: { message: 'secret diagnostic must not appear' } }, 403)); await denied.promise; });
    expect(within(screen.getByTestId('usage-section')).getByRole('alert').textContent).toContain('This scope is unavailable');
    expect(requests).toContain('/api/usage?scope=project&projectId=gitlab-project');
    expect(document.body.textContent).not.toContain('secret diagnostic');
  });

  it('ignores a late A read after B mounts its own ledger', async () => {
    let actor = 'A'; const pending = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async () => actor === 'A' ? pending.promise : json(usageFixture('B'))));
    await subject(actor); render(<UsageSection />);
    actor = 'B'; await subject(actor); await screen.findByText('B-model', { selector: 'span' });
    await act(async () => { pending.resolve(json(usageFixture('A'))); await pending.promise; });
    expect(screen.getByText('B-model', { selector: 'span' })).toBeTruthy();
    expect(screen.queryByText('A-model', { selector: 'span' })).toBeNull();
  });

  it('does not replace a project read with a late personal budget refresh', async () => {
    const pending = deferred<Response>(); const reads: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') return pending.promise;
      reads.push(String(input));
      return json(String(input).includes('scope=project') ? { ...usageFixture('Project'), scope: 'project', budget: null, prices: [] } : usageFixture());
    }));
    await subject('A'); render(<UsageSection projectId="gitlab-project" projectName="Shared repository" />); await screen.findByTestId('usage-budget');
    fireEvent.click(screen.getByRole('button', { name: 'Save budget' }));
    fireEvent.click(screen.getByRole('button', { name: 'Shared repository' }));
    await screen.findByText('Project-model', { selector: 'span' });
    const before = reads.length;
    await act(async () => { pending.resolve(json(usageFixture().budget)); await pending.promise; });
    expect(reads).toHaveLength(before);
    expect(screen.getByText('Project-model', { selector: 'span' })).toBeTruthy();
    expect(screen.queryByTestId('usage-budget')).toBeNull();
  });

  it('does not reload B or replace its form when an A budget response arrives late', async () => {
    let actor = 'A'; const pending = deferred<Response>(); const reads: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { if (init?.method === 'PUT') return pending.promise; reads.push(actor); return json(usageFixture(actor)); }));
    await subject(actor); render(<UsageSection />); await screen.findByTestId('usage-budget');
    fireEvent.click(screen.getByRole('button', { name: 'Save budget' }));
    actor = 'B'; await subject(actor); await screen.findByText('B-model', { selector: 'span' });
    const bReads = reads.filter((id) => id === 'B').length;
    await act(async () => { pending.resolve(json({ ...usageFixture().budget, monthlyLimitUsd: 999 })); await pending.promise; });
    expect(reads.filter((id) => id === 'B')).toHaveLength(bReads);
    expect(screen.getByRole('button', { name: 'Save budget' })).not.toHaveProperty('disabled', true);
    expect((screen.getByLabelText('Monthly reminder amount (USD)') as HTMLInputElement).value).toBe('20');
  });
});
