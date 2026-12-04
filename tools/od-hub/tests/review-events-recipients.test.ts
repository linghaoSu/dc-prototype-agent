// Review notification recipients and payload, at the service seam (both stores):
//   opened / updated → members who can approve (GitLab Developer+), never the
//                      actor or the author;
//   approved / changes_requested → the author;
//   merged → the author AND the approvers the daemon names (never the merger,
//            never an id outside the workspace); approvers read it as work
//            they reviewed (`audience:'approver'`).
// Every row's payload names the review (`reviewTitle`), the line and the
// project; the CTA is the review route. One report → one row per recipient.

import { beforeEach, describe, expect, it } from 'vitest';

import { MemoryHubStore } from '../src/server/memory-store.js';
import type { Actor } from '../src/server/resource-service.js';
import { ReviewEventsService } from '../src/server/review-events-service.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore } from '../src/server/store.js';

const WS = 'g1';
const PEOPLE = [
  { id: 'alice', gitlabId: 101, level: 50 as const, role: 'owner' as const },
  { id: 'bob', gitlabId: 202, level: 30 as const, role: 'member' as const },
  { id: 'carol', gitlabId: 303, level: 30 as const, role: 'member' as const },
  { id: 'eve', gitlabId: 505, level: 20 as const, role: 'member' as const },
];

const implementations: Array<[string, (now: () => Date) => HubStore]> = [
  ['MemoryHubStore', (now) => new MemoryHubStore({}, { now })],
  ['SqliteHubStore(:memory:)', (now) => new SqliteHubStore(':memory:', { now })],
];

describe.each(implementations)('%s review notification recipients', (_name, makeStore) => {
  let store: HubStore;
  let service: ReviewEventsService;
  let clock = new Date('2026-10-29T10:00:00.000Z');
  const actorOf = async (id: string): Promise<Actor> => {
    const membership = (await store.listMembers(WS)).find((m) => m.userId === id)!;
    return { workspaceId: WS, userId: id, membership };
  };
  const inbox = async (id: string) => store.listMessages(id, { limit: 100 } as never);
  const body = (kind: string, extra: Record<string, unknown> = {}) => ({ iid: 12, kind, authorGitlabId: 202, projectName: 'Checkout', lineTitle: "Bob's work", reviewTitle: 'Pricing & new hero', ...extra });

  beforeEach(async () => {
    clock = new Date(clock.getTime() + 600_000);
    store = makeStore(() => clock);
    await store.createWorkspace({ id: WS, name: 'Team', kind: 'team', iconKey: null });
    for (const p of PEOPLE) {
      await store.createUser({ id: p.id, email: `${p.id}@example.test`, name: p.id[0]!.toUpperCase() + p.id.slice(1), gitlabId: p.gitlabId });
      await store.upsertMember({ workspaceId: WS, userId: p.id, role: p.role, gitlabAccessLevel: p.level, displayName: p.id[0]!.toUpperCase() + p.id.slice(1) });
    }
    service = new ReviewEventsService({ store, now: () => clock, onOutbox: () => undefined });
  });

  it('opened → Developer+ members except the author; the payload names review, line and project; CTA is the review page', async () => {
    const r = await service.report(await actorOf('bob'), 'p1', body('opened'));
    expect(r.recipients).toHaveLength(2);
    const [alice] = await inbox('alice');
    expect(alice).toMatchObject({ typeName: 'review', ctaUrl: '/projects/p1/review/12' });
    expect(alice!.payload).toEqual({ kind: 'opened', projectId: 'p1', projectName: 'Checkout', lineTitle: "Bob's work", reviewTitle: 'Pricing & new hero', actorName: 'Bob', iid: 12 });
    expect(await inbox('carol')).toHaveLength(1);
    expect(await inbox('eve')).toHaveLength(0);
    expect(await inbox('bob')).toHaveLength(0);
  });

  it('updated reported by someone other than the author still skips the author', async () => {
    const r = await service.report(await actorOf('alice'), 'p1', body('updated'));
    expect(r.recipients).toHaveLength(1);
    expect(await inbox('carol')).toHaveLength(1);
    expect(await inbox('bob')).toHaveLength(0);
  });

  it('approved / changes_requested → the author only', async () => {
    await service.report(await actorOf('carol'), 'p1', body('approved'));
    await service.report(await actorOf('alice'), 'p1', body('changes_requested'));
    expect((await inbox('bob')).map((m) => (m.payload as { kind: string }).kind).sort()).toEqual(['approved', 'changes_requested']);
    expect(await inbox('alice')).toHaveLength(0);
    expect(await inbox('carol')).toHaveLength(0);
  });

  it('merged by a reviewer → author + approvers, never the merger or unknown ids; audience tells them apart', async () => {
    const r = await service.report(await actorOf('alice'), 'p1', body('merged', { approverGitlabIds: [303, 101, 999, 'x', -1] }));
    expect(r.recipients).toHaveLength(2);
    const [bob] = await inbox('bob');
    const [carol] = await inbox('carol');
    expect(bob!.payload).toMatchObject({ kind: 'merged', audience: 'author', reviewTitle: 'Pricing & new hero' });
    expect(carol!.payload).toMatchObject({ kind: 'merged', audience: 'approver', actorName: 'Alice' });
    expect(await inbox('alice')).toHaveLength(0);
    expect(await inbox('eve')).toHaveLength(0);
  });

  it('the author publishing their own approved work still tells the approvers, once', async () => {
    const r = await service.report(await actorOf('bob'), 'p1', body('merged', { approverGitlabIds: [303, 303] }));
    expect(r.recipients).toHaveLength(1);
    expect(await inbox('carol')).toHaveLength(1);
    expect(await inbox('bob')).toHaveLength(0);
    // The same report again inside the dedupe window adds nothing.
    await service.report(await actorOf('bob'), 'p1', body('merged', { approverGitlabIds: [303] }));
    expect(await inbox('carol')).toHaveLength(1);
  });
});
