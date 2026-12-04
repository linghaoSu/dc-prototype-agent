import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { parseHubConfig } from '../../../tools/od-hub/src/server/config.js';
import { createHubServer } from '../../../tools/od-hub/src/server/http.js';
import { SqliteHubStore } from '../../../tools/od-hub/src/server/sqlite-store.js';
import { startFakeFeishuServer, type FakeFeishuServer } from './fake-feishu-server.ts';
import { createSmokeSuite } from './suite.ts';

/** Starts the real daemon and Hub. Only Feishu's external API is a fixture. */
export async function withNativeFeishuWorkbench(
  name: string,
  run: (context: { baseUrl: string; authHeaders: Record<string, string>; feishu: FakeFeishuServer }) => Promise<void>,
): Promise<void> {
  const suite = await createSmokeSuite(name);
  const store = new SqliteHubStore(':memory:');
  let feishu: FakeFeishuServer | undefined;
  let hub: ReturnType<typeof createHubServer> | undefined;
  try {
    const upstream = await startFakeFeishuServer();
    feishu = upstream;
    const user = await store.createUser({ id: 'workbench-feishu', name: 'Feishu Tester', email: 'feishu@example.test' });
    const { secret } = await store.issueApiKey({ userId: user.id, kind: 'control' });
    hub = createHubServer({
      store,
      config: parseHubConfig({
        BLOB_DIR: join(suite.scratchDir, 'native-hub-blobs'),
        FEISHU_ACCOUNTS_URL: upstream.url,
        FEISHU_OPEN_URL: upstream.url,
        FEISHU_LARK_ACCOUNTS_URL: upstream.url,
        FEISHU_LARK_OPEN_URL: upstream.url,
      }),
      feishuKeepAliveMs: 0,
    });
    const { url: hubUrl } = await hub.listen(0);

    await suite.with.toolsDev(async ({ webUrl }) => {
      await run({ baseUrl: webUrl, authHeaders: { authorization: `Bearer ${secret}` }, feishu: upstream });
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
        };
      },
    });
  } finally {
    await hub?.close().catch(() => undefined);
    await feishu?.close().catch(() => undefined);
    await store.close();
  }
}
