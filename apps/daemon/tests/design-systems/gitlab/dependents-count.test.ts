// S6.2 / S6.3 — after "Publish", the Propose version dialog says how many
// projects are offered the new version. That number must be the one the
// upgrades panel lists before publishing: followers only, never the design
// system's own backing project, never a local copy.

import { describe, expect, it } from 'vitest';
import { countDesignSystemDependents, type DesignSystemLockedDependency } from '@open-design/contracts';

import { countDesignSystemFollowers, designSystemCandidateProjects } from '../../../src/services/design-systems/gitlab/dependents-count.js';

const DS = 'user:dce6';
const GITLAB = 3555;
const gitlab = (gitlabProjectId = GITLAB): DesignSystemLockedDependency => ({
  designSystemId: DS, version: '1.0.0', digest: `sha256:${'a'.repeat(64)}`,
  source: { type: 'gitlab', gitlabProjectId, tag: 'v1.0.0', commit: 'b'.repeat(40), digest: `sha256:${'a'.repeat(64)}` },
});
const bundle: DesignSystemLockedDependency = { designSystemId: DS, version: '1.0.0', digest: `sha256:${'a'.repeat(64)}`, source: { type: 'bundle', digest: `sha256:${'a'.repeat(64)}` } };

const LOCKS: Record<string, DesignSystemLockedDependency | null> = {
  [`ds-${DS}`]: gitlab(), // the design system's own backing project
  'p-follows-1': gitlab(),
  'p-follows-2': gitlab(),
  'p-local-copy': bundle,
  'p-other-repo': gitlab(4242),
  'p-none': null,
};

describe('countDesignSystemFollowers', () => {
  it('counts the same projects the dependents list counts as using the design system', () => {
    const count = countDesignSystemFollowers({ designSystemId: DS, gitlabProjectId: GITLAB, workspaceIds: ['ws'], projectsOf: () => Object.keys(LOCKS).map((id) => ({ id })), lockOf: (id) => LOCKS[id] });
    const listed = [{ localCopy: false }, { localCopy: false }, { localCopy: true }, { localCopy: true }];
    expect(countDesignSystemDependents(listed)).toBe(2);
    expect(count).toBe(2);
  });

  it('a lock that cannot be read is not a follower', () => {
    expect(countDesignSystemFollowers({ designSystemId: DS, gitlabProjectId: GITLAB, workspaceIds: ['ws'], projectsOf: () => [{ id: 'p' }], lockOf: () => { throw new Error('unreadable'); } })).toBe(0);
  });
});

describe('one candidate set before and after publishing (cross-workspace)', () => {
  // The design system lives in team workspace ws-team; the requester's personal
  // workspace ws-me holds a project that follows it. /dependents scans both, so
  // the count after "Publish" must too.
  const WORKSPACES: Record<string, Array<{ id: string }>> = {
    'ws-team': [{ id: `ds-${DS}` }, { id: 'p-follows-1' }, { id: 'p-local-copy' }],
    'ws-me': [{ id: 'p-personal-follower' }, { id: 'p-follows-1' }],
  };
  const locks: Record<string, DesignSystemLockedDependency | null> = { ...LOCKS, 'p-personal-follower': gitlab() };
  const projectsOf = (ws: string) => WORKSPACES[ws] ?? [];

  it('lists the team workspace and the requester workspace once each, never the backing project', () => {
    expect(designSystemCandidateProjects(DS, ['ws-team', 'ws-me'], projectsOf).map((p) => p.id)).toEqual(['p-follows-1', 'p-local-copy', 'p-personal-follower']);
    expect(designSystemCandidateProjects(DS, ['ws-team', null, undefined, 'ws-team'], projectsOf).map((p) => p.id)).toEqual(['p-follows-1', 'p-local-copy']);
  });

  it('the post-publish count includes a follower in the requester\'s personal workspace', () => {
    expect(countDesignSystemFollowers({ designSystemId: DS, gitlabProjectId: GITLAB, workspaceIds: ['ws-team', 'ws-me'], projectsOf, lockOf: (id) => locks[id] })).toBe(2);
    expect(countDesignSystemFollowers({ designSystemId: DS, gitlabProjectId: GITLAB, workspaceIds: ['ws-team'], projectsOf, lockOf: (id) => locks[id] })).toBe(1);
  });
});
