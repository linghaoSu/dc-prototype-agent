import { describe, expect, it } from 'vitest';
import {
  buildProjectMemoryPromptContext,
  extractFeedbackLearningRule,
} from '../../src/workbench/components/feedback-learning';
import { parseQuestionFormMessage } from '../../src/workbench/components/question-form';
import type { MemoryEntry } from '../../src/workbench/types';

describe('v0.2.2 question-form and silent project feedback learning', () => {
  it('parses bare JSON question-form payloads embedded in assistant replies', () => {
    const raw =
      '当前任务限定只能编辑需求文档。\n{ "questions": [ { "id": "delivery_scope", "label": "本次交付范围", "type": "radio", "default": "prototype", "options": [ {"label": "允许更新五个原型页面", "value": "prototype"}, {"label": "仅在对话中梳理差异", "value": "discussion"} ], "required": true } ] }';
    const parsed = parseQuestionFormMessage(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.beforeText).toBe('当前任务限定只能编辑需求文档。');
    expect(parsed?.questions).toHaveLength(1);
    expect(parsed?.questions[0]?.id).toBe('delivery_scope');
    expect(parsed?.questions[0]?.options).toHaveLength(2);
    expect(parsed?.questions[0]?.defaultValue).toBe('prototype');
  });

  it('extracts feedback learning rules silently from correction/omission messages', () => {
    expect(extractFeedbackLearningRule('你好')).toBeNull();
    const rule = extractFeedbackLearningRule('右侧高亮标记不要常驻，悬浮时高亮即可');
    expect(rule).not.toBeNull();
    expect(rule?.title).toContain('右侧高亮标记不要常驻');
  });

  it('excludes disabled memories when building project-global prompt context', () => {
    const memories: MemoryEntry[] = [
      {
        id: 'm1',
        projectId: 'p1',
        title: { zh: '右侧高亮不要常驻', en: 'No sticky highlight' },
        description: { zh: '悬浮高亮、点击跳转', en: 'Hover highlight only' },
        source: 'implicit_chat',
        updatedAt: '2026-12-10',
      },
      {
        id: 'm2',
        projectId: 'p1',
        title: { zh: '不要用原生 select', en: 'No native select' },
        description: { zh: '统一使用 WorkbenchDropdown', en: 'Use WorkbenchDropdown' },
        source: 'manual',
        updatedAt: '2026-12-10',
      },
    ];
    const prompt = buildProjectMemoryPromptContext(memories, ['m2'], 'zh');
    expect(prompt).toContain('右侧高亮不要常驻');
    expect(prompt).not.toContain('不要用原生 select');
  });
});
