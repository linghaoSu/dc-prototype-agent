// Review-annotation counts per page, for the outline's chips.
//
// The counts are the requester's own `GET /api/projects/:id/annotations/summary`
// answer — the comment routes hand the outline route that exact reader
// (`annotationSummaryReader`: same workspace resolution, ref filter and
// anchor-conversation exclusion) — keyed by file. No status rule lives here.

import type { AnnotationPageCounts, AnnotationSummaryResponse } from '@open-design/contracts';

export function annotationCountsByFile(summary: AnnotationSummaryResponse | null): Map<string, Omit<AnnotationPageCounts, 'filePath'>> {
  return new Map((summary?.pages ?? []).map(({ filePath, ...counts }) => [filePath, counts]));
}
