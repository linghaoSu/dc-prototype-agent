// @vitest-environment jsdom
// F14e W-presence — mode → dot tone / sentence; `presenceStale` greys and
// titles the dots; the heartbeat body derives `ref`/`mode` from
// streaming / editMode / viewingLine.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProjectVersionBanner } from '../../src/components/ProjectVersionBanner';
import { I18nProvider } from '../../src/i18n';
import { headlinePresence, heartbeatMode, heartbeatRef, presenceDotTone, presenceSentenceKey } from '../../src/runtime/team-work/presence-badge';
import { WORK, mei, mine } from './fixtures';

afterEach(cleanup);

describe('presence badge (W-presence)', () => {
  it('maps mode → tone and sentence; headline prefers an editor, then a runner, never the viewer', () => {
    expect(presenceDotTone('viewing')).toBe('neutral');
    expect(presenceDotTone('editing')).toBe('accent');
    expect(presenceDotTone('running')).toBe('spinner');
    expect(presenceSentenceKey('editing')).toBe('teamWork.editingNow');
    expect(presenceSentenceKey('running')).toBe('teamWork.runningNow');
    expect(presenceSentenceKey('viewing')).toBe('teamWork.viewingNow');
    const members = [
      { memberId: 'v', displayName: 'V', avatarUrl: null, mode: 'viewing' as const, heartbeatAt: 't' },
      { memberId: 'r', displayName: 'R', avatarUrl: null, mode: 'running' as const, heartbeatAt: 't' },
      { memberId: 'e', displayName: 'E', avatarUrl: null, mode: 'editing' as const, heartbeatAt: 't' },
    ];
    expect(headlinePresence(members)?.memberId).toBe('e');
    expect(headlinePresence(members, 'e')?.memberId).toBe('r');
    expect(headlinePresence(members.slice(0, 1), 'v')).toBeNull();
  });
  it('heartbeat body: mode from streaming/editMode, ref from the pinned line else the own line', () => {
    expect(heartbeatMode({ streaming: true, editMode: true })).toBe('running');
    expect(heartbeatMode({ streaming: false, editMode: true })).toBe('editing');
    expect(heartbeatMode({ streaming: false, editMode: false })).toBe('viewing');
    expect(heartbeatRef({ viewingLineRef: mei.ref, ownLineRef: mine.ref })).toBe(mei.ref);
    expect(heartbeatRef({ viewingLineRef: null, ownLineRef: mine.ref })).toBe(mine.ref);
    expect(heartbeatRef({ viewingLineRef: null, ownLineRef: null })).toBeNull();
  });
  it('the banner renders the sentence "Mei is editing now" while viewing Mei and greys the dots when the relay is stale', () => {
    const { rerender } = render(<I18nProvider initial="en"><ProjectVersionBanner version={mei.head} canRestore={false} onBackToCurrent={vi.fn()} onRestore={vi.fn()} work={WORK} viewingLine={mei} /></I18nProvider>);
    const sentence = screen.getByTestId('work-switcher-sentence').textContent ?? '';
    expect(sentence).toContain("Viewing Mei's work");
    expect(sentence).toContain('Mei is editing now');
    expect(sentence).toContain('read-only');
    const dots = screen.getByTestId('work-presence-dots');
    expect(dots.getAttribute('data-stale')).toBe('false');
    expect(dots.querySelector('[data-tone]')!.getAttribute('data-tone')).toBe('accent');
    rerender(<I18nProvider initial="en"><ProjectVersionBanner version={mei.head} canRestore={false} onBackToCurrent={vi.fn()} onRestore={vi.fn()} work={{ ...WORK, presenceStale: true }} viewingLine={mei} /></I18nProvider>);
    const stale = screen.getByTestId('work-presence-dots');
    expect(stale.getAttribute('data-stale')).toBe('true');
    expect(stale.getAttribute('title')).toBe("Who's here may be out of date");
  });
});
