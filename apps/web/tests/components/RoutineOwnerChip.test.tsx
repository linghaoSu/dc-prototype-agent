// @vitest-environment jsdom
// F13b W2 — RoutineOwnerChip states, hints, and the claim flow.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMeResponse, Routine } from '@open-design/contracts';

import { RoutineOwnerChip } from '../../src/components/automations/RoutineOwnerChip';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';

const USER_A = { id: 'u_a', email: 'a@example.test', name: 'Alice', image: 'https://img.example/a.png' };
const USER_B = { id: 'u_b', email: 'b@example.test', name: 'Bob' };

function me(user: typeof USER_A | typeof USER_B | null, mode: 'multi-user' | 'local' = 'multi-user'): AuthMeResponse {
  return {
    principal: user ? { kind: 'user', hubUserId: user.id, user, via: 'cookie' } : mode === 'local' ? { kind: 'local-implicit' } : null,
    mode,
    isolation: { kind: 'process', sharedProcessAcknowledged: true },
    hubOrigin: mode === 'multi-user' ? 'https://hub.example.test' : null,
    loginPath: '/api/auth/login',
  };
}

function routine(over: Partial<Routine> = {}): Routine {
  return {
    id: 'r-1', name: 'Daily digest', prompt: 'p',
    schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }, target: { mode: 'create_each_run' },
    skillId: null, agentId: null, enabled: true, nextRunAt: null, lastRun: null,
    owner: null, ownerState: 'not_applicable', lastSkip: null, createdAt: 1, updatedAt: 1,
    ...over,
  };
}

const ownerA = { hubUserId: 'u_a', user: USER_A, claimedAt: 5 };
const originalFetch = globalThis.fetch;

async function renderChip(r: Routine, who: AuthMeResponse, props: Partial<Parameters<typeof RoutineOwnerChip>[0]> = {}) {
  authSessionStore.setFetcher(async () => ({ kind: 'ok', me: who }));
  const utils = render(
    <I18nProvider initial="en">
      <RoutineOwnerChip routine={r} confirm={() => true} {...props} />
    </I18nProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return utils;
}

describe('RoutineOwnerChip (F13b W2)', () => {
  beforeEach(() => {
    authSessionStore.reset();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    authSessionStore.reset();
  });

  it('renders nothing on a single-user daemon', async () => {
    await renderChip(routine(), me(null, 'local'));
    expect(screen.queryByTestId('routine-owner-chip-r-1')).toBeNull();
  });

  it('present + other: avatar, name, credentials hint, [Change to me]', async () => {
    await renderChip(routine({ owner: ownerA, ownerState: 'present' }), me(USER_B));
    const pill = screen.getByTestId('routine-owner-r-1');
    expect(pill.textContent).toContain('Owner: Alice');
    expect(pill.querySelector('img')?.getAttribute('src')).toBe(USER_A.image);
    expect(screen.getByTestId('routine-owner-state-r-1').textContent).toBe('present');
    expect(screen.getByText("Runs with this user's credentials")).toBeTruthy();
    expect(screen.getByTestId('routine-claim-r-1').textContent).toBe('Change to me');
  });

  it('present + me: "your credentials" and no button', async () => {
    await renderChip(routine({ owner: ownerA, ownerState: 'present' }), me(USER_A));
    expect(screen.getByText('Runs with your credentials')).toBeTruthy();
    expect(screen.queryByTestId('routine-claim-r-1')).toBeNull();
  });

  it('signed_out: danger pill, skip text, sign-in hint when me', async () => {
    const at = Date.UTC(2026, 8, 10, 9, 0);
    await renderChip(routine({ owner: ownerA, ownerState: 'signed_out', lastSkip: { at, slotAt: at - 1000, reason: 'owner_signed_out' } }), me(USER_B));
    expect(screen.getByTestId('routine-owner-r-1').textContent).toContain('Owner signed out · Alice');
    expect(screen.getByText(/Skipped .+/).textContent).toContain(new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
    expect(screen.getByTestId('routine-claim-r-1')).toBeTruthy();
    cleanup();
    authSessionStore.reset();
    await renderChip(routine({ owner: ownerA, ownerState: 'signed_out' }), me(USER_A));
    expect(screen.getByText('Sign in again in this browser to resume scheduled runs')).toBeTruthy();
  });

  it('absent: "No owner", absent hint + will-skip, primary [Change to me]', async () => {
    await renderChip(routine({ ownerState: 'absent' }), me(USER_B));
    expect(screen.getByTestId('routine-owner-r-1').textContent).toBe('No owner');
    expect(screen.getByText(/This automation has no credentials to run with/).textContent).toContain('Scheduled runs are skipped until an owner signs in');
    expect(screen.getByTestId('routine-claim-r-1')).toBeTruthy();
  });

  it('confirm → POST claim → onChanged; refusal skips the request; failure renders inline', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const claimed = routine({ owner: { hubUserId: 'u_b', user: USER_B, claimedAt: 9 }, ownerState: 'present' });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: input.toString(), init });
      return new Response(JSON.stringify({ routine: claimed }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const onChanged = vi.fn();

    // Refused confirm: no request.
    await renderChip(routine({ ownerState: 'absent' }), me(USER_B), { onChanged, confirm: () => false });
    fireEvent.click(screen.getByTestId('routine-claim-r-1'));
    await act(async () => { await Promise.resolve(); });
    expect(calls).toHaveLength(0);
    cleanup();
    authSessionStore.reset();

    await renderChip(routine({ ownerState: 'absent' }), me(USER_B), { onChanged, headers: { 'x-od-workspace-id': 'w1' } });
    fireEvent.click(screen.getByTestId('routine-claim-r-1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(claimed));
    expect(calls[0]!.url).toBe('/api/routines/r-1/claim');
    expect(calls[0]!.init?.method).toBe('POST');
    expect((calls[0]!.init?.headers as Record<string, string>)['x-od-workspace-id']).toBe('w1');
    cleanup();
    authSessionStore.reset();

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'WORKSPACE_ACCESS_DENIED', message: 'nope' } }), { status: 403, headers: { 'content-type': 'application/json' } }),
    ) as typeof fetch;
    await renderChip(routine({ ownerState: 'absent' }), me(USER_B));
    fireEvent.click(screen.getByTestId('routine-claim-r-1'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Could not change owner: nope'));
  });
});
