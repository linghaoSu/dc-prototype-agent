import { afterEach, describe, expect, it } from 'vitest';
import { ALICE, BOB, loginViaHttp, startGitLabHub, type NativeGitLabHubFixture } from '../helpers/native-gitlab-hub.js';
import { createHubClient } from '../../src/auth/hub-client.js';
import { sealRunActor } from '../../src/auth/principal.js';
import { freshNativeActorDirectory } from '../../src/services/native-workspace-authority.js';

const fixtures: NativeGitLabHubFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close(); });
const actor = (userId: string, hubUrl: string, runtimeKey: string) => sealRunActor({ hubUserId: userId, hubUrl, runtimeKey, username: userId, origin: 'principal' });
describe('fixed actor native authority against actual native Hub and GitLab HTTP', () => {
  it('checks runtime-key ownership, observes immediate downgrade and rejects GitLab outage rather than its cached mirror', async () => {
    const f = await startGitLabHub(); fixtures.push(f);
    const a = await loginViaHttp(f, ALICE.id), b = await loginViaHttp(f, BOB.id);
    await expect(freshNativeActorDirectory(actor(a.user.id, f.hubUrl, b.runtimeKey))).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const fixed = actor(a.user.id, f.hubUrl, a.runtimeKey);
    expect((await freshNativeActorDirectory(fixed)).items.find(row => row.workspaceId === 'g1000')?.memberStatus).toBe('active');
    f.gitlab.groups.get(1000)!.members[ALICE.id] = 10;
    // The fresh directory lists active memberships only (e6f5e3ce64): a downgraded row is absent.
    expect((await freshNativeActorDirectory(fixed)).items.find(row => row.workspaceId === 'g1000')).toBeUndefined();
    f.gitlab.apiOutageStatus = 502;
    await expect(freshNativeActorDirectory(fixed)).rejects.toMatchObject({ code: 'HUB_UNAVAILABLE', status: 503 });
  });
  it('does not promote a directory after the fixed runtime key was revoked during the authority wait', async () => {
    const f = await startGitLabHub(); fixtures.push(f); const a = await loginViaHttp(f, ALICE.id);
    const client = createHubClient(f.hubUrl);
    await expect(freshNativeActorDirectory(actor(a.user.id, f.hubUrl, a.runtimeKey), () => ({ ...client, runtimeDirectory: async key => {
      const result = await client.runtimeDirectory!(key);
      await f.store.revokeApiKey(key, f.clock.now);
      return result;
    } }))).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });
  it('maps transport exceptions to a fixed value-free availability error', async () => {
    const fixed = actor('a', 'http://127.0.0.1:1', 'opaque-key');
    await expect(freshNativeActorDirectory(fixed, () => { throw new Error('secret-provider-key'); })).rejects.toMatchObject({ code: 'HUB_UNAVAILABLE', message: 'Fresh workspace authority could not be verified.' });
  });
});
