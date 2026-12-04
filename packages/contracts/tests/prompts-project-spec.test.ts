import { describe, expect, it } from 'vitest';

import {
  PROJECT_SPEC_DIRECTIVE_HEADING,
  PROJECT_SPEC_DRAFT_PATH,
  buildProjectSpecRequestPrompt,
  collectQuestionFormAnswers,
  extractProjectSpecDraftArtifact,
  legacyDocumentTextForPrompt,
  pageSkeletonForPrompt,
  renderProjectSpecDirective,
} from '../src/index.js';
import { APPROVE_NODE, APPROVE_PAGE, FLOW_FACTS, ORDER_NODE, ORDER_PAGE, ORDER_PAGE_HTML, buildFixtureSpec } from './fixtures/project-spec.js';

const spec = buildFixtureSpec();
const pages = [{ file: ORDER_PAGE, versionId: 'a'.repeat(40), fingerprint: 'fp', skeleton: pageSkeletonForPrompt(ORDER_PAGE_HTML) }];

describe('renderProjectSpecDirective', () => {
  it('names the draft path for a filesystem run and the artifact block for a text_artifact run', () => {
    const fs = renderProjectSpecDirective({ mode: 'full', executionProfile: 'filesystem' })!;
    expect(fs.startsWith(PROJECT_SPEC_DIRECTIVE_HEADING)).toBe(true);
    expect(fs).toContain(`Write the draft to \`${PROJECT_SPEC_DRAFT_PATH}\``);
    expect(fs).toContain('Full mode: `meta` is required');
    const text = renderProjectSpecDirective({ mode: 'sections', executionProfile: 'text_artifact', migrating: true })!;
    expect(text).toContain('<artifact identifier="od-spec-draft"');
    expect(text).toContain('Sections mode: output ONLY');
    expect(text).toContain('Migration:');
    expect(renderProjectSpecDirective(null)).toBeNull();
  });
});

describe('buildProjectSpecRequestPrompt', () => {
  it('sections mode carries the requested sections, read-only siblings, the screens, a Flow fragment and the skeletons', () => {
    const prompt = buildProjectSpecRequestPrompt({
      spec, flow: FLOW_FACTS, pages,
      request: { mode: 'sections', sectionIds: ['screen.order-list.fields'], baseFingerprint: spec.fingerprint,
        reason: [{ sectionId: 'screen.order-list.fields', reasons: [{ kind: 'element-missing', file: ORDER_PAGE, elementIds: ['approve-note-input'] }] }] },
    });
    expect(prompt).toContain(`"baseFingerprint": "${spec.fingerprint}"`);
    expect(prompt).toContain('Update ONLY these 1 section(s)');
    expect(prompt).toContain('elements no longer in `pages/order-list.html`: `approve-note-input`');
    expect(prompt).toContain('### screen.order-list.fields');
    expect(prompt).toContain('"id": "screen.order-list.fields"');
    expect(prompt).toContain('`screen.order-list.rules`: rule ids: r1');
    expect(prompt).not.toContain('"id": "screen.order-list.rules"');
    expect(prompt).toContain(`"id": "${ORDER_NODE}"`);
    expect(prompt).not.toContain(`"id": "${APPROVE_NODE}"`);
    expect(prompt).toContain(`### ${ORDER_PAGE}`);
    expect(prompt).toContain('data-od-id="approve-note-input"');
    expect(prompt).not.toContain('<style>');
    expect(prompt).toContain('containing only the requested sections');
    expect(prompt).not.toContain('project.flow-summary.json');
  });

  it('the whole Flow travels when the flow section is requested', () => {
    const prompt = buildProjectSpecRequestPrompt({ spec, flow: FLOW_FACTS, pages: [], request: { mode: 'sections', sectionIds: [spec.flow.id], baseFingerprint: spec.fingerprint } });
    expect(prompt).toContain(`"id": "${APPROVE_NODE}"`);
  });

  it('full mode carries the baseline spec, the whole Flow, reference documents, answers, the legacy document and the summary task', () => {
    const prompt = buildProjectSpecRequestPrompt({
      spec, flow: FLOW_FACTS, pages,
      request: { mode: 'full', baseFingerprint: spec.fingerprint },
      referenceDocuments: ['briefs/scope.md'],
      questionAnswers: [{ question: '驳回是否需要原因？', answer: '需要，且必填。', messageId: 'm9', questionId: 'q1' }],
      legacyDocument: { path: 'docs/project.spec.html', text: 'OLD DOC' },
    });
    expect(prompt).toContain('The current spec is the baseline');
    expect(prompt).toContain(`"id": "${APPROVE_NODE}"`);
    expect(prompt).toContain('- `briefs/scope.md`');
    expect(prompt).toContain('[q1] Q: 驳回是否需要原因？ — A: 需要，且必填。 (message m9)');
    expect(prompt).toContain('Previous document (`docs/project.spec.html`)');
    expect(prompt).toContain('OLD DOC');
    expect(prompt).toContain('project.flow-summary.json');
    expect(prompt).toContain('`"baseFingerprint": "' + spec.fingerprint + '"`');
    const first = buildProjectSpecRequestPrompt({ spec: null, flow: FLOW_FACTS, pages, request: { mode: 'full', baseFingerprint: null }, executionProfile: 'text_artifact' });
    expect(first).toContain('"baseFingerprint": null');
    expect(first).toContain('<artifact identifier="od-spec-draft"');
    expect(first).not.toContain('The current spec is the baseline');
  });

  it('is deterministic for the same input', () => {
    const input = { spec, flow: FLOW_FACTS, pages, request: { mode: 'full' as const, baseFingerprint: spec.fingerprint } };
    expect(buildProjectSpecRequestPrompt(input)).toBe(buildProjectSpecRequestPrompt(input));
  });
});

describe('draft artifact and question-form helpers', () => {
  it('extracts the draft JSON from the artifact block, fenced or not', () => {
    expect(extractProjectSpecDraftArtifact('text <artifact identifier="od-spec-draft" type="application/json" title="od-spec/draft.json">{"version":2}</artifact> tail')).toBe('{"version":2}');
    expect(extractProjectSpecDraftArtifact('<artifact identifier="od-spec-draft">\n```json\n{"a":1}\n```\n</artifact>')).toBe('{"a":1}');
    expect(extractProjectSpecDraftArtifact('<artifact identifier="other">{}</artifact>')).toBeNull();
  });

  it('pairs a question-form message with the user message after it, after the last merge', () => {
    const messages = [
      { id: 'a1', role: 'assistant', content: '<question-form data-spec-question="q1"><p>驳回是否需要原因？</p></question-form>' },
      { id: 'u1', role: 'user', content: '需要原因' },
      { id: 'a2', role: 'assistant', content: 'merged' },
      { id: 'a3', role: 'assistant', content: '<question-form><label>批量审批？</label></question-form>' },
      { id: 'u3', role: 'user', content: '  不需要  ' },
      { id: 'a4', role: 'assistant', content: '<question-form>unanswered</question-form>' },
    ];
    expect(collectQuestionFormAnswers(messages)).toEqual([
      { question: '驳回是否需要原因？', answer: '需要原因', messageId: 'u1', questionId: 'q1' },
      { question: '批量审批？', answer: '不需要', messageId: 'u3' },
    ]);
    expect(collectQuestionFormAnswers(messages, { afterMessageId: 'a2' })).toEqual([{ question: '批量审批？', answer: '不需要', messageId: 'u3' }]);
  });

  it('reduces a legacy document to its text, keeping snapshot ids and states', () => {
    const text = legacyDocumentTextForPrompt('<html><head><style>.a{}</style><script>x()</script></head><body><h1>T</h1><figure class="snap" data-od-snapshot="s1" data-src="../p.html" data-state="open" data-viewport="1440x900"><img src="x.png"><figcaption>c</figcaption></figure><div class="x">keep</div></body></html>');
    expect(text).toContain('<h1>T</h1>');
    expect(text).toContain('<figure data-od-snapshot="s1" data-state="open">');
    expect(text).not.toContain('.a{}');
    expect(text).not.toContain('x()');
    expect(text).not.toContain('<img');
    expect(text).not.toContain('class="x"');
    expect(text).toContain('keep');
  });
});
