// @vitest-environment node

// F11a §9 / F14b L4 parity: the hub's fixed secret-name catalog must equal the
// daemon's credential set (`CREDENTIAL_ENV_NAMES`) plus the hub-only reveal
// names (`HUB_ONLY_REVEAL_NAMES`, never exported into agent env). The hub
// must not import contracts (tools/od-hub is a zero-dependency tool), so the
// two are pinned together here, over the wire, against the REAL `od-hub`
// process started with `--seed-dev` — no import of tools/od-hub/src and no
// regex over its source.

import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

import { CREDENTIAL_ENV_NAMES, HUB_ONLY_REVEAL_NAMES } from '@open-design/contracts';
import { afterEach, describe, expect, test } from 'vitest';

import { createSmokeSuite, e2eWorkspaceRoot, type SmokeSuite } from '@/vitest/suite';

const CONTROL_KEY = 'odc_e2e_secret_catalog_parity';

let hub: { child: ChildProcess; url: string } | null = null;

afterEach(async () => {
  if (hub) {
    hub.child.kill('SIGTERM');
    await new Promise<void>((resolve) => hub!.child.once('exit', () => resolve()));
    hub = null;
  }
});

async function withSuite(name: string, run: (suite: SmokeSuite) => Promise<void>): Promise<void> {
  const suite = await createSmokeSuite(name);
  let success = false;
  let error: unknown;
  try {
    await run(suite);
    success = true;
  } catch (caught) {
    error = caught;
    throw caught;
  } finally {
    await suite.finalize({ error, success });
  }
}

/** Start `od-hub start --seed-dev` from source (tsx) on an ephemeral port and wait for its listen line. */
async function startRealHub(scratchDir: string): Promise<{ child: ChildProcess; url: string }> {
  const root = e2eWorkspaceRoot();
  const toolRoot = join(root, 'tools', 'od-hub');
  const tsx = join(toolRoot, 'node_modules', '.bin', 'tsx');
  const child = spawn(tsx, [join(toolRoot, 'src', 'index.ts'), 'start', '--port', '0', '--seed-dev', '--control-key', CONTROL_KEY], {
    cwd: toolRoot,
    env: {
      ...process.env,
      OD_HUB_DATA_DIR: join(scratchDir, 'od-hub-data'),
      BLOB_DIR: join(scratchDir, 'od-hub-blobs'),
      TOKEN_ENC_KEY: Buffer.alloc(32, 0x5a).toString('base64'),
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`od-hub did not start in time\n${stdout}\n${stderr}`)), 30_000);
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
      const match = /od-hub listening on (http:\/\/[^\s]+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`od-hub exited ${String(code)} before listening\n${stdout}\n${stderr}`));
    });
  });
  return { child, url };
}

describe('hub secret catalog parity (real od-hub)', () => {
  test('[P0] GITLAB_ACCESS_TOKEN is hub-only: in HUB_ONLY_REVEAL_NAMES, never in CREDENTIAL_ENV_NAMES (F14b L4)', () => {
    expect([...HUB_ONLY_REVEAL_NAMES]).toEqual(['GITLAB_ACCESS_TOKEN']);
    for (const name of HUB_ONLY_REVEAL_NAMES) expect(CREDENTIAL_ENV_NAMES.has(name)).toBe(false);
  });

  test('[P1] GET /api/v1/me/settings catalog.fixed equals CREDENTIAL_ENV_NAMES ∪ HUB_ONLY_REVEAL_NAMES', async () => {
    await withSuite('hub-secret-catalog-parity', async (suite) => {
      hub = await startRealHub(suite.scratchDir);
      const response = await fetch(new URL('/api/v1/me/settings', hub.url), { headers: { authorization: `Bearer ${CONTROL_KEY}` } });
      expect(response.status).toBe(200);
      const body = await response.json() as { catalog: { fixed: string[]; prefixes: string[]; idPattern: string } };
      await suite.report.json('me-settings.json', body);
      expect(body.catalog.fixed).toEqual([...CREDENTIAL_ENV_NAMES, ...HUB_ONLY_REVEAL_NAMES].sort());
      expect(body.catalog.prefixes).toEqual(['BYOK_API_KEY:', 'MEDIA_API_KEY:']);
      expect(body.catalog.idPattern).toBe('^[a-z0-9-]{1,32}$');
    });
  }, 60_000);
});
