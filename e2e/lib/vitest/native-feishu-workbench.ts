import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startFakeGitLab } from '../collab-hub-core/fake-gitlab.ts';
import { T } from '../timeouts.ts';
import { e2eWorkspaceRoot } from '../tools-dev/runtime.ts';
import { CookieJar } from './auth-client.ts';
import { startFakeFeishuServer, type FakeFeishuServer } from './fake-feishu-server.ts';
import { createSmokeSuite } from './suite.ts';

function startHub(root: string, gitlabUrl: string, feishuUrl: string) {
  const workspace = e2eWorkspaceRoot();
  const binary = join(workspace, 'tools/od-hub/bin/od-hub.mjs');
  const child = spawn(process.execPath, [
    binary, 'start', '--port', '0', '--sqlite', join(root, 'hub.sqlite'), '--blob-dir', join(root, 'hub-blobs'),
  ], {
    cwd: workspace,
    env: {
      NODE_ENV: 'test',
      GITLAB_URL: gitlabUrl,
      GITLAB_OAUTH_CLIENT_ID: 'native-feishu-fixture',
      GITLAB_OAUTH_CLIENT_SECRET: randomBytes(32).toString('hex'),
      TOKEN_ENC_KEY: randomBytes(32).toString('base64'),
      HUB_ALLOWED_DAEMON_REDIRECTS: feishuUrl,
      FEISHU_ACCOUNTS_URL: feishuUrl,
      FEISHU_OPEN_URL: feishuUrl,
      FEISHU_LARK_ACCOUNTS_URL: feishuUrl,
      FEISHU_LARK_OPEN_URL: feishuUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let output = '';
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native Hub startup timed out')), T.medium);
    const collectOutput = (chunk: Buffer) => {
      output = (output + String(chunk)).slice(-8192);
      const matches = /od-hub listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(output);
      if (matches?.[1]) {
        clearTimeout(timer);
        resolve(matches[1]);
      }
    };
    child.stdout.on('data', collectOutput);
    child.stderr.on('data', collectOutput);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`Native Hub exited before startup (${code}): ${output}`));
    });
  });
  return {
    ready,
    async close() {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), T.short);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function readRedirect(response: Response, origin: string): URL {
  assert.equal(response.status, 302, 'OAuth response should redirect');
  const header = response.headers.get('location');
  assert.ok(header, 'OAuth redirect should carry a Location header');
  const location = new URL(header, response.url);
  assert.equal(location.origin, origin, 'OAuth must stay on the loopback fixtures');
  return location;
}

async function signIn(hubUrl: string, gitlabUrl: string, callbackOrigin: string): Promise<string> {
  const jar = new CookieJar();
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const callback = new URL('/unused-oauth-callback', callbackOrigin);
  const authorize = new URL('/console/oauth/authorize', hubUrl);
  authorize.search = new URLSearchParams({
    redirect_uri: callback.href,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
  }).toString();
  const gitlabAuthorize = readRedirect(await jar.fetch(authorize), gitlabUrl);
  const hubCallback = readRedirect(await fetch(gitlabAuthorize, { redirect: 'manual' }), hubUrl);
  const daemonCallback = readRedirect(await jar.fetch(hubCallback), callbackOrigin);
  assert.equal(daemonCallback.searchParams.get('state'), state);
  const result = await fetch(new URL('/api/v1/auth/browser/exchange', hubUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: daemonCallback.searchParams.get('code'), code_verifier: verifier, redirect_uri: callback.href }),
  });
  assert.equal(result.status, 200, 'The Hub should issue a control key');
  const { controlKey } = await result.json() as { controlKey?: string };
  assert.ok(typeof controlKey === 'string' && controlKey.startsWith('odc_'));
  return controlKey;
}

/** Uses a production Hub and daemon, with loopback GitLab and Feishu providers. */
export async function withNativeFeishuWorkbench(
  name: string,
  run: (context: { baseUrl: string; authHeaders: Record<string, string>; feishu: FakeFeishuServer }) => Promise<void>,
): Promise<void> {
  const suite = await createSmokeSuite(name);
  const feishu = await startFakeFeishuServer();
  let gitlab: Awaited<ReturnType<typeof startFakeGitLab>> | undefined;
  let hub: ReturnType<typeof startHub> | undefined;
  try {
    const user = {
      memberId: 'feishu-e2e', userId: 4501, username: 'feishu-e2e',
      name: 'Feishu Tester', email: 'feishu@example.test', scope: 'api read_user write_repository openid profile email',
    };
    gitlab = await startFakeGitLab({
      root: join(suite.scratchDir, 'gitlab'),
      validTokens: () => null,
      oauth: { users: [user], browserUser: () => user.userId },
    });
    hub = startHub(suite.scratchDir, gitlab.url, feishu.url);
    const hubUrl = await hub.ready;
    const controlKey = await signIn(hubUrl, gitlab.url, feishu.url);
    await suite.with.toolsDev(async ({ webUrl }) => {
      await run({ baseUrl: webUrl, authHeaders: { authorization: `Bearer ${controlKey}` }, feishu });
    }, {
      env: ({ webPort }) => {
        const origin = `http://127.0.0.1:${webPort}`;
        return {
          OD_MULTI_USER: '1',
          OD_HUB_URL: hubUrl,
          OD_PUBLIC_ORIGIN: origin,
          OD_ALLOWED_ORIGINS: origin,
          OD_SESSION_ENC_KEY: randomBytes(32).toString('hex'),
          OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
          OD_GITLAB_ALLOW_INSECURE_TEST: '1',
        };
      },
    });
  } finally {
    await hub?.close();
    await Promise.all([gitlab?.close(), feishu.close()]);
  }
}
