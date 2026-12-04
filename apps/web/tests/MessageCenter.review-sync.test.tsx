// @vitest-environment jsdom
// Review notices reach an open inbox without waiting for the 60 s sync: a
// `review-changed` in an open project asks the mounted message center to
// re-read (debounced, so the daemon's own event and the hub-relayed one
// cost one read).

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageCenter } from '../src/components/MessageCenter';
import { I18nProvider } from '../src/i18n';
import { requestMessageCenterSync } from '../src/message-center-client';

let reads = 0;
beforeEach(() => {
  reads = 0;
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/me')) return Response.json({ principal: { kind: 'user' } });
    if (url.includes('/messages?')) { reads += 1; return Response.json({ messages: [], nextCursor: null, unreadCount: 0 }); }
    return new Response(null, { status: 404 });
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('MessageCenter review sync', () => {
  it('re-reads once after a burst of review sync requests', async () => {
    render(<I18nProvider initial="en"><MessageCenter /></I18nProvider>);
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    const before = reads;
    requestMessageCenterSync();
    requestMessageCenterSync();
    await waitFor(() => expect(reads).toBe(before + 1), { timeout: 4_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(reads).toBe(before + 1);
  });
});
