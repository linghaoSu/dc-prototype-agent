import { describe, expect, it } from 'vitest';

import { inferLegacyManifest, validateArtifactManifestInput } from '../../src/artifacts/manifest.js';

function validBase() {
  return {
    kind: 'html',
    renderer: 'html',
    title: 'Test',
    exports: ['html'],
  };
}

describe('validateArtifactManifestInput', () => {
  it('rejects empty exports', () => {
    const res = validateArtifactManifestInput({ ...validBase(), exports: [] }, 'index.html');
    expect(res.ok).toBe(false);
  });

  it('rejects invalid kind and renderer and export', () => {
    expect(
      validateArtifactManifestInput(
        { ...validBase(), kind: 'evil-kind', renderer: 'html', exports: ['html'] },
        'index.html',
      ).ok,
    ).toBe(false);
    expect(
      validateArtifactManifestInput(
        { ...validBase(), kind: 'html', renderer: 'evil-renderer', exports: ['html'] },
        'index.html',
      ).ok,
    ).toBe(false);
    expect(
      validateArtifactManifestInput(
        { ...validBase(), kind: 'html', renderer: 'html', exports: ['exe'] },
        'index.html',
      ).ok,
    ).toBe(false);
  });

  it('rejects traversal in supportingFiles', () => {
    const res = validateArtifactManifestInput(
      { ...validBase(), supportingFiles: ['../secret.txt'] },
      'index.html',
    );
    expect(res.ok).toBe(false);
  });

  it('defaults status to complete when missing', () => {
    const res = validateArtifactManifestInput(validBase(), 'index.html');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value?.status).toBe('complete');
  });

  it('preserves valid status values', () => {
    const res = validateArtifactManifestInput({ ...validBase(), status: 'streaming' }, 'index.html');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value?.status).toBe('streaming');
  });

  it('preserves an existing updatedAt timestamp when requested', () => {
    const res = validateArtifactManifestInput(
      { ...validBase(), updatedAt: '2026-05-01T00:00:00.000Z' },
      'index.html',
      { preserveUpdatedAt: true },
    );

    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value?.updatedAt).toBe('2026-05-01T00:00:00.000Z');
  });

  it('stamps updatedAt at validation time by default', () => {
    const res = validateArtifactManifestInput(
      { ...validBase(), updatedAt: '2026-05-01T00:00:00.000Z' },
      'index.html',
    );

    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value?.updatedAt).not.toBe('2026-05-01T00:00:00.000Z');
  });
});

describe('inferLegacyManifest', () => {
  it('infers markdown manifest for .md files', () => {
    const out = inferLegacyManifest('README.md');
    expect(out?.kind).toBe('markdown-document');
    expect(out?.renderer).toBe('markdown');
    expect(out?.status).toBe('complete');
    expect(out?.exports).toEqual(['md', 'html', 'pdf', 'zip']);
  });

  it('infers svg manifest for .svg files', () => {
    const out = inferLegacyManifest('logo.svg');
    expect(out?.kind).toBe('svg');
    expect(out?.renderer).toBe('svg');
    expect(out?.status).toBe('complete');
    expect(out?.exports).toEqual(['svg', 'zip']);
  });
});


describe('renderer semantic fallback uses structured real HTML head markers', () => {
  const markers = '<meta name="generator" content="archify 3.0.1"><meta name="archify-reader-contract" content="declared-wide-v1">';
  it('recognizes a diagram anywhere and keeps its HTML renderer even when the filename looks like a deck', () => {
    const manifest = inferLegacyManifest('reports/pitch-workflow.html', '<!doctype html><html><head>' + markers + '</head><body><svg/></body></html>');
    expect(manifest).toMatchObject({ kind: 'diagram', renderer: 'html', metadata: { generator: 'archify', inferred: true } });
  });
  it.each([
    '<head><title>Diagram</title></head>',
    '<head><meta name="generator" content="archify 3.0.1"></head>',
    '<head><meta name="archify-reader-contract" content="declared-wide-v1"></head>',
    '<head><!--' + markers + '--></head>',
    '<head><script>const value = `' + markers + '`;</script></head>',
  ])('does not classify naming or isolated/comment/script markers as a diagram', html => {
    expect(inferLegacyManifest('docs/diagrams/real-prototype.html', '<!doctype html><html>' + html + '<body><button>Save</button></body></html>')?.kind).toBe('html');
  });
});

describe('existing business specification fallback', () => {
  const snapshot = '<figure data-od-snapshot="editor" data-src="../pages/editor.html" data-state="editing" data-viewport="960x640"></figure>';
  it('recognizes the official per-page specification output without a sidecar or snapshot', () => {
    expect(inferLegacyManifest('docs/jenkinsfile-editor.spec.html', '<html><body><h1>Jenkinsfile editor requirements</h1></body></html>'))
      .toMatchObject({ kind: 'html', renderer: 'html', sourceSkillId: 'prototype-spec-doc', metadata: { inferred: true } });
    expect(inferLegacyManifest('ordinary.spec.html', '<html><body><button>Run</button></body></html>')?.sourceSkillId).toBeUndefined();
  });
  it('recognizes actual valid snapshot elements in a differently named document', () => {
    expect(inferLegacyManifest('notes/editor-business.html', '<html><body>' + snapshot + '</body></html>'))
      .toMatchObject({ kind: 'html', renderer: 'html', sourceSkillId: 'prototype-spec-doc' });
  });
  it.each([
    '<!--' + snapshot + '-->',
    '<script>const example = ' + JSON.stringify(snapshot) + ';</script>',
    '<template>' + snapshot + '</template>',
    '<figure data-od-snapshot="invalid id" data-src="../pages/editor.html"></figure>',
    '<figure data-od-snapshot="escape" data-src="../../secret.html"></figure>',
  ])('does not promote inert examples or invalid references into business documents', example => {
    expect(inferLegacyManifest('docs/ordinary.html', '<html><body>' + example + '</body></html>')?.sourceSkillId).toBeUndefined();
  });
  it('keeps renderer-owned Archify semantics ahead of the official specification filename', () => {
    const head = '<meta name="generator" content="archify 3.0.1"><meta name="archify-reader-contract" content="declared-wide-v1">';
    const manifest = inferLegacyManifest('docs/branch.spec.html', '<html><head>' + head + '</head><body><svg/></body></html>');
    expect(manifest?.kind).toBe('diagram'); expect(manifest?.sourceSkillId).toBeUndefined();
    expect(inferLegacyManifest('docs/editor-slides.html', '<html><body><h1>Slides</h1></body></html>')?.kind).toBe('deck');
  });
});
