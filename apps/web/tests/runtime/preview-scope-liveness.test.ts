import { describe, expect, it } from 'vitest';

import { PREVIEW_SCOPE_RECOVERY_MIN_INTERVAL_MS, previewScopeRenewalFailure, resourceFailedUnderPreviewScope } from '../../src/runtime/preview-scope-liveness';

const SCOPE = 'http://localhost:3000/api/projects/p-1/preview/scope-abc/pages/';

describe('resourceFailedUnderPreviewScope', () => {
  it('matches a failed resource requested through the same scope, at any depth', () => {
    expect(resourceFailedUnderPreviewScope('http://localhost:3000/api/projects/p-1/preview/scope-abc/shared/data.js', SCOPE, 'p-1')).toBe(true);
    expect(resourceFailedUnderPreviewScope('http://localhost:3000/api/projects/p-1/preview/scope-abc/vendor/dce/interactions.css', SCOPE, 'p-1')).toBe(true);
  });

  it('ignores failures that say nothing about this scope', () => {
    expect(resourceFailedUnderPreviewScope('http://localhost:3000/api/projects/p-1/preview/other-scope/shared/data.js', SCOPE, 'p-1')).toBe(false);
    expect(resourceFailedUnderPreviewScope('http://localhost:3000/api/projects/p-2/preview/scope-abc/a.css', SCOPE, 'p-1')).toBe(false);
    expect(resourceFailedUnderPreviewScope('http://localhost:3000/api/projects/p-1/raw/shared/data.js', SCOPE, 'p-1')).toBe(false);
    expect(resourceFailedUnderPreviewScope('https://cdn.example.test/lib.js', SCOPE, 'p-1')).toBe(false);
    expect(resourceFailedUnderPreviewScope(undefined, SCOPE, 'p-1')).toBe(false);
    expect(resourceFailedUnderPreviewScope('http://localhost:3000/api/projects/p-1/preview/scope-abc/x.css', 'http://localhost:3000/api/projects/p-1/raw/', 'p-1')).toBe(false);
  });
});

// #68/#72: one reading of a failed renewal for project and design-system previews.
describe('previewScopeRenewalFailure', () => {
  it('only a 404 reads as a lost scope; everything else is a refusal', () => {
    expect(previewScopeRenewalFailure(404)).toBeNull();
    for (const status of [400, 401, 403, 500, 503, null]) expect(previewScopeRenewalFailure(status)).toBe('refused');
    expect(PREVIEW_SCOPE_RECOVERY_MIN_INTERVAL_MS).toBe(30_000);
  });
});

