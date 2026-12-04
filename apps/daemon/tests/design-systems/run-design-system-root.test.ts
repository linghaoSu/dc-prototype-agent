import { describe, expect, it } from 'vitest';

import { runDesignSystemUserRoot } from '../../src/design-systems/workspace-team-binding.js';

const base = { canonicalRoot: '/data/design-systems', teamRoot: (ws: string) => `/data/design-systems/.team/${ws}` };

describe('run design-system root', () => {
  it('reads a Team-bound design system this daemon owns (a GitLab copy) from the canonical root', () => {
    expect(runDesignSystemUserRoot({ ...base, workspaceId: 'g4343', summary: { teamSynced: false }, bindingVisibility: 'team' }))
      .toBe('/data/design-systems');
  });

  it('reads a hub-materialized team mirror from the Team root', () => {
    expect(runDesignSystemUserRoot({ ...base, workspaceId: 'g4343', summary: { teamSynced: true }, bindingVisibility: 'team' }))
      .toBe('/data/design-systems/.team/g4343');
  });

  it('reads personal and unbound systems from the canonical root', () => {
    expect(runDesignSystemUserRoot({ ...base, workspaceId: 'u79', summary: {}, bindingVisibility: 'personal' })).toBe('/data/design-systems');
    expect(runDesignSystemUserRoot({ ...base, workspaceId: null, summary: { teamSynced: true }, bindingVisibility: 'team' })).toBe('/data/design-systems');
  });
});
