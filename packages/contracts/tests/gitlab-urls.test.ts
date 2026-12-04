import { describe, expect, it } from 'vitest';

import { gitlabUrls } from '../src/gitlab/urls.js';

/** F14 G8 / F14a T8 — every URL derives from the hub-reported base; nothing is hard-coded. */
describe('gitlabUrls', () => {
  const u = gitlabUrls({ gitlabUrl: 'https://gitlab.example.test/', pagesUrl: 'https://pages.example.test/' });

  it('normalises the bases and derives every URL from them', () => {
    expect(u.base).toBe('https://gitlab.example.test');
    expect(u.pagesBase).toBe('https://pages.example.test');
    expect(u.api('/projects/1')).toBe('https://gitlab.example.test/api/v4/projects/1');
    expect(u.oauth('token')).toBe('https://gitlab.example.test/oauth/token');
    expect(u.web('design/checkout')).toBe('https://gitlab.example.test/design/checkout');
    expect(u.cloneHttps('/design/checkout/')).toBe('https://gitlab.example.test/design/checkout.git');
    expect(u.mr('design/checkout', 7)).toBe('https://gitlab.example.test/design/checkout/-/merge_requests/7');
    expect(u.pages('design/checkout')).toBe('https://pages.example.test/design/checkout/');
    expect(u.pages('design/checkout', 'od-101-alice-main')).toBe('https://pages.example.test/design/checkout/od-101-alice-main/');
  });

  it('keeps a relative URL root (GitLab under a path) and no Pages origin', () => {
    const rooted = gitlabUrls({ gitlabUrl: 'http://intranet.example.test/gitlab/' });
    expect(rooted.base).toBe('http://intranet.example.test/gitlab');
    expect(rooted.api('user')).toBe('http://intranet.example.test/gitlab/api/v4/user');
    expect(rooted.pagesBase).toBeNull();
    expect(rooted.pages('g/p')).toBeNull();
  });

  it('refuses malformed input rather than producing a wrong link', () => {
    expect(() => gitlabUrls({ gitlabUrl: 'gitlab.example.test' })).toThrow(/absolute http/);
    expect(() => gitlabUrls({ gitlabUrl: 'ftp://gitlab.example.test' })).toThrow(/http/);
    expect(() => gitlabUrls({ gitlabUrl: 'https://u:p@gitlab.example.test' })).toThrow(/credentials/);
    expect(() => gitlabUrls({ gitlabUrl: 'https://gitlab.example.test', pagesUrl: 'nope' })).toThrow(/pagesUrl/);
    expect(() => u.cloneHttps('../etc')).toThrow(/namespace/);
    expect(() => u.mr('g/p', 0)).toThrow(/iid/);
  });
});
