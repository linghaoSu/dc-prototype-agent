// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, UsageCounts, UsageSummaryGroupRow, UsageSummaryResponse } from '@open-design/contracts';
import { UsageAttribution } from '../../src/components/settings/usage/UsageAttribution';
import { authSessionAuthorityGeneration, authSessionStore, refreshAuthSession } from '../../src/runtime/auth/use-auth-session';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const me = (id: string): AuthMeResponse => ({ mode: 'multi-user', principal: { kind: 'user', hubUserId: id, via: 'cookie', user: { id, email: `${id}@example.test` } }, hubOrigin: 'https://hub.example.test', isolation: { kind: 'process', sharedProcessAcknowledged: true }, loginPath: '/api/auth/login' });
const day = 86_400_000;
const start = Date.UTC(2026, 9, 1);
const counts = (total: number, extra: Partial<UsageCounts> = {}): UsageCounts => ({ runs: 1, attempts: 1, requests: 2, inputTokens: total, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: total, unknownAttempts: 0, ...extra });
const row = (key: string | null, total: number): UsageSummaryGroupRow => ({ key, totals: counts(total), series: [0, 1, 2].map((i) => ({ bucketStart: start + i * day, ...counts(i === 2 ? total : 0) })) });
function summary(keys: Array<string | null>, canReadAll = false): UsageSummaryResponse {
  const groups = keys.map((key, i) => row(key, (keys.length - i) * 100));
  return { group: 'credential', bucket: 'day', scope: 'mine', from: start, to: start + 3 * day, canReadAll,
    totals: counts(groups.reduce((sum, g) => sum + g.totals.totalTokens, 0), { runs: keys.length, unknownAttempts: 1 }),
    series: [0, 1, 2].map((i) => ({ bucketStart: start + i * day, ...counts(0) })), groups };
}
async function subject(id: string) { authSessionStore.setFetcher(async () => ({ kind: 'ok', me: me(id) })); await act(async () => { await refreshAuthSession(); }); }
beforeEach(() => authSessionStore.reset());
afterEach(() => { cleanup(); authSessionStore.reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('UsageAttribution', () => {
  it('shows totals, a legend for several series, folds the tail into Other and opens a credential', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => { urls.push(String(input)); return json(summary(['cred-a', 'personal', 'cred-b', 'cred-c', 'cred-d', 'cred-e', null])); }));
    await subject('A');
    const open = vi.fn();
    render(<UsageAttribution authorityEpoch={authSessionAuthorityGeneration()} projectId={null} projectName={null} onOpenCredential={open} />);
    const table = await screen.findByRole('table', { name: 'Totals by Credential' });
    expect(urls[0]).toBe('/api/usage/summary?group=credential&bucket=day&from=7d');
    expect(within(table).getByText('Personal keys')).toBeTruthy();
    expect(within(table).getByText('Not recorded')).toBeTruthy();
    const legend = screen.getByRole('list');
    expect(within(legend).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['cred-a', 'Personal keys', 'cred-b', 'cred-c', 'Other']);
    expect(screen.getByText('1 attempt(s) reported no usage and are not in the token totals.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'All users' })).toBeNull();
    const credentialRow = within(table).getByText('cred-a').closest('tr')!;
    fireEvent.click(within(credentialRow).getByRole('button', { name: 'Open in My credentials' }));
    expect(open).toHaveBeenCalledWith('cred-a');
    expect(within(within(table).getByText('Personal keys').closest('tr')!).queryByRole('button')).toBeNull();
  });
  it('switches dimension and range, and offers all users only when the daemon allows it', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => { urls.push(String(input)); return json(summary(['alice'], true)); }));
    await subject('root');
    render(<UsageAttribution authorityEpoch={authSessionAuthorityGeneration()} projectId="p1" projectName="Shared" />);
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'User' }));
    fireEvent.click(screen.getByRole('button', { name: 'Last 24 hours' }));
    fireEvent.click(await screen.findByRole('button', { name: 'All users' }));
    fireEvent.click(screen.getByRole('button', { name: 'Everyone in Shared' }));
    await waitFor(() => expect(urls).toContain('/api/usage/summary?group=user&bucket=hour&from=24h&projectId=p1'));
    expect(urls).toContain('/api/usage/summary?group=user&bucket=hour&from=24h&scope=all');
    // A single series needs no legend box.
    expect(screen.queryByRole('list')).toBeNull();
  });
  it('treats a denied or malformed answer as an error, never as an empty chart', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ scope: 'personal', attempts: [] })));
    await subject('A');
    render(<UsageAttribution authorityEpoch={authSessionAuthorityGeneration()} projectId={null} projectName={null} />);
    expect((await screen.findByRole('alert')).textContent).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
