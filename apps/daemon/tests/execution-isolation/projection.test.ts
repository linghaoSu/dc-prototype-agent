// F13c §7 — the OD_DATA_DIR projection is a deny-listed, credential-masked,
// read-only tree; the prompt file / .mcp.json / staging writes are no-follow.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { CREDENTIAL_ENV_NAMES } from '@open-design/contracts';

import { PROJECTION_ENTRIES, maskedMediaConfig, removeOdDataProjection, writeOdDataProjection } from '../../src/services/execution-isolation/projection.js';
import { preparePromptFileForAgent, writeNoFollowExclusive } from '../../src/runtimes/prompt-file.js';
import { writeManagedProjectFileNoFollow } from '../../src/services/execution-isolation/nofollow.js';

let tmp: string;
afterEach(() => {
  if (!tmp) return;
  // `writeOdDataProjection` leaves the projection dir 0500; the shared helper
  // re-opens it before the recursive rm (the impls' release/destroy use it too).
  removeOdDataProjection(path.join(tmp, 'users', 'alice', 'od-data'));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('OD_DATA_DIR projection', () => {
  it('writes exactly the deny-listed entry set, 0400 files, masked media config', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proj-'));
    const target = path.join(tmp, 'users', 'alice', 'od-data');
    const secret = 'sk-live-ABCDEFGHIJKLMNOP1234';
    writeOdDataProjection({
      targetDir: target,
      appConfig: { installationId: 'inst-1', telemetry: { metrics: true }, agentCliEnv: { claude: { ANTHROPIC_API_KEY: secret } } } as any,
      mediaConfigText: JSON.stringify({ providers: { openai: { apiKey: secret, baseUrl: 'https://x' } }, GEMINI_API_KEY: secret }),
      links: { skills: '/od/user-skills', designSystems: '/od/user-design-systems', designTemplates: '/od/user-design-templates' },
    });
    expect(fs.readdirSync(target).sort()).toEqual([...PROJECTION_ENTRIES].sort());
    const app = JSON.parse(fs.readFileSync(path.join(target, 'app-config.json'), 'utf8'));
    expect(app).toEqual({ installationId: 'inst-1', telemetry: { metrics: true } });
    const media = fs.readFileSync(path.join(target, 'media-config.json'), 'utf8');
    expect(media).not.toContain(secret);
    expect(media).toContain('od:masked:');
    expect(JSON.parse(media).providers.openai.baseUrl).toBe('https://x');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(target, 'app-config.json')).mode & 0o777).toBe(0o400);
      expect(fs.statSync(target).mode & 0o777).toBe(0o500);
    }
    expect(fs.readlinkSync(path.join(target, 'skills'))).toBe('/od/user-skills');
    // rewrite replaces a planted foreign entry
    fs.chmodSync(target, 0o700);
    fs.writeFileSync(path.join(target, 'evil.txt'), 'x');
    writeOdDataProjection({ targetDir: target, appConfig: null, mediaConfigText: null, links: { skills: '/a', designSystems: '/b', designTemplates: '/c' } });
    expect(fs.readdirSync(target).sort()).toEqual(['app-config.json', 'design-systems', 'design-templates', 'skills']);
  });

  // F14c graft 10: the projection is unchanged, and it never links or copies
  // the daemon's git home or any per-user clone / clone git dir.
  it('deny-list: git-home/, users/*/clones/, users/*/clones/*.git/ are never projected', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proj-'));
    const target = path.join(tmp, 'users', 'alice', 'od-data');
    fs.mkdirSync(path.join(tmp, 'git-home'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'users', 'alice', 'clones', 'p'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'users', 'alice', 'clones', 'p.git'), { recursive: true });
    writeOdDataProjection({ targetDir: target, appConfig: null, mediaConfigText: null, links: { skills: '/a', designSystems: '/b', designTemplates: '/c' } });
    const entries = fs.readdirSync(target);
    for (const denied of ['git-home', 'clones', 'p.git', 'askpass', 'askpass-credential.sh', 'no-credentials', '.od-clone.json']) {
      expect(entries).not.toContain(denied);
    }
    for (const e of entries) {
      const full = path.join(target, e);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        const link = fs.readlinkSync(full);
        expect(link.includes('git-home')).toBe(false);
        expect(/[\\/]clones[\\/]/u.test(link)).toBe(false);
      }
    }
    expect([...PROJECTION_ENTRIES].some((e) => /git-home|clones|\.git$/u.test(e))).toBe(false);
  });

  it('masked media-config carries no credential-shaped value for any CREDENTIAL_ENV_NAMES key', () => {
    const doc: Record<string, string> = {};
    for (const name of CREDENTIAL_ENV_NAMES) doc[name] = `value-${name}-0123456789`;
    const masked = JSON.parse(maskedMediaConfig(JSON.stringify(doc))!) as Record<string, string>;
    for (const name of CREDENTIAL_ENV_NAMES) expect(masked[name]).toMatch(/^od:masked:/);
    expect(maskedMediaConfig('{not json')).toBeNull();
  });

  // F13a D8 lock: OAuth token shapes are masked already (CREDENTIAL_KEY_RE
  // matches `token`); `baseUrl` is not a credential and stays readable.
  it('masks accessToken / refreshToken / apiKey and leaves baseUrl untouched (F13a lock)', () => {
    const masked = JSON.parse(maskedMediaConfig(JSON.stringify({
      providers: { grok: { apiKey: 'xai-key-0123456789', baseUrl: 'https://api.x.ai/v1' } },
      accessToken: 'access-0123456789', refreshToken: 'refresh-0123456789',
    }))!) as { providers: { grok: { apiKey: string; baseUrl: string } }; accessToken: string; refreshToken: string };
    expect(masked.providers.grok.apiKey).toMatch(/^od:masked:/);
    expect(masked.accessToken).toMatch(/^od:masked:/);
    expect(masked.refreshToken).toMatch(/^od:masked:/);
    expect(masked.providers.grok.baseUrl).toBe('https://api.x.ai/v1');
  });
});

describe('no-follow writes', () => {

  it('.mcp.json write refuses a symlink and leaves the target untouched; a regular file is replaced in place', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'od-mcp-'));
    const victim = path.join(tmp, 'victim.json');
    fs.writeFileSync(victim, '{"keep":true}');
    const target = path.join(tmp, '.mcp.json');
    fs.symlinkSync(victim, target);
    await expect(writeManagedProjectFileNoFollow(target, '{"evil":1}')).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(victim, 'utf8')).toBe('{"keep":true}');
    fs.unlinkSync(target);
    fs.writeFileSync(target, '{"old":1}');
    await writeManagedProjectFileNoFollow(target, '{"new":1}');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"new":1}');
    await writeManagedProjectFileNoFollow(path.join(tmp, 'fresh.json'), '{"fresh":1}');
    expect(fs.readFileSync(path.join(tmp, 'fresh.json'), 'utf8')).toBe('{"fresh":1}');
  });
});
