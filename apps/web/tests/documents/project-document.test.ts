import { describe, expect, it } from 'vitest';
import { projectDocumentContextFiles, PROJECT_DOCUMENT_PATH } from '../../src/documents/project-document';

describe('project document context files', () => {
  it('discovers document context from actual metadata and exact output, never an HTML naming guess', () => {
    const base = { type: 'file' as const, size: 1, mtime: 1, kind: 'html' as const, mime: 'text/html' };
    expect(projectDocumentContextFiles([
      { ...base, name: PROJECT_DOCUMENT_PATH },
      { ...base, name: 'briefs/business.html', artifactManifest: { version: 1, kind: 'html', renderer: 'html',
        title: 'Business', entry: 'briefs/business.html', exports: ['html'], sourceSkillId: 'prototype-spec-doc' } },
      { ...base, name: 'ordinary.spec.html' },
      { ...base, name: 'folder.html', type: 'dir', kind: 'document' },
    ])).toEqual([PROJECT_DOCUMENT_PATH, 'briefs/business.html']);
  });
});
