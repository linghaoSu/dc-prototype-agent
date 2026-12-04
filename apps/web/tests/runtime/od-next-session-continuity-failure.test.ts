// 2026-11-04 incident: an OD Next continuation that cannot continue the task's
// locked native session is blocked (no cold re-seeding). The run fails with
// `OD_NEXT_SESSION_CONTINUITY_LOST`; the card must say what happened and what to
// do — not the generic "任务未能完成 / 请重试".
import { describe, expect, it } from 'vitest';
import { en } from '../../src/i18n/locales/en';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import { resolveRunFailureUi } from '../../src/runtime/run-failure-ui';

describe('OD_NEXT_SESSION_CONTINUITY_LOST failure card', () => {
  it('has its own title and message, with retry as the action', () => {
    const ui = resolveRunFailureUi('OD_NEXT_SESSION_CONTINUITY_LOST', null, 'codex', 'OD Next continuation requires the locked native session; cold re-seeding is forbidden.');
    expect(ui.titleKey).toBe('chat.runError.title.sessionContinuityLost');
    expect(ui.messageKey).toBe('chat.runError.sessionContinuityLostMessage');
    expect(ui.primaryAction).toBe('retry');
    expect(zhCN['chat.runError.title.sessionContinuityLost']).not.toBe(zhCN['chat.runError.title.generic']);
    expect(zhCN['chat.runError.sessionContinuityLostMessage']).toContain('新开');
    expect(en['chat.runError.sessionContinuityLostMessage']).toMatch(/new conversation/u);
  });
});
