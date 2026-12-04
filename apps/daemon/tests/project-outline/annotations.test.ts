// The outline's annotation chips are the requester's own `/annotations/summary`
// answer keyed by file — no counting of its own.

import { describe, expect, it } from 'vitest';
import { unresolvedAnnotationCount } from '@open-design/contracts';

import { annotationCountsByFile } from '../../src/services/project-outline/annotations.js';

describe('annotationCountsByFile', () => {
  it('keys the summary by file; no summary → no chips', () => {
    const counts = annotationCountsByFile({
      pages: [{ filePath: 'a.html', open: 2, sent: 1, needsReview: 1, failed: 0, resolved: 3, verified: 1 }],
      totals: { open: 2, sent: 1, needsReview: 1, failed: 0, resolved: 3, verified: 1 },
    });
    expect([...counts.keys()]).toEqual(['a.html']);
    expect(unresolvedAnnotationCount(counts.get('a.html')!)).toBe(4);
    expect(counts.get('a.html')!.needsReview).toBe(1);
    expect(annotationCountsByFile(null).size).toBe(0);
  });
});
