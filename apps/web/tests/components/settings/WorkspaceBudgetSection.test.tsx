// @vitest-environment jsdom
// P4 · Settings → Workspace → daily token budget (contract `UsageWorkspaceBudget.canEdit`).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageWorkspaceBudget } from '@open-design/contracts';

import { I18nProvider } from '../../../src/i18n';
import { WorkspaceBudgetSection } from '../../../src/components/settings/workspace/WorkspaceBudgetSection';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const budget = (over: Partial<UsageWorkspaceBudget> = {}): UsageWorkspaceBudget => ({
  workspaceId: 'g1000', enforcement: 'enforced', dailyTokenLimit: 200000, usedTokens: 50000, periodStart: 0, periodEnd: 86_400_000,
  status: 'within', canEdit: true, adminContact: null, ...over,
});
let calls: Array<{ url: string; method: string; body: unknown }> = [];
let current: UsageWorkspaceBudget;

beforeEach(() => {
  calls = [];
  current = budget();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === '/api/usage/workspaces/g1000/budget' && method === 'GET') return json(200, current);
    if (url === '/api/usage/workspaces/g1000/budget' && method === 'PUT') {
      current = { ...current, dailyTokenLimit: (body as { dailyTokenLimit: number | null }).dailyTokenLimit, status: (body as { dailyTokenLimit: number | null }).dailyTokenLimit === null ? 'not_configured' : 'within' };
      return json(200, current);
    }
    return json(404, { error: { code: 'NOT_FOUND', message: url } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const renderSection = () => render(<I18nProvider initial="en"><WorkspaceBudgetSection workspaceId="g1000" workspaceName="Platform Design" /></I18nProvider>);

describe('WorkspaceBudgetSection', () => {
  it('an administrator edits the daily token limit and can remove it', async () => {
    renderSection();
    const input = await screen.findByTestId('workspace-budget-input') as HTMLInputElement;
    expect(input.value).toBe('200000');
    expect(screen.getByTestId('workspace-budget-usage')).toHaveTextContent('50,000');
    fireEvent.change(input, { target: { value: '500000' } });
    fireEvent.click(screen.getByTestId('workspace-budget-save'));
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ dailyTokenLimit: 500000 }));
    fireEvent.click(await screen.findByTestId('workspace-budget-clear'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT').at(-1)?.body).toEqual({ dailyTokenLimit: null }));
  });

  it('refuses a malformed limit without a request', async () => {
    renderSection();
    fireEvent.change(await screen.findByTestId('workspace-budget-input'), { target: { value: '12.5' } });
    expect(screen.getByTestId('workspace-budget-save')).toBeDisabled();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a member reads it, with the administrator contact when one is configured', async () => {
    current = budget({ canEdit: false, status: 'exceeded', usedTokens: 210000, adminContact: '#design-loom-help' });
    renderSection();
    expect(await screen.findByTestId('workspace-budget-readonly')).toHaveTextContent('#design-loom-help');
    expect(screen.queryByTestId('workspace-budget-input')).toBeNull();
    expect(screen.getByTestId('workspace-budget-status')).toHaveAttribute('data-status', 'exceeded');
  });
});
