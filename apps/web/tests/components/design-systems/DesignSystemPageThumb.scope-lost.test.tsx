// @vitest-environment jsdom

// #72 — a thumbnail whose scope a daemon restart forgot: its load probe finds
// the page refused, the keeper's renewal answers "lost", a fresh scope is
// minted once, and the frame remounts on it. A refused renewal mints nothing.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DesignSystemPageThumb } from '../../../src/components/design-systems/DesignSystemPageThumb';
import {
  resetDesignSystemPreviewScopes,
  setDesignSystemPreviewScopeMinter,
  setDesignSystemPreviewScopeRenewer,
} from '../../../src/runtime/design-system-preview-scope';

const URL_A = '/api/design-systems/user%3Adce6/preview/scope-aaaaaaaa/preview/app-create.html';

describe('DesignSystemPageThumb on a scope the daemon lost (#72)', () => {
  const mints: string[] = [];
  beforeEach(() => {
    mints.length = 0;
    resetDesignSystemPreviewScopes();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    setDesignSystemPreviewScopeMinter(async (designSystemId) => {
      mints.push(designSystemId);
      return { scope: 'scope-fresh-1', expiresAt: Date.now() + 60 * 60 * 1000, replaced: true };
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    setDesignSystemPreviewScopeRenewer(null);
    setDesignSystemPreviewScopeMinter(null);
    resetDesignSystemPreviewScopes();
  });

  it('remounts the frame on a freshly minted scope after its renewal answers lost', async () => {
    // First sight renews and learns nothing (the scope is already gone), then the load probe recovers.
    setDesignSystemPreviewScopeRenewer(async () => null);
    render(<DesignSystemPageThumb src={URL_A} title="App" height={120} lazy={false} />);
    await act(async () => { await Promise.resolve(); });
    const frame = () => screen.getByTestId('design-system-page-thumb').querySelector('iframe')!;
    await act(async () => {
      fireEvent.load(frame());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => expect(frame().getAttribute('src')).toBe(URL_A.replace('scope-aaaaaaaa', 'scope-fresh-1')));
    expect(mints).toEqual(['user:dce6']);
  });

  it('a refused renewal keeps the frame on its scope and mints nothing', async () => {
    setDesignSystemPreviewScopeRenewer(async () => 'refused');
    render(<DesignSystemPageThumb src={URL_A} title="App" height={120} lazy={false} />);
    const frame = () => screen.getByTestId('design-system-page-thumb').querySelector('iframe')!;
    await act(async () => {
      fireEvent.load(frame());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(frame().getAttribute('src')).toBe(URL_A);
    expect(mints).toEqual([]);
  });
});
