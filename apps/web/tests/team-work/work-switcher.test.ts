// F14e W-switcher — `switcherState` table for states A–F, line titles, URL
// tokens round-trip, and the `work:null` short-circuit (K8).
import { describe, expect, it } from 'vitest';

import { activeEditor, canUpdateFromTeam, currentOwnLine, lineFromUrlToken, lineTitle, lineUrlToken, switcherState } from '../../src/runtime/team-work/work-switcher';
import { IN_SYNC, WORK, chen, mei, mine, team } from './fixtures';

const t = ((key: string, vars?: Record<string, string>) => (key === 'teamWork.teamVersion' ? 'Team version' : key === 'teamWork.yourWork' ? 'Your work' : `${vars?.name}'s work`)) as never;

describe('switcherState (W-switcher)', () => {
  it('A · own line in sync; B · own line diverged', () => {
    expect(switcherState(IN_SYNC, null)).toEqual({ kind: 'own-in-sync', line: IN_SYNC.mine[0] });
    expect(switcherState(WORK, null)).toEqual({ kind: 'own-diverged', line: mine, ahead: 3, behind: 2 });
    // Pinning the own current line is the same as no pin.
    expect(switcherState(WORK, mine)).toEqual({ kind: 'own-diverged', line: mine, ahead: 3, behind: 2 });
  });
  it('D · viewing team; E · viewing a teammate (editor named); F · viewing a published teammate line', () => {
    expect(switcherState(WORK, team)).toEqual({ kind: 'viewing-team', line: team });
    expect(switcherState(WORK, mei)).toEqual({ kind: 'viewing-teammate', line: mei, activeEditor: mei.presence[0] });
    // The viewer's own presence never counts as "someone editing".
    expect(switcherState(WORK, mei, 'm-mei')).toEqual({ kind: 'viewing-teammate', line: mei, activeEditor: null });
    expect(switcherState(WORK, chen)).toEqual({ kind: 'viewing-published', line: chen });
  });
  it('work:null → none (F13e banner unchanged); no own line → none', () => {
    expect(switcherState(null, null)).toEqual({ kind: 'none' });
    expect(switcherState({ ...WORK, mine: [] }, null)).toEqual({ kind: 'none' });
    expect(currentOwnLine(null)).toBeNull();
    expect(currentOwnLine({ ...WORK, mine: [{ ...mine, isCurrent: false }] })).toEqual({ ...mine, isCurrent: false });
  });
  it('titles come from kind / owner / slug, never from the ref', () => {
    expect(lineTitle(team, t)).toBe('Team version');
    expect(lineTitle(mine, t)).toBe('Your work');
    expect(lineTitle({ ...mine, slug: 'hero' }, t)).toBe('Your work · hero');
    expect(lineTitle(mei, t)).toBe("Mei's work");
    expect(lineTitle({ ...mei, slug: 'pricing' }, t)).toBe("Mei's work · pricing");
    expect(activeEditor(chen)).toBeNull();
  });
  it('URL tokens round-trip without exposing a ref', () => {
    for (const line of [team, mine, mei, chen, { ...mei, slug: 'pricing' }]) {
      const token = lineUrlToken(line);
      expect(token).not.toMatch(/od\//u);
      const work = { ...WORK, teammates: [...WORK.teammates, { ...mei, slug: 'pricing' }] };
      expect(lineFromUrlToken(work, token)?.ref).toBe(line.ref);
    }
    expect(lineFromUrlToken(WORK, '@nobody/main')).toBeNull();
    expect(lineFromUrlToken(WORK, 'nope')).toBeNull();
  });
});

describe('update from team (F14e §4.3)', () => {
  const behindOnly = { ...WORK, mine: [{ ...mine, aheadOfTeam: 0 }] };
  it('canUpdateFromTeam: the own line is ahead AND behind (a combine) and no clash resolution is open', () => {
    expect(canUpdateFromTeam(WORK, null)).toBe(true);
    // Behind only: the daemon fast-forwards it on every `/work` read; the button returns only when that failed.
    expect(canUpdateFromTeam(behindOnly, null)).toBe(false);
    expect(canUpdateFromTeam({ ...behindOnly, mine: [{ ...behindOnly.mine[0]!, autoUpdate: { reason: 'unsaved', paths: ['index.html'] } }] }, null)).toBe(false);
    expect(canUpdateFromTeam({ ...behindOnly, mine: [{ ...behindOnly.mine[0]!, autoUpdate: { reason: 'failed', paths: [] } }] }, null)).toBe(true);
    expect(canUpdateFromTeam(IN_SYNC, null)).toBe(false);
    expect(canUpdateFromTeam({ ...WORK, mine: [{ ...mine, behindTeam: 0 }] }, null)).toBe(false);
    expect(canUpdateFromTeam(WORK, team)).toBe(false);
    expect(canUpdateFromTeam(WORK, mei)).toBe(false);
    expect(canUpdateFromTeam({ ...WORK, mine: [{ ...mine, resolving: { sessionId: 's', clashes: 1, state: 'picking' } }] }, null)).toBe(false);
    expect(canUpdateFromTeam(null, null)).toBe(false);
  });
});
