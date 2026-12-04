import { createServer, request } from 'node:http';
import path from 'node:path';
import type { NativeGitLabHubFixture } from './native-gitlab-hub.js';
import { startFakeGitLabServer } from '../gitlab/fake-gitlab-server.js';

interface OAuthFixture extends NativeGitLabHubFixture {
  hub: { close(): Promise<void> };
  gitlab: NativeGitLabHubFixture['gitlab'] & {
    accessTokens: Map<string, { userId: number }>;
    users: Map<number, { id: number; username: string }>;
  };
}

/** Only the external GitLab is a fixture: Hub, device login, leases and git children are real. */
export async function startNativeGitLabRepository(root: string) {
  const module = await import(new URL('../../../../tools/od-hub/tests/helpers/gitlab-hub.ts', import.meta.url).href);
  const hubEnv = { BLOB_DIR: path.join(root, 'hub-blobs') };
  const oauth = await module.startGitLabHub({ now: new Date(), store: 'sqlite', env: hubEnv }) as OAuthFixture;
  const repositories = await startFakeGitLabServer({
    root,
    validTokens: token => oauth.gitlab.accessTokens.has(token),
    memberOf: token => {
      const userId = oauth.gitlab.accessTokens.get(token)?.userId;
      return userId === undefined ? null : oauth.gitlab.users.get(userId) ?? null;
    },
  });
  repositories.addGroup({ id: 1000, fullPath: 'design', members: { 101: 50, 202: 30 } });
  repositories.addGroup({ id: 2000, fullPath: 'platform', members: { 101: 40 } });
  let beforeRepositoryRequest: ((method: string, path: string) => void | Promise<void>) | undefined;
  const proxy = createServer((req, res) => {
    void (async () => {
      const pathname = new URL(req.url!, 'http://fixture.invalid').pathname;
      const identity = pathname.startsWith('/oauth/') || pathname === '/api/v4/user' || pathname.startsWith('/api/v4/groups');
      if (!identity) await beforeRepositoryRequest?.(req.method!, pathname);
      const upstream = request(new URL(req.url!, identity ? oauth.gitlab.url : repositories.url), {
        method: req.method, headers: { ...req.headers, host: new URL(identity ? oauth.gitlab.url : repositories.url).host },
      }, response => { res.writeHead(response.statusCode!, response.headers); response.pipe(res); });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
      req.pipe(upstream);
    })().catch(() => { if (!res.headersSent) res.writeHead(503); res.end(); });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const gitlabUrl = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
  await oauth.hub.close();
  const native = await module.startGitLabHub({ now: oauth.clock.now, env: { ...hubEnv, GITLAB_URL: gitlabUrl }, storeInstance: oauth.store, gitlabInstance: oauth.gitlab }) as NativeGitLabHubFixture;
  return {
    native, repositories,
    beforeRepositoryRequest(callback: typeof beforeRepositoryRequest) { beforeRepositoryRequest = callback; },
    async close() {
      beforeRepositoryRequest = undefined;
      await native.close();
      proxy.closeAllConnections();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      await repositories.close();
      await oauth.close();
    },
  };
}
