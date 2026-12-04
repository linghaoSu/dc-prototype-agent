import type { ProjectMetadata } from '@open-design/contracts';
import { describe, expect, it } from 'vitest';

import {
  brandExtractionStatusIsObservable,
  designSystemExtractionInProgress,
} from '../../src/runtime/brand-enrichment';

// The live brand-extraction project: the one the daemon actually runs an
// extraction in, and the only one `useBrandReadyPrompt` polls status for.
const extractionProject: ProjectMetadata = {
  kind: 'brand',
  importedFrom: 'brand-extraction',
  brandId: 'brand-1',
  brandDesignSystemId: 'user:acme',
};

// A teammate opening the published, GitLab-backed `ds-<id>` project. It still
// carries the brand provenance keys, but `importedFrom` was rewritten to
// `design-system` and no extraction can ever run in it, so no status poll
// happens and the status stays null forever.
const publishedGitLabDesignSystem = {
  kind: 'design-system',
  importedFrom: 'design-system',
  entryFile: 'DESIGN.md',
  brandId: 'brand-1',
  brandDesignSystemId: 'user:acme',
  gitlab: { provider: 'gitlab', kind: 'design-system', projectId: 42 },
} as unknown as ProjectMetadata;

describe('designSystemExtractionInProgress', () => {
  it('is false for projects that are not programmatic brand extractions', () => {
    expect(designSystemExtractionInProgress({
      metadata: { kind: 'prototype' },
      status: null,
      ready: false,
    })).toBe(false);
  });

  it('reads as running while a real extraction is in flight (owner path unchanged)', () => {
    expect(designSystemExtractionInProgress({ metadata: extractionProject, status: 'extracting', ready: false })).toBe(true);
    expect(designSystemExtractionInProgress({ metadata: extractionProject, status: 'needs_input', ready: false })).toBe(true);
    // First poll still pending on the project the poller watches.
    expect(designSystemExtractionInProgress({ metadata: extractionProject, status: null, ready: false })).toBe(true);
  });

  it('reads as done once the extraction reaches a terminal state', () => {
    expect(designSystemExtractionInProgress({ metadata: extractionProject, status: 'ready', ready: false })).toBe(false);
    expect(designSystemExtractionInProgress({ metadata: extractionProject, status: 'failed', ready: false })).toBe(false);
    expect(designSystemExtractionInProgress({ metadata: extractionProject, status: null, ready: true })).toBe(false);
  });

  it('never reads as running over a published GitLab design system whose status is never polled', () => {
    expect(brandExtractionStatusIsObservable(publishedGitLabDesignSystem)).toBe(false);
    expect(designSystemExtractionInProgress({
      metadata: publishedGitLabDesignSystem,
      status: null,
      ready: false,
    })).toBe(false);
  });

  it('never reads as running over a reopened design-system workspace that lost its extraction origin', () => {
    const workspace = {
      kind: 'other',
      importedFrom: 'design-system',
      entryFile: 'DESIGN.md',
      brandDesignSystemId: 'user:acme',
    } as unknown as ProjectMetadata;
    expect(designSystemExtractionInProgress({ metadata: workspace, status: null, ready: false })).toBe(false);
  });
});

describe('brandExtractionStatusIsObservable', () => {
  it('matches exactly the projects whose brand status is polled', () => {
    expect(brandExtractionStatusIsObservable(extractionProject)).toBe(true);
    expect(brandExtractionStatusIsObservable({ kind: 'brand', importedFrom: 'brand-extraction' })).toBe(false);
    expect(brandExtractionStatusIsObservable(null)).toBe(false);
  });
});
