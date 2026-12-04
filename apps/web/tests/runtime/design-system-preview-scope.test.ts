// #39 — the design-system preview scope keeper: learns a scope's expiry on
// first sight, renews ahead of it, swaps every URL to the replacement the
// daemon issues, and recovers a URL a thumbnail found refused.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS, parseDesignSystemPreviewUrl, withDesignSystemPreviewScope } from '@open-design/contracts';

import {
  currentDesignSystemPreviewUrl,
  recoverDesignSystemPreviewUrl,
  resetDesignSystemPreviewScopes,
  setDesignSystemPreviewScopeMinter,
  setDesignSystemPreviewScopeRenewer,
} from '../../src/runtime/design-system-preview-scope';

const URL_A = '/api/design-systems/user%3Adce6/preview/scope-aaaaaaaa/preview/app-create.html';
const URL_B = '/api/design-systems/user%3Adce6/preview/scope-aaaaaaaa/preview/components/core/button.html';

describe('design-system preview URL helpers (contracts)', () => {
  it('parse and rescope a preview URL, and leave other URLs alone', () => {
    expect(parseDesignSystemPreviewUrl(URL_A)).toEqual({ designSystemId: 'user:dce6', scope: 'scope-aaaaaaaa', path: 'preview/app-create.html' });
    expect(parseDesignSystemPreviewUrl('http://127.0.0.1:17572' + URL_A)?.scope).toBe('scope-aaaaaaaa');
    expect(parseDesignSystemPreviewUrl('/api/design-systems/user%3Adce6/static/tokens.css')).toBeNull();
    expect(withDesignSystemPreviewScope(URL_A, 'scope-bbbbbbbb')).toBe('/api/design-systems/user%3Adce6/preview/scope-bbbbbbbb/preview/app-create.html');
  });
});

describe('design-system preview scope keeper', () => {
  const calls: Array<{ designSystemId: string; scope: string; workspace?: { workspaceId: string; workspaceMemberId: string } | null }> = [];
  let replaceWith: string | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    calls.length = 0;
    replaceWith = null;
    resetDesignSystemPreviewScopes();
    setDesignSystemPreviewScopeRenewer(async (designSystemId, scope, workspace) => {
      calls.push({ designSystemId, scope, workspace: workspace ?? null });
      const next = replaceWith ?? scope;
      return { scope: next, expiresAt: Date.now() + 60 * 60 * 1000, replaced: next !== scope };
    });
  });
  afterEach(() => { setDesignSystemPreviewScopeRenewer(null); resetDesignSystemPreviewScopes(); vi.useRealTimers(); });

  it('a refused URL is renewed at once and comes back on the replacement scope; every URL on that scope follows', async () => {
    expect(currentDesignSystemPreviewUrl(URL_A)).toBe(URL_A);
    replaceWith = 'scope-bbbbbbbb';
    const recovered = await recoverDesignSystemPreviewUrl(URL_A);
    expect(calls).toEqual([{ designSystemId: 'user:dce6', scope: 'scope-aaaaaaaa', workspace: null }]);
    expect(recovered).toBe(withDesignSystemPreviewScope(URL_A, 'scope-bbbbbbbb'));
    expect(currentDesignSystemPreviewUrl(URL_B)).toBe(withDesignSystemPreviewScope(URL_B, 'scope-bbbbbbbb'));
    // A URL that is not a preview URL is untouched.
    expect(await recoverDesignSystemPreviewUrl('/api/design-systems/x/static/a.css')).toBe('/api/design-systems/x/static/a.css');
  });

  it('sends the workspace pair the URL was scoped with, so the daemon re-checks the holder in that workspace', async () => {
    const scoped = `${URL_A}?workspaceId=team-t&workspaceMemberId=memA-T`;
    await recoverDesignSystemPreviewUrl(scoped);
    expect(calls[0]!.workspace).toEqual({ workspaceId: 'team-t', workspaceMemberId: 'memA-T' });
    expect(currentDesignSystemPreviewUrl(scoped)).toBe(scoped);
  });

  it('renews the (current) scope ahead of its expiry, once per scope however many URLs ride it', async () => {
    await recoverDesignSystemPreviewUrl(URL_A);
    await recoverDesignSystemPreviewUrl(URL_B);
    expect(calls).toHaveLength(1);
    // Nothing until the lead window opens …
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS - 1000);
    expect(calls).toHaveLength(1);
    // … then one renewal, which re-arms itself against the new expiry.
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.scope).toBe('scope-aaaaaaaa');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 - DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS + 1000);
    expect(calls).toHaveLength(3);
  });

  it('a renewal the daemon refuses stops the schedule instead of looping', async () => {
    setDesignSystemPreviewScopeRenewer(async () => { calls.push({ designSystemId: 'x', scope: 'refused' }); return 'refused'; });
    expect(await recoverDesignSystemPreviewUrl(URL_A)).toBe(URL_A);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(calls).toHaveLength(1);
  });
});

// #72 — a daemon restart forgets every in-memory scope: renewal answers 404
// (null, as for project previews — `previewScopeRenewalFailure`). The keeper mints a fresh scope for the same holder and workspace
// and moves every URL on it; a refused renewal (403/5xx) mints nothing.
describe('design-system preview scope lost to a daemon restart (#72)', () => {
  const renewals: string[] = [];
  const mints: Array<{ designSystemId: string; workspace: { workspaceId: string; workspaceMemberId: string } | null }> = [];
  let minted = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    renewals.length = 0;
    mints.length = 0;
    minted = 0;
    resetDesignSystemPreviewScopes();
    setDesignSystemPreviewScopeMinter(async (designSystemId, workspace) => {
      mints.push({ designSystemId, workspace: workspace ?? null });
      minted += 1;
      return { scope: `scope-fresh-${minted}`, expiresAt: Date.now() + 60 * 60 * 1000, replaced: true };
    });
  });
  afterEach(() => {
    setDesignSystemPreviewScopeRenewer(null);
    setDesignSystemPreviewScopeMinter(null);
    resetDesignSystemPreviewScopes();
    vi.useRealTimers();
  });

  it('a lost scope is reminted once and every URL on it moves to the fresh scope', async () => {
    setDesignSystemPreviewScopeRenewer(async (_id, scope) => { renewals.push(scope); return null; });
    const scoped = `${URL_A}?workspaceId=team-t&workspaceMemberId=memA-T`;
    const recovered = await recoverDesignSystemPreviewUrl(scoped);
    expect(renewals).toEqual(['scope-aaaaaaaa']);
    expect(mints).toEqual([{ designSystemId: 'user:dce6', workspace: { workspaceId: 'team-t', workspaceMemberId: 'memA-T' } }]);
    expect(recovered).toBe(withDesignSystemPreviewScope(scoped, 'scope-fresh-1'));
    expect(currentDesignSystemPreviewUrl(URL_B)).toBe(withDesignSystemPreviewScope(URL_B, 'scope-fresh-1'));
  });

  it('a keeper that keeps losing its scope mints at most once per interval', async () => {
    setDesignSystemPreviewScopeRenewer(async (_id, scope) => { renewals.push(scope); return null; });
    await recoverDesignSystemPreviewUrl(URL_A);
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(6_000); // past the per-burst dedupe, inside the remint interval
      await recoverDesignSystemPreviewUrl(URL_A);
    }
    expect(mints).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await recoverDesignSystemPreviewUrl(URL_A);
    expect(mints).toHaveLength(2);
  });

  it('a refused renewal (403: the scope may still be alive) plus a missing page renews at most once per burst and mints nothing', async () => {
    setDesignSystemPreviewScopeRenewer(async (_id, scope) => { renewals.push(scope); return 'refused'; });
    for (let i = 0; i < 5; i += 1) expect(await recoverDesignSystemPreviewUrl(URL_A)).toBe(URL_A);
    expect(renewals).toHaveLength(1);
    expect(mints).toHaveLength(0);
  });
});

