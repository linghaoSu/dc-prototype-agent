// F14e T-presence-c (hub half) + §3.1 — presence gains `ref` + `mode`:
// verbatim passthrough, grammar failure → null, unknown mode dropped,
// `changed` flips on a line switch, TTL sweep is the only expiry, `evictMember`
// clears line presence, roster released when empty.
import { describe, expect, it } from 'vitest';

import { DEFAULT_PRESENCE_TTL_MS, PresenceService } from '../src/server/presence-service.js';
import type { WorkspaceMemberRow } from '../src/server/store.js';

const T0 = new Date('2026-09-08T10:00:00.000Z');

function member(memberId: string, role: WorkspaceMemberRow['role'] = 'member'): WorkspaceMemberRow {
  const gitlabAccessLevel = role === 'owner' ? 50 : role === 'admin' ? 40 : 30;
  return { workspaceId: 'g1', userId: `u-${memberId}`, memberId, role, gitlabAccessLevel, displayName: memberId, avatarUrl: null, seenAt: null, updatedAt: T0.toISOString() };
}

function service(ttlMs = DEFAULT_PRESENCE_TTL_MS) {
  let nowMs = T0.getTime();
  const svc = new PresenceService({ ttlMs, now: () => new Date(nowMs) });
  return { svc, advance: (ms: number) => { nowMs += ms; } };
}

describe('PresenceService ref/mode (F14e §3.1)', () => {
  it('stores ref and mode verbatim, omits them when absent', () => {
    const { svc } = service();
    const a = svc.heartbeat('g1', 'p1', { clientId: 'c1', member: member('m_a'), ref: 'od/42-mei/main', mode: 'editing' });
    expect(a.viewers[0]).toMatchObject({ memberId: 'm_a', ref: 'od/42-mei/main', mode: 'editing' });
    const b = svc.heartbeat('g1', 'p1', { clientId: 'c2', member: member('m_b') });
    const bare = b.viewers.find((v) => v.memberId === 'm_b')!;
    expect('ref' in bare).toBe(false);
    expect('mode' in bare).toBe(false);
    const team = svc.heartbeat('g1', 'p1', { clientId: 'c3', member: member('m_c'), ref: 'main', mode: 'viewing' });
    expect(team.viewers.find((v) => v.memberId === 'm_c')).toMatchObject({ ref: 'main', mode: 'viewing' });
  });

  it('a ref that fails the grammar is stored as null; an unknown mode is dropped', () => {
    const { svc } = service();
    for (const bad of ['../x', 'refs/heads/od/1-a/main', 'od/x-a/main', 'od/1-a/Main', 'feature/x', 'od/1-a/' + 'z'.repeat(64)]) {
      const r = svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: bad, mode: 'editing' });
      expect(r.viewers[0]!.ref, bad).toBeNull();
    }
    const r = svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'main', mode: 'dancing' as never });
    expect(r.viewers[0]!.ref).toBe('main');
    expect('mode' in r.viewers[0]!).toBe(false);
  });

  it('changed flips when only ref or mode differs from the previous lease', () => {
    const { svc } = service();
    expect(svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'main', mode: 'viewing' }).changed).toBe(true);
    expect(svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'main', mode: 'viewing' }).changed).toBe(false);
    expect(svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'od/42-mei/main', mode: 'viewing' }).changed).toBe(true);
    expect(svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'od/42-mei/main', mode: 'editing' }).changed).toBe(true);
    expect(svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'od/42-mei/main', mode: 'editing' }).changed).toBe(false);
    // filePath alone still does not announce (unchanged F13 behaviour).
    expect(svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'od/42-mei/main', mode: 'editing', filePath: 'x.html' }).changed).toBe(false);
  });

  it('T-presence-c: a lease with ref expires after ttlMs on the next access; list reports changed once; roster released; evictMember clears line presence', () => {
    const { svc, advance } = service(1_000);
    svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'od/42-mei/main', mode: 'editing' });
    advance(999);
    expect(svc.list('g1', 'p1')).toMatchObject({ changed: false });
    expect(svc.list('g1', 'p1').viewers).toHaveLength(1);
    advance(2);
    const swept = svc.list('g1', 'p1');
    expect(swept.viewers).toEqual([]);
    expect(swept.changed).toBe(true);
    expect(svc.list('g1', 'p1').changed).toBe(false);
    expect(svc.rosterCount).toBe(0);
    svc.heartbeat('g1', 'p1', { clientId: 'c', member: member('m_a'), ref: 'od/42-mei/main', mode: 'editing' });
    svc.heartbeat('g1', 'p2', { clientId: 'c', member: member('m_a'), ref: 'main', mode: 'viewing' });
    expect(svc.evictMember('g1', 'm_a').sort()).toEqual(['p1', 'p2']);
    expect(svc.list('g1', 'p1').viewers).toEqual([]);
    expect(svc.rosterCount).toBe(0);
  });
});
