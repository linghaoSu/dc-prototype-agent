// @vitest-environment jsdom
// F13b W3 — owner chip inside the Automations tab rows; owner-only
// Edit/Run/Delete in multi-user, everything visible in local.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, Routine } from '@open-design/contracts';

import { TasksView } from '../../src/components/TasksView';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';

const originalFetch = globalThis.fetch;
const USER_A = { id: 'u_a', email: 'a@example.test', name: 'Alice' };
const USER_B = { id: 'u_b', email: 'b@example.test', name: 'Bob' };

function me(user: typeof USER_A | null, mode: 'multi-user' | 'local' = 'multi-user'): AuthMeResponse {
  return {
    principal: user ? { kind: 'user', hubUserId: user.id, user, via: 'cookie' } : { kind: 'local-implicit' },
    mode,
    isolation: { kind: 'process', sharedProcessAcknowledged: true },
    hubOrigin: mode === 'multi-user' ? 'https://hub.example.test' : null,
    loginPath: '/api/auth/login',
  };
}

function makeRoutine(overrides: Partial<Routine> & Pick<Routine, 'id' | 'name'>): Routine {
  return {
    prompt: 'Run scheduled work.',
    schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
    target: { mode: 'create_each_run' },
    skillId: null,
    agentId: null,
    enabled: true,
    nextRunAt: null,
    lastRun: null,
    owner: null,
    ownerState: 'not_applicable',
    lastSkip: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

vi.mock('../../src/components/NewAutomationModal', () => ({
  NewAutomationModal: () => null,
  describeScheduleSummary: () => 'Daily at 9:00',
}));

function mockTasksFetch(routines: Routine[]) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = input.toString();
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url === '/api/routines') return json({ routines });
    if (url === '/api/projects') return json({ projects: [] });
    if (url === '/api/automation-templates') return json({ templates: [] });
    if (url === '/api/automation-proposals?status=pending-review') return json({ proposals: [] });
    if (url === '/api/automation-source-packets?limit=3') return json({ packets: [] });
    return new Response(JSON.stringify({}), { status: 404 });
  }) as typeof fetch;
}

const ownerA = { hubUserId: 'u_a', user: USER_A, claimedAt: 5 };

describe('TasksView owner chip (F13b W3)', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    authSessionStore.reset();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    authSessionStore.reset();
    vi.restoreAllMocks();
  });

  it('multi-user: chip renders per row; non-owner sees History + Change to me but no Edit/Run/Delete', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: me(USER_B) }));
    mockTasksFetch([
      makeRoutine({ id: 'owned', name: 'Owned by A', owner: ownerA, ownerState: 'present' }),
      makeRoutine({ id: 'mine', name: 'Mine', owner: { hubUserId: 'u_b', user: USER_B, claimedAt: 6 }, ownerState: 'present', createdAt: 2000 }),
    ]);
    render(<TasksView />);

    const owned = await screen.findByTestId('automation-row-owned');
    await waitFor(() => expect(screen.getByTestId('routine-owner-chip-owned')).toBeTruthy());
    expect(screen.getByTestId('routine-owner-state-owned').textContent).toBe('present');
    expect(screen.getByTestId('routine-claim-owned')).toBeTruthy();
    // Non-owner: no Run / Edit / Pause / Delete.
    expect(owned.querySelector('button[title="Run now and open the conversation"]')).toBeNull();
    expect(owned.querySelector('button[aria-label="Delete automation"]')).toBeNull();
    expect(Array.from(owned.querySelectorAll('button')).some((b) => b.textContent === 'Edit')).toBe(false);
    // History stays.
    expect(Array.from(owned.querySelectorAll('button')).some((b) => b.textContent?.includes('History'))).toBe(true);

    // Owner row: all actions, no claim button.
    const mine = screen.getByTestId('automation-row-mine');
    expect(screen.queryByTestId('routine-claim-mine')).toBeNull();
    expect(mine.querySelector('button[title="Run now and open the conversation"]')).not.toBeNull();
    expect(mine.querySelector('button[aria-label="Delete automation"]')).not.toBeNull();
  });

  it('local: no chip, every action visible', async () => {
    authSessionStore.setFetcher(async () => ({ kind: 'ok', me: me(null, 'local') }));
    mockTasksFetch([makeRoutine({ id: 'local-1', name: 'Local' })]);
    render(<TasksView />);
    const row = await screen.findByTestId('automation-row-local-1');
    await waitFor(() => expect(row.querySelector('button[title="Run now and open the conversation"]')).not.toBeNull());
    expect(screen.queryByTestId('routine-owner-chip-local-1')).toBeNull();
    expect(row.querySelector('button[aria-label="Delete automation"]')).not.toBeNull();
    expect(Array.from(row.querySelectorAll('button')).some((b) => b.textContent === 'Edit')).toBe(true);
  });
});
