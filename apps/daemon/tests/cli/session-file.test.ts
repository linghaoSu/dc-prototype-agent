import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync, statSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decorateFetchWithDaemonSession, resolveCliSessionCookie } from '../../src/cli-auth.js';
import { readCliSessionFile, prepareCliSessionDestination, writeCliSessionFile } from '../../src/cli/session-file.js';

const session = { schemaVersion: 1 as const, daemonOrigin: 'http://127.0.0.1:4000', cookieValue: 'c'.repeat(43) };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('opaque existing-session CLI input', () => {
  it('reads a private origin-bound artifact and rejects metadata or raw key/cookie inputs without echoing them', () => {
    expect(resolveCliSessionCookie({}, () => { throw Error('no file read'); })).toBeNull();
    const env = { OD_SESSION_COOKIE_FILE: '/private/session' };
    expect(resolveCliSessionCookie(env, () => JSON.stringify(session))).toEqual(session);
    for (const invalid of [session.cookieValue, { ...session, controlKey: 'odc_secret' }, { ...session, daemonOrigin: 'https://user:password@daemon.example.test' }, { ...session, daemonOrigin: 'https://daemon.example.test/path' }, { ...session, cookieValue: 'odr_key' }]) {
      expect(() => resolveCliSessionCookie(env, () => JSON.stringify(invalid))).toThrow(/invalid CLI session file|invalid daemon origin|could not read a valid/);
    }
  });
  it('sends Cookie and Origin only to its daemon; explicit bearer never acquires a session and redirects are refused', async () => {
    const seen: Array<{ url: string; headers: Headers; redirect: string | undefined }> = [];
    const fetcher: typeof fetch = async (input, init) => { seen.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect }); return new Response('{}'); };
    const decorated = decorateFetchWithDaemonSession(fetcher, session.daemonOrigin, session);
    await decorated(`${session.daemonOrigin}/api/user/models/same/probe`, { method: 'POST' });
    await decorated(`${session.daemonOrigin}/api/user/models`, { headers: { authorization: 'Bearer bad-explicit' } });
    await decorated('https://provider.example.test/v1/models');
    expect(seen[0]!.headers.get('cookie')).toBe(`od_session=${session.cookieValue}`); expect(seen[0]!.headers.get('origin')).toBe(session.daemonOrigin); expect(seen[0]!.redirect).toBe('error');
    expect(seen[1]!.headers.get('authorization')).toBe('Bearer bad-explicit'); expect(seen[1]!.headers.get('cookie')).toBeNull();
    expect(seen[2]!.headers.get('cookie')).toBeNull(); expect(seen[2]!.headers.get('origin')).toBeNull();
    expect(() => decorateFetchWithDaemonSession(fetcher, 'https://other.example.test', session)).toThrow(/different daemon origin/);
  });
  it('requires an owned regular private file, refuses stdin and symlinks', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'design-loom-session-file-')); dirs.push(dir);
    const file = path.join(dir, 'session.json'); const alias = path.join(dir, 'alias');
    writeFileSync(file, JSON.stringify(session), { mode: 0o600 });
    expect(JSON.parse(readCliSessionFile(file))).toEqual(session); expect(() => readCliSessionFile('-')).toThrow(/stdin/);
    symlinkSync(file, alias); expect(() => readCliSessionFile(alias)).toThrow(/private regular file/);
    if (process.platform !== 'win32') { chmodSync(file, 0o644); expect(() => readCliSessionFile(file)).toThrow(/mode 0600/); }
  });
  it('atomically creates and renews only a private session for the same daemon with no staging residue', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'design-loom-session-write-')); dirs.push(dir);
    const file = path.join(dir, 'session.json');
    writeCliSessionFile(file, session);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(session); expect(statSync(file).mode & 0o777).toBe(0o600);
    const renewed = { ...session, cookieValue: 'n'.repeat(43) };
    writeCliSessionFile(file, renewed);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(renewed); expect(readdirSync(dir)).toEqual(['session.json']);
    expect(() => writeCliSessionFile(file, { ...session, daemonOrigin: 'https://different.example' })).toThrow(/only a private session/);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(renewed);
  });
  it('rejects arbitrary private files, world-writable directories and existing or dangling symlinks before authorization', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'design-loom-session-reject-')); dirs.push(dir);
    const file = path.join(dir, 'private.txt'); writeFileSync(file, 'unrelated private bytes', { mode: 0o600 });
    expect(() => prepareCliSessionDestination(file, session.daemonOrigin)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('unrelated private bytes');
    for (const [name, target] of [['link', file], ['dangling', path.join(dir, 'absent')]]) {
      const link = path.join(dir, name!); symlinkSync(target!, link);
      expect(() => prepareCliSessionDestination(link, session.daemonOrigin)).toThrow();
    }
    if (process.platform !== 'win32') {
      chmodSync(dir, 0o777); expect(() => prepareCliSessionDestination(path.join(dir, 'new.json'), session.daemonOrigin)).toThrow(); chmodSync(dir, 0o700);
    }
    expect(() => prepareCliSessionDestination('-', session.daemonOrigin)).toThrow();
  });
});
