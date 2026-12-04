import { describe, expect, it } from 'vitest';
import { normalizeProjectDocumentDelivery } from '../src/runtime/project-document-delivery.js';
const good = { runId: 'run', projectId: 'project', conversationId: 'conversation', status: 'delivered', issues: [] };
describe('project document delivery wire contract', () => {
  it('accepts a terminal verdict without altering the physical Run contract', () => {
    expect(normalizeProjectDocumentDelivery(good)).toEqual(good);
    expect(normalizeProjectDocumentDelivery({ ...good, projectId: '-project.v2' })?.projectId).toBe('-project.v2');
    expect(normalizeProjectDocumentDelivery({ ...good, status: 'incomplete', issues: ['missing_summary'] })).toMatchObject({ status: 'incomplete' });
  });
  it.each([{ status: 'queued' }, { issues: ['missing_summary'] }, { status: 'incomplete' }, { issues: ['unknown'] },
    { runId: '../run' }, { conversationId: null }, { status: 'incomplete', issues: ['missing_summary', 'missing_summary'] }])('rejects a malformed or contradictory result: %j', change => {
    expect(normalizeProjectDocumentDelivery({ ...good, ...change })).toBeNull();
  });
});

describe('project document delivery — requirement spec verdicts (H4)', () => {
  it('accepts partial with per-section outcomes and the written files', () => {
    const partial = { ...good, status: 'partial', issues: ['section_rejected', 'dangling_element_ref'],
      sections: [{ id: 'screen.order-list.fields', outcome: 'rejected', issue: 'dangling_element_ref' }, { id: 'screen.order-list.rules', outcome: 'replaced' }],
      written: ['docs/project.spec.json', 'docs/project.spec.html'] };
    expect(normalizeProjectDocumentDelivery(partial)).toEqual(partial);
    expect(normalizeProjectDocumentDelivery({ ...good, status: 'incomplete', issues: ['missing_draft'] })).toMatchObject({ issues: ['missing_draft'] });
  });
  it('rejects a contradictory verdict but only clips oversized or odd detail (the card must not vanish)', () => {
    const base = { ...good, status: 'partial', issues: ['section_rejected'] };
    expect(normalizeProjectDocumentDelivery({ ...base, issues: [] })).toBeNull();
    expect(normalizeProjectDocumentDelivery({ ...base, sections: [{ id: 'Bad Id', outcome: 'replaced' }, { id: 'screen.x.fields', outcome: 'exploded' }, { id: 'screen.x.rules', outcome: 'rejected', issue: 'x'.repeat(100) }] }))
      .toMatchObject({ status: 'partial', sections: [{ id: 'screen.x.rules', outcome: 'rejected', issue: 'x'.repeat(64) }] });
    expect(normalizeProjectDocumentDelivery({ ...base, sections: 'none' })).toMatchObject({ status: 'partial' });
    expect(normalizeProjectDocumentDelivery({ ...base, written: ['', 'docs/project.spec.json'] })).toMatchObject({ written: ['docs/project.spec.json'] });
    const many = Array.from({ length: 600 }, (_, i) => ({ id: `screen.s${i}.fields`, outcome: 'replaced' }));
    expect(normalizeProjectDocumentDelivery({ ...base, sections: many })!.sections).toHaveLength(520);
  });
});
