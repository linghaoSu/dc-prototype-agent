import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveTemplatesDir, Templates, type TemplateName, type TemplateVars } from '../src/server/templates.js';

/**
 * The console pages under `templates/` are designed outside this repo
 * and dropped in as files. This suite renders the REAL files through the
 * renderer with representative server variables and pins the properties the
 * HTTP layer relies on: every placeholder is consumed, values are escaped in
 * place and the pages stay
 * self-contained (no script, no external resource) so the strict CSP in
 * http.ts `html()` never blocks anything the design needs.
 */
const XSS = '<script>alert(1)</script>';
const XSS_ESCAPED = '&lt;script&gt;alert(1)&lt;/script&gt;';

const dir = resolveTemplatesDir();
const templates = new Templates(dir);

const CASES: Array<{ name: TemplateName; vars: TemplateVars; expectVisible: string[] }> = [
  {
    name: 'device-authorized',
    vars: { userName: XSS, userEmail: 'alice@example.test', gitlabHost: 'gitlab.example.test', deeplinkUrl: 'designloom://workspace/x?a=1' },
    expectVisible: [XSS_ESCAPED, 'alice@example.test', 'gitlab.example.test', 'designloom://workspace/x?a&#61;1'],
  },
  {
    name: 'error',
    vars: { title: XSS, message: 'Authentication failed.', code: 'oauth_failed', backUrl: 'https://hub.example.test/' },
    expectVisible: [XSS_ESCAPED, 'Authentication failed.', 'oauth_failed', 'https://hub.example.test/'],
  },
];

const ADMIN_AUDIT_VARS: TemplateVars = {
  adminName: XSS,
  adminUserId: 'u<1>',
  since: '2026-09-07T00:00',
  until: '',
  actor: `a${XSS}`,
  daemon: `d${XSS}`,
  run: `r${XSS}`,
  actionText: `t${XSS}`,
  limit: 50,
  rowCount: 1,
  olderUrl: `/console/admin/audit?cursor=${XSS}`,
  resetUrl: '/console/admin/audit',
  currentKeyId: 'k_current',
  keys: [
    { keyId: `k${XSS}`, badge: 'previous (loadable)', secrets: 3, grants: 1, hintRewrap: true, hintRemovable: false, notLoadable: false },
    { keyId: 'k_gone', badge: 'NOT LOADABLE', secrets: 1, grants: 0, hintRewrap: false, hintRemovable: false, notLoadable: true },
    { keyId: 'k_old', badge: 'previous (loadable)', secrets: 0, grants: 0, hintRewrap: false, hintRemovable: true, notLoadable: false },
  ],
  actions: [
    { action: 'secret_read', checked: true },
    { action: `login${XSS}`, checked: false },
  ],
  rows: [
    { id: 7, at: '2026-09-08T10:00:00.000Z', action: `secret_read${XSS}`, actorUserId: `u${XSS}`, actorName: `n${XSS}`, workspaceId: `w${XSS}`, target: `key${XSS}`, summary: `names=${XSS}`, detailsJson: `{"x":"${XSS}"}`, hasDetails: true },
  ],
};

describe('designed console templates render through the renderer', () => {
  for (const { name, vars, expectVisible } of CASES) {
    it(`${name}: every placeholder is consumed and values appear escaped`, () => {
      const out = templates.render(name, vars);
      expect(out).toContain('aria-label="Design Loom Hub"');
      expect(out).not.toMatch(/OpenDesign|Open Design/);
      expect(out, 'unreplaced placeholder').not.toContain('{{');
      expect(out).not.toContain('}}');
      expect(out).not.toContain(XSS);
      for (const needle of expectVisible) expect(out, needle).toContain(needle);
      expect(out.startsWith('<!DOCTYPE html>')).toBe(true);
      expect(out).toContain('</html>');
      // Designer header notes are source-only.
      expect(out).not.toContain('<!--');
      expect(out).not.toContain('模板变量');
    });
  }

  it('T2 admin-audit: XSS sentinels in every column are escaped, placeholders consumed, rows/keys/actions iterate', () => {
    const out = templates.render('admin-audit', ADMIN_AUDIT_VARS);
    expect(out).toContain('aria-label="Design Loom Hub"');
    expect(out).not.toMatch(/OpenDesign|Open Design/);
    expect(out).not.toContain('{{');
    expect(out).not.toContain('}}');
    expect(out).not.toContain(XSS);
    expect(out.toLowerCase()).not.toContain('<script');
    expect(out.split(XSS_ESCAPED).length - 1).toBeGreaterThanOrEqual(12);
    for (const needle of ['k_current', 'k_gone', 'NOT LOADABLE', 'k_old', 'od-hub admin rewrap', 'TOKEN_ENC_KEYS_PREVIOUS', 'secret_read', '2026-09-08T10:00:00.000Z', '<details', '<summary', 'checked']) {
      expect(out, needle).toContain(needle);
    }
    expect(out).toContain('cursor&#61;&lt;script&gt;');
    // No rows: the empty-state copy appears and the Older link is gone.
    const empty = templates.render('admin-audit', { ...ADMIN_AUDIT_VARS, rows: [], rowCount: 0, olderUrl: '' });
    expect(empty).not.toContain('<details');
    expect(empty).not.toContain('cursor&#61;');
    expect(empty).toMatch(/no audit rows|No audit rows/);
  });

  it('templates are self-contained: no script, no external http(s) resource references', () => {
    for (const name of ['device-authorized', 'error', 'admin-audit'] as TemplateName[]) {
      const src = readFileSync(path.join(dir, `${name}.html`), 'utf8');
      expect(src.toLowerCase(), `${name} <script`).not.toContain('<script');
      expect(src, `${name} inline handler`).not.toMatch(/\son[a-z]+\s*=/i);
      expect(src, `${name} javascript: url`).not.toMatch(/(href|src)\s*=\s*["']?\s*javascript:/i);
      // Resource fetches: <link href>, src=, @import, url(...) — a bare <a href="{{var}}"> is fine.
      expect(src, `${name} <link`).not.toMatch(/<link\b/i);
      expect(src, `${name} src=`).not.toMatch(/\ssrc\s*=\s*["']?https?:/i);
      expect(src, `${name} @import`).not.toMatch(/@import/i);
      expect(src, `${name} url(http`).not.toMatch(/url\(\s*["']?https?:/i);
      expect(src, `${name} literal http(s) url`).not.toMatch(/https?:\/\//i);
    }
  });

});
