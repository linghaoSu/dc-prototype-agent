// F11c C3 — keys never rest. Static: every `console.*` line in the credential
// modules passes through `redactSecrets` or carries names/tails only. Runtime:
// `createAgentRuntimeEnv` on a multi-user daemon strips provider credentials and
// OpenCode identity from the process env before a child sees it; a single-user
// daemon keeps today's predicate (DAEMON_ONLY_ENV_KEYS only).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { __setAgentRuntimeEnvStripsCredentialsForTests, createAgentRuntimeEnv } from '../../src/server.js';
import { DAEMON_ONLY_ENV_KEYS, isDaemonOnlyEnvKey, stripDaemonOnlyEnv } from '../../src/runtimes/env.js';
import { RunCredentialError } from '../../src/services/run-credentials.js';
import { MEDIA_PROVIDER_ENV_NAMES } from '../../src/media/config.js';
import { CREDENTIAL_ENV_NAMES } from '@open-design/contracts';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

describe('static: credential modules never log values', () => {
  it.each([
    'services/run-credentials.ts',
    'services/run-credentials-error.ts',
    'services/user-runtime-homes.ts',
    'auth/hub-client.ts',
  ])('%s: every console.* passes through redactSecrets or is names-only', (file) => {
    const lines = readFileSync(path.join(src, file), 'utf8').split('\n');
    const consoleLines = lines.filter((line) => /console\.(log|info|warn|error|debug)\(/.test(line) && !line.trim().startsWith('//') && !line.trim().startsWith('*'));
    for (const line of consoleLines) {
      // The only console call in the seam is the default `warn` sink; every
      // message reaching it is built by `throttledWarn`, which routes through
      // redactSecrets and interpolates names only.
      expect(line, line).toMatch(/deps\.warn \?\? \(\(message: string\) => console\.warn\(message\)\)/);
      expect(line).not.toMatch(/values\[|apiKey|runtimeKey\b(?!\.)/);
    }
    // hub-client and homes have no console calls at all.
    if (file !== 'services/run-credentials.ts') expect(consoleLines).toEqual([]);
    else {
      const source = lines.join('\n');
      expect(source).toMatch(/warn\(redactSecrets\(message\)\)/);
      // Every warn call site in the seam goes through throttledWarn (defined once, called at least once with names only).
      expect(source).toMatch(/const throttledWarn = \(message: string\)/);
      const callSites = source.split('\n').filter((line) => /\bthrottledWarn\(`/.test(line));
      expect(callSites.length).toBeGreaterThanOrEqual(1);
      for (const line of callSites) expect(line).not.toMatch(/values\[|apiKey|runtimeKey\b/);
    }
  });

  it('RunCredentialError carries names only', () => {
    const err = new RunCredentialError('SECRET_MISSING', 'no hub secret is set for ANTHROPIC_API_KEY', ['ANTHROPIC_API_KEY']);
    expect(JSON.stringify({ code: err.code, names: err.names, message: err.message })).not.toMatch(/sk-|odr_/);
    expect(err.runErrorCode).toBe('SECRET_MISSING:ANTHROPIC_API_KEY');
  });
});

describe('createAgentRuntimeEnv credential strip', () => {
  let previous!: boolean;
  afterEach(() => {
    __setAgentRuntimeEnvStripsCredentialsForTests(previous);
  });

  it('F13c: the child keeps OD_ISOLATION / OD_ISOLATION_SUBJECT / OD_ISOLATION_ATTEMPT but never the deployment wiring', () => {
    const env = stripDaemonOnlyEnv({
      OD_ISOLATION: 'kubernetes',
      OD_ISOLATION_SUBJECT: 'sha256:abc',
      OD_ISOLATION_ATTEMPT: '2',
      OD_AGENT_IMAGE: 'ghcr.io/x/od-agent:1',
      OD_AGENT_NETWORK: 'od-agents',
      OD_K8S_DATA_PVC: 'private-state',
      OD_K8S_NAMESPACE: 'private-namespace',
      OD_K8S_NODE_NAME: 'private-node',
      OD_K8S_DAEMON_POD_NAME: 'private-daemon-pod',
      OD_K8S_DAEMON_POD_UID: 'private-daemon-pod-uid',
      KUBECONFIG: '/private/control-plane-config',
      KUBERNETES_SERVICE_HOST: '10.0.0.1',
      KUBERNETES_PORT_443_TCP_ADDR: '10.0.0.1',
      OD_ISOLATION_DAEMON_URL: 'http://od-daemon:7456',
      OD_EXECUTION_ISOLATION: 'kubernetes',
      DOCKER_HOST: 'tcp://docker-proxy:2375',
      od_agent_uid: '1001',
    });
    expect(env).toEqual({
      OD_ISOLATION: 'kubernetes',
      OD_ISOLATION_SUBJECT: 'sha256:abc',
      OD_ISOLATION_ATTEMPT: '2',
    });
    for (const key of ['OD_ISOLATION', 'OD_ISOLATION_SUBJECT', 'OD_ISOLATION_ATTEMPT']) {
      expect(isDaemonOnlyEnvKey(key)).toBe(false);
    }
    for (const key of ['OD_AGENT_IMAGE', 'OD_AGENT_ANYTHING', 'OD_K8S_DATA_PVC', 'OD_K8S_DAEMON_POD_NAME', 'OD_K8S_DAEMON_POD_UID', 'OD_K8S_ANYTHING', 'KUBECONFIG', 'KUBERNETES_SERVICE_HOST', 'DOCKER_HOST']) {
      expect(isDaemonOnlyEnvKey(key)).toBe(true);
    }
  });
});

// F13a §8.1 D8 — the strict child-env strip set gains every media provider env
// name; the local predicate is unchanged.
describe('createAgentRuntimeEnv media provider env strip (F13a D8)', () => {
  let previous: boolean;
  afterEach(() => {
    __setAgentRuntimeEnvStripsCredentialsForTests(previous);
  });

  const base = {
    PATH: '/usr/bin',
    FAL_KEY: 'fal-daemon-0001',
    ELEVENLABS_API_KEY: 'el-daemon-0001',
    OD_OPENAI_API_KEY: 'sk-od-openai-0001',
    openai_api_key: 'sk-lower-openai-0001',
    OD_MEDIA_MODEL_ALIASES: '{"a":"b"}',
  };

  it('multi-user: strips FAL_KEY / ELEVENLABS_API_KEY / OD_OPENAI_API_KEY (any casing); non-secret media env stays', () => {
    previous = __setAgentRuntimeEnvStripsCredentialsForTests(true);
    const env = createAgentRuntimeEnv(base, 'http://127.0.0.1:1');
    for (const key of ['FAL_KEY', 'ELEVENLABS_API_KEY', 'OD_OPENAI_API_KEY', 'openai_api_key']) {
      expect(env[key], key).toBeUndefined();
    }
    expect(env.OD_MEDIA_MODEL_ALIASES).toBe('{"a":"b"}');
    for (const name of MEDIA_PROVIDER_ENV_NAMES) expect(CREDENTIAL_ENV_NAMES.has(name) || env[name] === undefined, name).toBe(true);
  });

  it('single-user: media env names reach the child as before', () => {
    previous = __setAgentRuntimeEnvStripsCredentialsForTests(false);
    const env = createAgentRuntimeEnv(base, 'http://127.0.0.1:1');
    expect(env.FAL_KEY).toBe('fal-daemon-0001');
    expect(env.ELEVENLABS_API_KEY).toBe('el-daemon-0001');
    expect(env.OD_OPENAI_API_KEY).toBe('sk-od-openai-0001');
  });
});
