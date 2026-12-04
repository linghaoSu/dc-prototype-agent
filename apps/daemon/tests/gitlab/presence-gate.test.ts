// F14e T-presence-b — presence never gates (K2): `/work`, `copy-page`,
// `history?ref=` and the publish preflight answer the same whether the roster
// is empty, has three editors on every line, or the hub relay is down
// (`presenceStale:true`); no route ever returns a presence-derived error.

import { afterEach, describe, expect, it } from 'vitest';
import type { CollabPresenceMember, ProjectWorkResponse } from '@open-design/contracts';

import { gitAvailable } from './helpers.js';
import { U_LINE, V_LINE, workHarness, type WorkHarness } from './work-helpers.js';

const editorsEverywhere = (): CollabPresenceMember[] => ['main', U_LINE, V_LINE].flatMap((ref) => [1, 2, 3].map((i) => ({ memberId: `e${i}-${ref}`, name: `E${i}`, ref, mode: 'editing' as const, heartbeatAt: 't' })));

describe.skipIf(!gitAvailable())('presence never blocks (T-presence-b)', { timeout: 60_000 }, () => {
  let w: WorkHarness | null = null;
  afterEach(async () => { if (w) await w.close(); w = null; });

  it('every route succeeds identically for an empty roster, editors on every line, and a stale relay', async () => {
    w = await workHarness();
    await w.run(w.h.actorU, 'index.html', '<h1>a1</h1>', 'run-a1');
    await w.run(w.h.actorV, 'pricing.html', '<h1>b1</h1>', 'run-b1');
    await w.h.clones.fetchUserClone(w.h.actorU, w.project(), { force: true });
    // The line topology (what exists, who owns it, which is current) is presence-independent; heads move as copies land.
    const strip = (b: ProjectWorkResponse) => ({ team: { ref: b.team.ref, kind: b.team.kind }, mine: b.mine.map((l) => ({ ref: l.ref, kind: l.kind, isCurrent: l.isCurrent, owner: l.owner })), teammates: b.teammates.map((l) => ({ ref: l.ref, kind: l.kind, owner: l.owner, slug: l.slug })) });
    const scenarios: Array<[string, () => void]> = [
      ['empty', () => { w!.presence.length = 0; w!.healthy.current = true; }],
      ['editors everywhere', () => { w!.presence.length = 0; w!.presence.push(...editorsEverywhere()); w!.healthy.current = true; }],
      ['relay down', () => { w!.presence.length = 0; w!.presence.push(...editorsEverywhere()); w!.healthy.current = false; }],
    ];
    let baseline: unknown = null;
    for (const [name, arrange] of scenarios) {
      arrange();
      const work = await w.get('/api/projects/p1/work', w.h.actorU);
      expect(work.status, name).toBe(200);
      expect(work.body.presenceStale).toBe(name === 'relay down');
      const shape = strip(work.body as ProjectWorkResponse);
      if (baseline === null) baseline = shape; else expect(shape, name).toEqual(baseline);
      const theirs = await w.get(`/api/projects/p1/history?ref=${encodeURIComponent(V_LINE)}`, w.h.actorU);
      expect(theirs.status, name).toBe(200);
      // copy-page with acknowledgement proceeds regardless; without it the only difference is the informational 200.
      const copy = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'], acknowledgePresence: true }, w.h.actorU);
      expect([200, 409], name).toContain(copy.status); // 409 = HISTORY_NOTHING_TO_RESTORE once the bytes match
      if (copy.status === 409) expect(copy.body.error.code).toBe('HISTORY_NOTHING_TO_RESTORE');
      const soft = await w.post('/api/projects/p1/work/copy-page', { fromRef: V_LINE, paths: ['pricing.html'] }, w.h.actorU);
      expect([200, 409], name).toContain(soft.status);
      if (name !== 'empty') expect(soft.body.needsAcknowledgement ?? null).toBe(soft.status === 200 ? true : null);
    }
    // No presence-derived error code exists on any answer.
    expect(w.h.logs.join('\n')).not.toMatch(/PRESENCE/u);
  });
});
