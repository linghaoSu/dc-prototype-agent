import { describe, expect, it } from 'vitest';

import {
  ProjectMetadataAuthorityError,
  protectDaemonOwnedProjectMetadata,
} from '../../src/services/project-metadata-authority.js';

describe('generic project metadata authority', () => {
  const gitlab = { provider: 'gitlab', projectId: 17, pathWithNamespace: 'group/project' };
  const gitlabConnect = { provider: 'gitlab', scaffoldedBy: 'u1', workspaceId: 'g100' };

  it('re-stamps connected and pending authority when a whole metadata object omits them', () => {
    expect(protectDaemonOwnedProjectMetadata(
      { kind: 'prototype', gitlab, gitlabConnect },
      { kind: 'prototype', linkedDirs: [] },
    )).toEqual({ kind: 'prototype', linkedDirs: [], gitlab, gitlabConnect });
  });

  it('refuses null, replacement, deletion and client-created daemon authority', () => {
    for (const incoming of [
      null,
      { kind: 'prototype', gitlab: null },
      { kind: 'prototype', gitlab: { ...gitlab, projectId: 18 } },
      { kind: 'prototype', gitlabConnect: null },
    ]) {
      expect(() => protectDaemonOwnedProjectMetadata(
        { kind: 'prototype', gitlab, gitlabConnect },
        incoming,
      )).toThrow(ProjectMetadataAuthorityError);
    }
    expect(() => protectDaemonOwnedProjectMetadata(
      { kind: 'prototype' },
      { kind: 'prototype', gitlab },
    )).toThrow(ProjectMetadataAuthorityError);
  });

  it('accepts an exact echo while retaining the daemon copies', () => {
    expect(protectDaemonOwnedProjectMetadata(
      { kind: 'prototype', gitlab, gitlabConnect },
      { kind: 'prototype', gitlab: { ...gitlab }, gitlabConnect: { ...gitlabConnect } },
    )).toEqual({ kind: 'prototype', gitlab, gitlabConnect });
  });
});
