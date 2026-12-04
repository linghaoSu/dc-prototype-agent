import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startFakeGitLab } from '../collab-hub-core/fake-gitlab.ts';
import { T } from '../timeouts.ts';
import { allocateToolsDevPorts } from '../tools-dev/ports.ts';
import { e2eWorkspaceRoot } from '../tools-dev/runtime.ts';
import { CookieJar } from './auth-client.ts';
import { startFakeFeishuServer, type FakeFeishuServer } from './fake-feishu-server.ts';
import { createSmokeSuite } from './suite.ts';

function startHub(root: string, gitlabUrl: string, feishuUrl: string, webOrigin: string) {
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
      HUB_ALLOWED_DAEMON_REDIRECTS: webOrigin,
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

async function signIn(webUrl: string, hubUrl: string, gitlabUrl: string): Promise<Record<string, string>> {
  const daemonJar = new CookieJar();
  const hubJar = new CookieJar();
  const webOrigin = new URL(webUrl).origin;
  const authorize = readRedirect(await daemonJar.fetch(new URL('/api/auth/login?next=/', webUrl)), hubUrl);
  const gitlabAuthorize = readRedirect(await hubJar.fetch(authorize), gitlabUrl);
  const hubCallback = readRedirect(await fetch(gitlabAuthorize, { redirect: 'manual' }), hubUrl);
  const daemonCallback = readRedirect(await hubJar.fetch(hubCallback), webOrigin);
  const result = await daemonJar.fetch(daemonCallback);
  assert.equal(result.status, 302, 'The daemon should complete browser sign-in');
  assert.ok(daemonJar.has('od_session'), 'The daemon should issue a browser session');
  return { cookie: daemonJar.header(), origin: webOrigin };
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
  let reserved: Awaited<ReturnType<typeof allocateToolsDevPorts>> | undefined;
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
    const ports = await allocateToolsDevPorts();
    reserved = ports;
    const webOrigin = `http://127.0.0.1:${ports.webPort}`;
    const gitlabUrl = gitlab.url;
    hub = startHub(suite.scratchDir, gitlabUrl, feishu.url, webOrigin);
    const hubUrl = await hub.ready;
    await suite.with.toolsDev(async ({ webUrl }) => {
      const authHeaders = await signIn(webUrl, hubUrl, gitlabUrl);
      await run({ baseUrl: webUrl, authHeaders, feishu });
    }, {
      allocatePorts: async () => ports,
      env: {
        OD_MULTI_USER: '1',
        OD_HUB_URL: hubUrl,
        OD_PUBLIC_ORIGIN: webOrigin,
        OD_ALLOWED_ORIGINS: webOrigin,
        OD_COOKIE_SUFFIX: '',
        OD_SESSION_ENC_KEY: randomBytes(32).toString('hex'),
        OD_MULTI_USER_ALLOW_SHARED_PROCESS: '1',
        OD_GITLAB_ALLOW_INSECURE_TEST: '1',
      },
      onFailure: async ({ context }) => {
        const logs = await context?.logs();
        const failures = logs?.daemon?.lines.filter((line) => line.includes('[requirements-doc] request failed:'));
        if (failures?.length) process.stderr.write(`${failures.slice(-4).join('\n')}\n`);
      },
    });
  } finally {
    await hub?.close();
    await Promise.all([gitlab?.close(), feishu.close(), reserved?.release()]);
  }
}
