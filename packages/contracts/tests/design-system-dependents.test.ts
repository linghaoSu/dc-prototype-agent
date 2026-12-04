import { describe, expect, it } from 'vitest';

import { countDesignSystemDependents, designSystemBackingProjectId, designSystemDependentKind } from '../src/design-systems/design-system-dependents.js';

const DS = 'user:dce6';
const GITLAB = 3555;
const gitlabLock = (designSystemId = DS, gitlabProjectId = GITLAB) => ({ designSystemId, source: { type: 'gitlab' as const, gitlabProjectId, tag: 'v1.0.0', commit: 'a'.repeat(40), digest: `sha256:${'b'.repeat(64)}` } });
const bundleLock = { designSystemId: DS, source: { type: 'bundle' as const, digest: `sha256:${'c'.repeat(64)}` } };

describe('design-system dependents — one rule for listing and counting', () => {
  it('the design system is never its own dependent, even though its backing project locks itself (S6.2)', () => {
    expect(designSystemDependentKind({ projectId: designSystemBackingProjectId(DS), lock: gitlabLock(), designSystemId: DS, gitlabProjectId: GITLAB })).toBe('self');
  });

  it('classifies followers, local copies and unrelated projects', () => {
    const kind = (projectId: string, lock: Parameters<typeof designSystemDependentKind>[0]['lock']) => designSystemDependentKind({ projectId, lock, designSystemId: DS, gitlabProjectId: GITLAB });
    expect(kind('p1', gitlabLock())).toBe('follows');
    expect(kind('p2', bundleLock)).toBe('local-copy');
    expect(kind('p3', gitlabLock(DS, 9999))).toBe('local-copy');
    expect(kind('p4', gitlabLock('user:other'))).toBe('unrelated');
    expect(kind('p5', null)).toBe('unrelated');
  });

  it('counts what the dialog and the upgrades panel both call "projects using it" (S6.3)', () => {
    expect(countDesignSystemDependents([{ localCopy: false }, { localCopy: true }, { localCopy: false }])).toBe(2);
    expect(countDesignSystemDependents([])).toBe(0);
  });
});
