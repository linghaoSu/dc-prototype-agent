import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_ONLY_REQUEST_LINE,
  attachmentOnlyRequestText,
  isAttachmentOnlyRequest,
  lastUserTurnBody,
  odNextFallbackFamily,
  withAttachmentOnlyUserTurn,
} from '../../src/prompts/attachment-only-request.js';

describe('attachmentOnlyRequestText (#29)', () => {
  it('keeps the user words whenever there are any', () => {
    expect(attachmentOnlyRequestText({ text: ' make it blue ', imageCount: 2, attachmentCount: 0 })).toBe(' make it blue ');
  });

  it('puts the neutral line where the words would go on an attachment-only turn', () => {
    for (const input of [
      { text: '', imageCount: 1, attachmentCount: 0 },
      { text: '   ', imageCount: 0, attachmentCount: 1 },
      { text: undefined, imageCount: 0, attachmentCount: 0, commentCount: 1 },
    ]) {
      expect(isAttachmentOnlyRequest(input)).toBe(true);
      expect(attachmentOnlyRequestText(input)).toBe(ATTACHMENT_ONLY_REQUEST_LINE);
    }
  });

  it('leaves a genuinely empty turn empty — that stays the caller’s validation', () => {
    expect(isAttachmentOnlyRequest({ text: '', imageCount: 0, attachmentCount: 0 })).toBe(false);
    expect(attachmentOnlyRequestText({ text: '  ', imageCount: 0, attachmentCount: 0 })).toBe('  ');
  });

  it('states a fact and gives no task of its own', () => {
    expect(ATTACHMENT_ONLY_REQUEST_LINE).not.toMatch(/\b(design|build|generate|prototype|deck)\b/i);
  });
});

describe('withAttachmentOnlyUserTurn (#29, classic create path)', () => {
  const ONE_IMAGE = { imageCount: 1, attachmentCount: 0 };

  it('reads the last `## user` section of a rendered transcript', () => {
    expect(lastUserTurnBody('## user\nhello\n\n## assistant\nhi\n\n## user\n')).toBe('');
    expect(lastUserTurnBody('## user\nmake it blue')).toBe('make it blue');
    expect(lastUserTurnBody('## user\nhello\n\n## assistant\nhi')).toBeNull();
    expect(lastUserTurnBody(undefined)).toBeNull();
  });

  it('fills an empty last user turn with the line, keeping everything before it', () => {
    const transcript = '## user\nfirst ask\n\n## assistant\ndone\n\n## user\n';
    expect(withAttachmentOnlyUserTurn(transcript, ONE_IMAGE)).toBe(`${transcript}${ATTACHMENT_ONLY_REQUEST_LINE}`);
    expect(withAttachmentOnlyUserTurn('## user\n', ONE_IMAGE)).toBe(`## user\n${ATTACHMENT_ONLY_REQUEST_LINE}`);
  });

  it('leaves a turn with words, a turn with nothing attached, and a transcript ending in an assistant turn untouched', () => {
    expect(withAttachmentOnlyUserTurn('## user\nmake it blue', ONE_IMAGE)).toBe('## user\nmake it blue');
    expect(withAttachmentOnlyUserTurn('## user\n', { imageCount: 0, attachmentCount: 0 })).toBe('## user\n');
    expect(withAttachmentOnlyUserTurn('## user\nx\n\n## assistant\ny', ONE_IMAGE)).toBe('## user\nx\n\n## assistant\ny');
  });
});

describe('odNextFallbackFamily (#29)', () => {
  it('is null for reasons that are not a fallback', () => {
    for (const code of [
      'od_next_rollout_eligible', 'od_next_rollout_off', 'od_next_rollout_content_disabled',
      'od_next_rollout_behavior_disabled', 'od_next_rollout_explicit_user_authority', 'od_next_rollout_not_applicable',
    ]) expect(odNextFallbackFamily(code), code).toBeNull();
  });

  it.each([
    ['od_next_rollout_agent_ineligible', 'agent'],
    ['od_next_rollout_bundled_identity_required', 'agent'],
    ['od_next_rollout_task_bucket_ineligible', 'agent'],
    ['od_next_rollout_x1_capability_fixture_unverified', 'capability'],
    ['od_next_rollout_x2_active_unapproved', 'capability'],
    ['od_next_rollout_capability_snapshot_missing', 'capability'],
    ['od_next_rollout_assignment_excluded', 'rollout'],
    ['od_next_rollout_prestart_preparation_failed', 'preparation'],
    ['od_next_rollout_something_future', 'other'],
  ])('%s → %s', (code, family) => {
    expect(odNextFallbackFamily(code)).toBe(family);
  });
});
