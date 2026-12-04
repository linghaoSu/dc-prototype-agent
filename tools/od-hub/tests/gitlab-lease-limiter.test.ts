import { describe, expect, it } from 'vitest';

import { parseHubConfig, parseLeaseRate } from '../src/server/config.js';
import {
  GITLAB_FORCED_REFRESH_LIMIT,
  GITLAB_FORCED_REFRESH_WINDOW_MS,
  GITLAB_LEASE_BURST,
  GITLAB_LEASE_BURST_WINDOW_MS,
  GITLAB_LEASE_LIMIT_PER_MIN,
  GitLabLeaseLimiter,
} from '../src/server/gitlab-lease-limiter.js';

/** F14b §3.4 / L6 — pure sliding-window budgets per user (T5-g table). */
describe('GitLabLeaseLimiter', () => {
  const clock = (start = 1_000_000) => {
    let t = start;
    return { now: () => t, tick: (ms: number) => { t += ms; } };
  };

  it('exports the documented defaults', () => {
    expect(GITLAB_LEASE_LIMIT_PER_MIN).toBe(60);
    expect(GITLAB_LEASE_BURST).toBe(10);
    expect(GITLAB_LEASE_BURST_WINDOW_MS).toBe(2000);
    expect(GITLAB_FORCED_REFRESH_LIMIT).toBe(5);
    expect(GITLAB_FORCED_REFRESH_WINDOW_MS).toBe(5 * 60_000);
  });

  it('denies the 61st lease in a sliding minute and recovers as the window slides', () => {
    const c = clock();
    const limiter = new GitLabLeaseLimiter({ now: c.now });
    for (let i = 0; i < 60; i += 1) {
      expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
      c.tick(500); // 30 s total: never trips the 10/2 s burst
    }
    const denied = limiter.take('u1', { forced: false });
    expect(denied).toMatchObject({ ok: false, firstDenial: true });
    expect((denied as { retryAfterSec: number }).retryAfterSec).toBeGreaterThanOrEqual(1);
    // A denial is not itself counted against the budget, and V is unaffected.
    expect(limiter.take('u2', { forced: false })).toEqual({ ok: true });
    c.tick(31_000); // first ~2 leases fall out of the 60 s window
    expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
  });

  it('denies the 11th lease inside 2 s (burst) even when the minute budget has room', () => {
    const c = clock();
    const limiter = new GitLabLeaseLimiter({ now: c.now });
    for (let i = 0; i < 10; i += 1) expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
    const denied = limiter.take('u1', { forced: false });
    expect(denied).toMatchObject({ ok: false, retryAfterSec: 2 });
    c.tick(2001);
    expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
  });

  it('reports firstDenial once per user per 60 s', () => {
    const c = clock();
    const limiter = new GitLabLeaseLimiter({ now: c.now });
    for (let i = 0; i < 10; i += 1) limiter.take('u1', { forced: false });
    expect(limiter.take('u1', { forced: false })).toMatchObject({ ok: false, firstDenial: true });
    expect(limiter.take('u1', { forced: false })).toMatchObject({ ok: false, firstDenial: false });
    c.tick(60_001);
    // Burst window slid; force another denial via the burst again.
    for (let i = 0; i < 10; i += 1) limiter.take('u1', { forced: false });
    expect(limiter.take('u1', { forced: false })).toMatchObject({ ok: false, firstDenial: true });
  });

  it('caps forced refreshes at 5 per 5 min independently of the lease budget', () => {
    const c = clock();
    const limiter = new GitLabLeaseLimiter({ now: c.now });
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.take('u1', { forced: true })).toEqual({ ok: true });
      c.tick(1000);
    }
    const denied = limiter.take('u1', { forced: true });
    expect(denied).toMatchObject({ ok: false });
    expect((denied as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(200);
    // A plain lease still passes: forced budget exhaustion never blocks non-forced leases.
    expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
    c.tick(5 * 60_000);
    expect(limiter.take('u1', { forced: true })).toEqual({ ok: true });
  });

  it('honours overridden numbers', () => {
    const c = clock();
    const limiter = new GitLabLeaseLimiter({ now: c.now, perMin: 2, burst: 5, forcedPer5Min: 1 });
    expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
    expect(limiter.take('u1', { forced: false })).toEqual({ ok: true });
    expect(limiter.take('u1', { forced: false })).toMatchObject({ ok: false });
    expect(limiter.take('u2', { forced: true })).toEqual({ ok: true });
    expect(limiter.take('u2', { forced: true })).toMatchObject({ ok: false });
  });
});

describe('HUB_GITLAB_LEASE_RATE', () => {
  it('defaults to 60,10,5 when unset', () => {
    expect(parseHubConfig({}).gitlabLeaseRate).toEqual({ perMin: 60, burst: 10, forcedPer5Min: 5 });
    expect(parseLeaseRate(undefined)).toEqual({ perMin: 60, burst: 10, forcedPer5Min: 5 });
  });

  it('accepts three positive integers', () => {
    expect(parseHubConfig({ HUB_GITLAB_LEASE_RATE: '120, 20 ,9' }).gitlabLeaseRate).toEqual({ perMin: 120, burst: 20, forcedPer5Min: 9 });
  });

  it.each(['0,10,5', '60,0,5', '60,10,0', '60,10', '60,10,5,1', 'a,b,c', '-1,10,5', '60,10,5.5', ',,'])('rejects %j (the limiter can never be off)', (raw) => {
    expect(() => parseHubConfig({ HUB_GITLAB_LEASE_RATE: raw })).toThrow(/HUB_GITLAB_LEASE_RATE/);
  });
});
