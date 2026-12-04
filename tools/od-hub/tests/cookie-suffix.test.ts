import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GitLabHubFixture } from './helpers/gitlab-hub.js';

/**
 * OD_COOKIE_SUFFIX on the hub: legacy and next hubs share one host, and
 * browsers scope cookies by host, not port. A suffixed hub sets, reads and
 * clears only od_hub_oauth<suffix> / od_hub_console<suffix>; the other
 * deployment's cookies are neither read nor cleared.
 */
const CONSOLE_ORIGIN = 'https://hub.example.test';
const noRedirect = { redirect: 'manual' as const };
const fixtures: GitLabHubFixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function hubWithSuffix(suffix: string | undefined) {
  vi.resetModules();
  vi.stubEnv('OD_COOKIE_SUFFIX', suffix as string);
  const helpers = await import('./helpers/gitlab-hub.js');
  const f = await helpers.startGitLabHub({ env: { HUB_ADMIN_USERS: String(helpers.ALICE.id), HUB_CONSOLE_URL: CONSOLE_ORIGIN } });
  fixtures.push(f);
  return { f, ALICE: helpers.ALICE };
}

/** Drive /console/admin/login -> fake GitLab -> callback like a browser, carrying the flow cookie by hand. */
async function consoleLogin(f: GitLabHubFixture, userId: number) {
  f.gitlab.browserUserId = userId;
  const start = await fetch(`${f.hubUrl}/console/admin/login`, noRedirect);
  const flowCookie = (start.headers.get('set-cookie') ?? '').split(';')[0]!;
  const gitlab = await fetch(start.headers.get('location')!, noRedirect);
  const back = new URL(gitlab.headers.get('location')!);
  const callback = await fetch(`${f.hubUrl}${back.pathname}${back.search}`, { ...noRedirect, headers: { cookie: flowCookie } });
  return { start, callback };
}

const audit = (f: GitLabHubFixture, cookie: string) => fetch(`${f.hubUrl}/console/admin/audit`, { ...noRedirect, headers: { cookie } });

describe('hub cookie names follow OD_COOKIE_SUFFIX', () => {
  it('unset keeps od_hub_oauth / od_hub_console exactly', async () => {
    const { f, ALICE } = await hubWithSuffix(undefined);
    const { start, callback } = await consoleLogin(f, ALICE.id);
    expect(start.headers.get('set-cookie')).toMatch(/^od_hub_oauth=[A-Za-z0-9_-]+; Path=\/console\/oauth;/);
    expect(callback.headers.getSetCookie().map(c => c.split('=')[0])).toEqual(['od_hub_oauth', 'od_hub_console']);
  });

  it('an invalid suffix stops the hub from loading', async () => {
    vi.resetModules();
    vi.stubEnv('OD_COOKIE_SUFFIX', 'no spaces');
    await expect(import('../src/server/http.js')).rejects.toThrow(/OD_COOKIE_SUFFIX/);
  });

  it('a suffixed hub sets, reads and clears only its own names and ignores the unsuffixed ones', async () => {
    const { f, ALICE } = await hubWithSuffix('_next');
    const { start, callback } = await consoleLogin(f, ALICE.id);
    expect(start.headers.get('set-cookie')).toMatch(/^od_hub_oauth_next=[A-Za-z0-9_-]+; Path=\/console\/oauth;/);
    expect(callback.status).toBe(302);
    const set = callback.headers.getSetCookie();
    expect(set.map(c => c.split('=')[0])).toEqual(['od_hub_oauth_next', 'od_hub_console_next']);
    expect(set[0]).toContain('Max-Age=0');
    const value = set[1]!.split(';')[0]!.split('=')[1]!;

    const own = await audit(f, `od_hub_console_next=${value}`);
    expect(own.status).toBe(200);
    // The same sealed value under the other deployment's name is not this hub's cookie.
    const foreign = await audit(f, `od_hub_console=${value}`);
    expect(foreign.status).toBe(302);
    expect(foreign.headers.get('location')).toBe('/console/admin/login');
    expect(foreign.headers.getSetCookie()).toEqual([]);

    // A callback carrying only the other deployment's flow cookie: state missing, and only our own name is cleared.
    const cb = await fetch(`${f.hubUrl}/console/oauth/callback?code=x&state=y`, { ...noRedirect, headers: { cookie: 'od_hub_oauth=legacy-flow' } });
    expect(cb.status).toBe(400);
    expect(await cb.text()).toContain('oauth_state_missing');
    expect(cb.headers.getSetCookie().map(c => c.split('=')[0])).toEqual(['od_hub_oauth_next']);
  });

  it('an unsuffixed hub ignores a suffixed console cookie', async () => {
    const suffixed = await hubWithSuffix('_next');
    const { callback } = await consoleLogin(suffixed.f, suffixed.ALICE.id);
    const value = callback.headers.getSetCookie()[1]!.split(';')[0]!.split('=')[1]!;
    const plain = await hubWithSuffix('');
    await consoleLogin(plain.f, plain.ALICE.id); // Alice exists in the plain hub's store too.
    // Same cipher key in both fixtures, so only the name keeps the plain hub out.
    expect((await audit(plain.f, `od_hub_console=${value}`)).status).toBe(200);
    const foreign = await audit(plain.f, `od_hub_console_next=${value}`);
    expect(foreign.status).toBe(302);
    expect(foreign.headers.getSetCookie()).toEqual([]);
  });
});
