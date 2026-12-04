// F13a §8.1 D7 — a media key never rests anywhere the client, the run log or
// the daemon stderr can read it: a provider that echoes the bearer back in a
// 401 body leaves no value on `task.error`, on the diagnostic line, or in the
// stub note; the seam's own logging is names-only.

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateMedia } from '../src/media/index.js';
import { formatMediaTaskDiagnostic } from '../src/media/diagnostics.js';
import { mediaTaskErrorFromFailure } from '../src/media/task-error.js';
import type { MediaCredentialResolver } from '../src/services/media-credentials.js';

const SECRET = 'sk-live-ECHOED0123456789abcdefXYZ';
const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

describe('media key never rests (F13a D7)', () => {
  let root: string;
  let projectRoot: string;
  let projectsRoot: string;
  const savedStubs = process.env.OD_MEDIA_ALLOW_STUBS;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-media-redaction-'));
    projectRoot = path.join(root, 'project');
    projectsRoot = path.join(projectRoot, '.od', 'projects');
    await mkdir(path.join(projectsRoot, 'p1'), { recursive: true });
    delete process.env.OD_MEDIA_ALLOW_STUBS;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (savedStubs === undefined) delete process.env.OD_MEDIA_ALLOW_STUBS;
    else process.env.OD_MEDIA_ALLOW_STUBS = savedStubs;
    await rm(root, { recursive: true, force: true });
  });

  function resolver(): MediaCredentialResolver {
    return {
      policy: 'strict',
      resolve: vi.fn(async () => ({ apiKey: SECRET, baseUrl: 'https://fake-image.example/v1', model: 'canary-model', origin: 'hub', secretName: 'MEDIA_API_KEY:custom-image', policy: 'strict', hubReachable: true })),
      describe: vi.fn(),
    } as unknown as MediaCredentialResolver;
  }

  it('a provider 401 echoing the bearer leaves no value on task.error / diagnostic / stub note', async () => {
    let seenAuth = '';
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      return new Response(`{"error":"invalid bearer ${SECRET}"}`, { status: 401, headers: { 'content-type': 'application/json' } });
    }));
    const args = {
      projectRoot, projectsRoot, projectId: 'p1', surface: 'image' as const, model: 'custom-image', prompt: 'canary',
      actor: null, credentialContext: { purpose: 'media' as const, caller: 'media:generate' as const }, mediaCredentials: resolver(),
    };
    const err = await generateMedia(args).catch((e) => e);
    expect(seenAuth).toBe(`Bearer ${SECRET}`);
    expect(err).toBeInstanceOf(Error);
    const record = mediaTaskErrorFromFailure(err, { model: 'custom-image' });
    expect(JSON.stringify(record)).not.toContain(SECRET);
    expect(record.message).toContain('[REDACTED');
    const line = formatMediaTaskDiagnostic({ event: 'failed', taskId: 't', projectId: 'p1', surface: 'image', model: 'custom-image', error: record.message, code: record.code, credentialOrigin: 'hub' });
    expect(line).not.toContain(SECRET);
    expect(line).toContain('"credential_origin":"hub"');

    // With stubs allowed the provider note carries the redacted echo too.
    process.env.OD_MEDIA_ALLOW_STUBS = '1';
    const stub = await generateMedia({ ...args, mediaCredentials: resolver() });
    expect(stub.usedStubFallback).toBe(true);
    expect(JSON.stringify(stub)).not.toContain(SECRET);
    expect(stub.credentialOrigin).toBe('hub');
  });

  it('static: no providerNote template references apiKey; every console.* in the seam is names-only', async () => {
    const media = await readFile(path.join(src, 'media', 'index.ts'), 'utf8');
    for (const line of media.split('\n')) {
      if (line.includes('providerNote') && line.includes('apiKey')) throw new Error(`providerNote references apiKey: ${line.trim()}`);
    }
    const seam = await readFile(path.join(src, 'services', 'media-credentials.ts'), 'utf8');
    const consoleLines = seam.split('\n').filter((l) => /console\.(log|warn|error|info)\(/.test(l));
    for (const line of consoleLines) expect(line, line).not.toMatch(/apiKey|value\b/);
    // The only default logger is wrapped by the throttled redacting warn.
    expect(seam).toContain('warn(redactSecrets(line))');
  });
});
