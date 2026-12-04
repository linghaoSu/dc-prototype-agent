// F14e §6 — presence badge mapping: `WorkPresenceMode` → dot tone + sentence;
// `presenceStale` greys and titles. The heartbeat body's `mode` is derived
// here too so ProjectView and the tests share one rule.

import type { WorkPresenceMember, WorkPresenceMode } from '@open-design/contracts';

export type PresenceDotTone = 'neutral' | 'accent' | 'spinner';

export function presenceDotTone(mode: WorkPresenceMode): PresenceDotTone {
  return mode === 'editing' ? 'accent' : mode === 'running' ? 'spinner' : 'neutral';
}

export type PresenceSentenceKey = 'teamWork.editingNow' | 'teamWork.runningNow' | 'teamWork.viewingNow';

export function presenceSentenceKey(mode: WorkPresenceMode): PresenceSentenceKey {
  return mode === 'editing' ? 'teamWork.editingNow' : mode === 'running' ? 'teamWork.runningNow' : 'teamWork.viewingNow';
}

/** The one member worth a sentence: an editor first, then a runner, then a viewer. */
export function headlinePresence(members: readonly WorkPresenceMember[], selfMemberId: string | null = null): WorkPresenceMember | null {
  const others = members.filter((m) => m.memberId !== selfMemberId);
  return others.find((m) => m.mode === 'editing') ?? others.find((m) => m.mode === 'running') ?? others[0] ?? null;
}

/** Heartbeat `mode` from the viewer's own state (`ProjectView`). */
export function heartbeatMode(input: { streaming: boolean; editMode: boolean }): WorkPresenceMode {
  return input.streaming ? 'running' : input.editMode ? 'editing' : 'viewing';
}

/** Heartbeat `ref`: the pinned line when viewing one, else the own line; null when neither is known. */
export function heartbeatRef(input: { viewingLineRef: string | null; ownLineRef: string | null }): string | null {
  return input.viewingLineRef ?? input.ownLineRef ?? null;
}
