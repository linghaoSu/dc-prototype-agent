// @vitest-environment jsdom
// W-notif — a `typeName:'review'` inbox row renders the `review.notify.*`
// sentence from its `payload` (locale-neutral hub) and its CTA navigates
// in-app to `/projects/:id/review/:iid` instead of opening a new window.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageCenter } from '../src/components/MessageCenter';
import { I18nProvider } from '../src/i18n';
import type { MessageCenterMessage } from '../src/message-center-client';
import * as router from '../src/router';

const reviewMessage: MessageCenterMessage = {
  id: 'msg_1',
  messageKey: 'review:p1:12:opened',
  audienceType: 'targeted',
  typeName: 'review',
  title: 'Bob sent work for review',
  body: "Bob's work in Checkout redesign is waiting for a review.",
  ctaLabel: 'Review',
  ctaUrl: '/projects/p1/review/12',
  publishedAt: '2026-09-08T10:00:00.000Z',
  readAt: null,
  payload: { kind: 'opened', projectId: 'p1', projectName: 'Checkout redesign', lineTitle: "Bob's work", actorName: 'Bob', iid: 12 },
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/me')) return Response.json({ principal: { kind: 'user' } });
    if (url.includes('/messages?')) return Response.json({ messages: [reviewMessage], nextCursor: null, unreadCount: 1 });
    if (url.includes('/read')) return Response.json({ ok: true });
    return new Response(null, { status: 404 });
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('MessageCenter review rows (W-notif)', () => {
  it('renders the review.notify sentence from payload and navigates in-app on CTA', async () => {
    const navigate = vi.spyOn(router, 'navigate').mockImplementation(() => {});
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<I18nProvider initial="en"><MessageCenter /></I18nProvider>);
    await waitFor(() => expect(screen.getByLabelText(/Open message center \(1 unread\)/u)).toBeTruthy());
    fireEvent.click(screen.getByTestId('message-center-trigger'));
    const row = await screen.findByTestId('message-center-item-msg_1');
    expect(row.textContent).toContain('Bob sent work for review in Checkout redesign');
    expect(row.textContent).not.toContain('is waiting for a review.');
    fireEvent.click(row.querySelector('button')!);
    fireEvent.click(await screen.findByTestId('message-center-cta-msg_1'));
    expect(navigate).toHaveBeenCalledWith({ kind: 'project', projectId: 'p1', conversationId: null, fileName: null, review: 12 });
    expect(open).not.toHaveBeenCalled();
    expect(document.body.textContent!.replace(/GitLab/gu, '')).not.toMatch(/\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo)\b/u);
  });
});
