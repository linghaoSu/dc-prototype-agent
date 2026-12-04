// A GitLab group's `project_creation_level` decides who may create a project
// in it — not a fixed Maintainer floor. Home "Save to", the New project panel,
// `od project create --gitlab-group` and the daemon scaffold all ask this one rule.

import { describe, expect, it } from 'vitest';

import {
  canCreateProjectInGroup,
  normalizeGitLabProjectCreationLevel,
  projectCreationMinAccessLevel,
} from '../../src/api/workspace-settings.js';

describe('GitLab project creation level', () => {
  it('maps each GitLab level to the minimum access level that may create', () => {
    expect(projectCreationMinAccessLevel('developer')).toBe(30);
    expect(projectCreationMinAccessLevel('maintainer')).toBe(40);
    expect(projectCreationMinAccessLevel('owner')).toBe(50);
    expect(projectCreationMinAccessLevel('noone')).toBeNull();
    expect(projectCreationMinAccessLevel('administrator')).toBeNull();
    // Unknown (an older hub, or GitLab omitted it): GitLab's default, Maintainer.
    expect(projectCreationMinAccessLevel(null)).toBe(40);
    expect(projectCreationMinAccessLevel(undefined)).toBe(40);
  });

  it('a Developer can create in a developer-level group, not in a maintainer-level one', () => {
    expect(canCreateProjectInGroup({ accessLevel: 30, projectCreationLevel: 'developer' })).toBe(true);
    expect(canCreateProjectInGroup({ accessLevel: 30, projectCreationLevel: 'maintainer' })).toBe(false);
    expect(canCreateProjectInGroup({ accessLevel: 30, projectCreationLevel: null })).toBe(false);
    expect(canCreateProjectInGroup({ accessLevel: 40, projectCreationLevel: 'owner' })).toBe(false);
    expect(canCreateProjectInGroup({ accessLevel: 50, projectCreationLevel: 'owner' })).toBe(true);
    expect(canCreateProjectInGroup({ accessLevel: 50, projectCreationLevel: 'noone' })).toBe(false);
  });

  it('normalizes the wire value', () => {
    expect(normalizeGitLabProjectCreationLevel('developer')).toBe('developer');
    expect(normalizeGitLabProjectCreationLevel('Developer')).toBeNull();
    expect(normalizeGitLabProjectCreationLevel(30)).toBeNull();
    expect(normalizeGitLabProjectCreationLevel(undefined)).toBeNull();
  });
});
