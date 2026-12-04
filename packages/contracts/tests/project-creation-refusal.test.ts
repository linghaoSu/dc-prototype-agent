import { describe, expect, it } from 'vitest';

import { projectCreationRefusal } from '../src/api/workspace-settings.js';

describe('projectCreationRefusal — why a member cannot create in a team (S3.1)', () => {
  it('follows the group project_creation_level, not a fixed Maintainer floor', () => {
    expect(projectCreationRefusal({ accessLevel: 30, projectCreationLevel: 'developer' })).toBeNull();
    expect(projectCreationRefusal({ accessLevel: 30, projectCreationLevel: 'maintainer' })).toEqual({ code: 'PROJECT_CREATION_ROLE_REQUIRED', requiredAccessLevel: 40 });
    expect(projectCreationRefusal({ accessLevel: 40, projectCreationLevel: 'owner' })).toEqual({ code: 'PROJECT_CREATION_ROLE_REQUIRED', requiredAccessLevel: 50 });
    expect(projectCreationRefusal({ accessLevel: 50, projectCreationLevel: 'noone' })).toEqual({ code: 'PROJECT_CREATION_DISABLED' });
  });

  it('an unknown level reads as GitLab default (Maintainer)', () => {
    expect(projectCreationRefusal({ accessLevel: 30, projectCreationLevel: null })).toEqual({ code: 'PROJECT_CREATION_ROLE_REQUIRED', requiredAccessLevel: 40 });
    expect(projectCreationRefusal({ accessLevel: 40 })).toBeNull();
  });
});
