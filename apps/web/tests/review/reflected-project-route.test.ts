import { describe, expect, it } from 'vitest';

import { buildPath, parseRoute } from '../../src/router';
import { reflectedProjectRoute } from '../../src/runtime/review/reflected-project-route';

describe('reflectedProjectRoute', () => {
  it('keeps an open review when reflecting the active conversation and tab', () => {
    const route = reflectedProjectRoute({ projectId: 'p1', conversationId: 'c1', fileName: 'index.html' }, 4);
    expect(route).toEqual({ kind: 'project', projectId: 'p1', conversationId: 'c1', fileName: 'index.html', review: 4 });
    expect(buildPath(route)).toBe('/projects/p1/review/4');
    expect(parseRoute(buildPath(route))).toMatchObject({ kind: 'project', projectId: 'p1', review: 4 });
  });

  it('adds no review when none is open', () => {
    const route = reflectedProjectRoute({ projectId: 'p1', conversationId: 'c1', fileName: null }, null);
    expect(route).toEqual({ kind: 'project', projectId: 'p1', conversationId: 'c1', fileName: null });
    expect('review' in route).toBe(false);
    expect(buildPath(route)).toBe('/projects/p1/conversations/c1');
  });
});

// Acceptance 2026-10-28 (3.8): a direct load of `?version=<id>&line=team` must
// reach the Team version view. Reflecting the active conversation into the URL
// is page-state mirroring, so it carries the viewing params forward exactly as
// it carries an open review; an explicit navigation leaves them.
describe('reflectedProjectRoute keeps the pinned version and line', () => {
  const sha = 'a'.repeat(40);

  it('carries ?version and &line through the reflected conversation route', () => {
    const route = reflectedProjectRoute(
      { projectId: 'p1', conversationId: 'c1', fileName: 'index.html' },
      null,
      `?version=${sha}&line=team&utm=x`,
    );
    expect(buildPath(route)).toBe(`/projects/p1/conversations/c1/files/index.html?version=${sha}&line=team`);
  });

  it('a teammate line token round-trips', () => {
    const route = reflectedProjectRoute({ projectId: 'p1', conversationId: 'c1', fileName: null }, null, '?line=%40Mei%2Fmain');
    expect(buildPath(route)).toBe('/projects/p1/conversations/c1?line=%40Mei%2Fmain');
  });

  it('adds nothing when no version or line is pinned', () => {
    const route = reflectedProjectRoute({ projectId: 'p1', conversationId: 'c1', fileName: null }, null, '?foo=1');
    expect(buildPath(route)).toBe('/projects/p1/conversations/c1');
  });
});
