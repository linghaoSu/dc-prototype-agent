import { describe, expect, it } from 'vitest';

import {
  gitLabVisibilitySettingsUrl,
  shareLinkModel,
  shareableViewing,
} from '../../../src/runtime/gitlab/share-link';

const ORIGIN = 'https://loom.example';
const VERSION = 'a'.repeat(40);
const base = { projectId: 'p 1', fileName: 'pages/home page.html', origin: ORIGIN };

describe('shareLinkModel', () => {
  it('asks to connect GitLab when the project is not GitLab-backed', () => {
    expect(shareLinkModel({ ...base, gitlab: null })).toEqual({ kind: 'needs-gitlab' });
  });

  it('waits for the repository while GitLab visibility is still unknown', () => {
    expect(shareLinkModel({ ...base, gitlab: { visibility: null, webUrl: '' } })).toEqual({ kind: 'pending' });
  });

  it('links the project page for a public repository and needs no visibility pointer', () => {
    const model = shareLinkModel({
      ...base,
      gitlab: { visibility: 'public', webUrl: 'https://git.example/team/p', namespaceKind: 'group' },
    });
    expect(model).toEqual({
      kind: 'link',
      url: 'https://loom.example/projects/p%201/files/pages/home%20page.html',
      visibility: 'public',
      audience: 'anyone',
      internalRepoNote: false,
      pinnedVersion: false,
      changeVisibilityUrl: null,
    });
  });

  it('limits a private group repository to Group members and points at GitLab settings', () => {
    const model = shareLinkModel({
      ...base,
      gitlab: { visibility: 'private', webUrl: 'https://git.example/team/p/', namespaceKind: 'group' },
    });
    expect(model).toMatchObject({
      kind: 'link',
      audience: 'group',
      internalRepoNote: false,
      changeVisibilityUrl: 'https://git.example/team/p/edit#js-shared-permissions',
    });
  });

  it('says Internal opens the repository in GitLab but not this page', () => {
    const model = shareLinkModel({
      ...base,
      gitlab: { visibility: 'internal', webUrl: 'https://git.example/team/p', namespaceKind: 'group' },
    });
    expect(model).toMatchObject({ kind: 'link', audience: 'group', internalRepoNote: true });
  });

  it('names project members for a personal namespace', () => {
    const model = shareLinkModel({
      ...base,
      gitlab: { visibility: 'private', webUrl: 'https://git.example/me/p', namespaceKind: 'personal' },
    });
    expect(model).toMatchObject({ kind: 'link', audience: 'project-members' });
  });

  it('omits the visibility pointer when GitLab gave no web URL', () => {
    const model = shareLinkModel({ ...base, gitlab: { visibility: 'private', webUrl: '' } });
    expect(model).toMatchObject({ kind: 'link', changeVisibilityUrl: null });
  });

  it('carries a pinned team version into the link', () => {
    const model = shareLinkModel({
      ...base,
      gitlab: { visibility: 'private', webUrl: 'https://git.example/team/p' },
      search: `?version=${VERSION}&line=team`,
    });
    expect(model).toMatchObject({
      kind: 'link',
      pinnedVersion: true,
      url: `https://loom.example/projects/p%201/files/pages/home%20page.html?version=${VERSION}&line=team`,
    });
  });
});

describe('shareableViewing', () => {
  it('keeps the team line and named teammate lines', () => {
    expect(shareableViewing(`?version=${VERSION}&line=team`)).toEqual({ version: VERSION, line: 'team' });
    expect(shareableViewing('?line=%40ana%2Fhero')).toEqual({ line: '@ana/hero' });
  });

  it("drops the sharer's own line and own-history versions", () => {
    expect(shareableViewing(`?version=${VERSION}`)).toBeUndefined();
    expect(shareableViewing(`?version=${VERSION}&line=hero`)).toBeUndefined();
    expect(shareableViewing('')).toBeUndefined();
  });
});

describe('gitLabVisibilitySettingsUrl', () => {
  it('rejects non-http URLs', () => {
    expect(gitLabVisibilitySettingsUrl('javascript:alert(1)')).toBeNull();
    expect(gitLabVisibilitySettingsUrl('')).toBeNull();
  });
});
