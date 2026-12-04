import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsConfigResponse } from '@open-design/contracts/analytics';

import { readAppConfig, writeAppConfig } from '../src/app-config.js';
import { registerTelemetryRoutes } from '../src/routes/telemetry.js';

const capture = vi.hoisted(() => vi.fn());
vi.mock('../src/analytics.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/analytics.js')>(),
  createAnalyticsService: () => ({
    capture, captureSafety: capture, identify: capture, groupIdentify: capture,
    shutdown: async () => {},
  }),
}));
vi.mock('../src/app-version.js', () => ({
  UNKNOWN_APP_VERSION: 'unknown',
  readCurrentAppVersionInfo: async () => { throw new Error('not part of this read-only request'); },
}));

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-telemetry-configuration-'));
  for (const key of [
    'POSTHOG_KEY',
    'POSTHOG_HOST',
    'LANGFUSE_PUBLIC_KEY',
    'LANGFUSE_SECRET_KEY',
    'LANGFUSE_BASE_URL',
    'OPEN_DESIGN_TELEMETRY_RELAY_URL',
    'OPEN_DESIGN_OBJECT_RELAY_URL',
  ]) vi.stubEnv(key, undefined);
  vi.stubEnv('OD_INSTALLATION_DIR', path.join(dataDir, 'installation'));
  capture.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

async function saveConfig(value: unknown) {
  await writeFile(path.join(dataDir, 'app-config.json'), JSON.stringify(value));
}

async function getConfig(reader: typeof readAppConfig = readAppConfig, multiUser = false) {
  const app = express();
  const write = vi.fn(writeAppConfig);
  const telemetry = registerTelemetryRoutes(app, {
    dataDir,
    readAppConfig: reader,
    writeAppConfig: write,
    multiUser,
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local test address');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/analytics/config`);
    expect(response.status).toBe(200);
    const body = await response.json() as AnalyticsConfigResponse;
    expect(write).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    return body;
  } finally {
    telemetry.disposeFatalHandlers();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe('analytics configuration facts', () => {
  it.each(['OPEN_DESIGN_TELEMETRY_RELAY_URL', 'OPEN_DESIGN_OBJECT_RELAY_URL', 'LANGFUSE_BASE_URL'])('rejects an official %s destination without returning compatibility metadata', async (key) => {
    vi.stubEnv(key, 'https://secret:secret@telemetry.open-design.ai/api/langfuse?secret=private');
    await saveConfig({ telemetry: { metrics: true, content: true } });
    const before = await readFile(path.join(dataDir, 'app-config.json'));
    const body = await getConfig();
    expect(body).toMatchObject({ telemetryConfiguration: { metrics: false, content: false } });
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(JSON.stringify(body)).not.toContain('open-design.ai');
    expect(await readFile(path.join(dataDir, 'app-config.json'))).toEqual(before);
  });
  it('does not expose a packaged official analytics key in self-hosted mode', async () => {
    vi.stubEnv('POSTHOG_KEY', 'packaged-official-key');
    await saveConfig({ telemetry: { metrics: true, content: false } });
    expect(await getConfig(readAppConfig, true)).toMatchObject({
      enabled: false,
      key: null,
      host: null,
      telemetryConfiguration: { metrics: false, content: false },
    });
  });

  it('proves absent sinks even when consent defaults on, without creating preferences', async () => {
    expect(await getConfig()).toMatchObject({ enabled: false, telemetryConfiguration: { metrics: false, content: false } });
    await expect(readFile(path.join(dataDir, 'app-config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([false, true])('reads a legacy installation identity without migration writes, with PostHog=%s', async (hasPosthog) => {
    if (hasPosthog) vi.stubEnv('POSTHOG_KEY', 'public-test-key');
    await saveConfig({ installationId: 'legacy-fixture-installation', telemetry: { metrics: false, content: false } });
    const configBefore = await readFile(path.join(dataDir, 'app-config.json'));
    const installationFile = path.join(dataDir, 'installation', 'installation.json');

    expect(await getConfig()).toMatchObject({
      enabled: false,
      telemetryConfiguration: { metrics: hasPosthog, content: false },
    });
    await expect(readFile(installationFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(dataDir, 'app-config.json'))).toEqual(configBefore);

    // The ordinary reader still performs its existing identity migration.
    expect(await readAppConfig(dataDir)).toMatchObject({ installationId: 'legacy-fixture-installation' });
    expect(JSON.parse(await readFile(installationFile, 'utf8'))).toEqual({ installationId: 'legacy-fixture-installation' });
    expect(await readFile(path.join(dataDir, 'app-config.json'))).toEqual(configBefore);
  });

  it.each([false, true])('reports a configured metrics sink independently of consent=%s', async (consent) => {
    vi.stubEnv('POSTHOG_KEY', 'public-test-key');
    await saveConfig({ telemetry: { metrics: consent, content: false } });
    const before = await readFile(path.join(dataDir, 'app-config.json'));
    expect(await getConfig()).toMatchObject({ enabled: consent, telemetryConfiguration: { metrics: true, content: false } });
    expect(await readFile(path.join(dataDir, 'app-config.json'))).toEqual(before);
  });

  it('reports unknown after a configuration-reader failure while leaving metrics disabled', async () => {
    vi.stubEnv('POSTHOG_KEY', 'public-test-key');
    const reader = vi.fn(async () => { throw new Error('fixture read failure'); });
    expect(await getConfig(reader)).toMatchObject({ enabled: false, telemetryConfiguration: null });
  });
});
