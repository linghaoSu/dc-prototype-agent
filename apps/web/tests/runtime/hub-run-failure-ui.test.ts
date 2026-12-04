import { afterEach, describe, expect, it } from 'vitest';

import {
  hubFailureBaseCode,
  hubFailureSecretName,
  resolveHubFailureUi,
  resolveRunFailureUi,
} from '../../src/runtime/run-failure-ui';

describe('F12b §7 hub failure rows', () => {
  it('HUB_UNAVAILABLE → retry, dismissable', () => {
    const ui = resolveRunFailureUi('HUB_UNAVAILABLE', null, 'claude');
    expect(ui.titleKey).toBe('chat.runError.title.hubUnavailable');
    expect(ui.messageKey).toBe('chat.runError.hubUnavailableMessage');
    expect(ui.primaryAction).toBe('retry');
  });

  it('#89 CREDENTIAL_LOGIN_IN_USE:<agent> → retry (transient), names the agent', () => {
    const ui = resolveRunFailureUi('CREDENTIAL_LOGIN_IN_USE:codex', null, 'codex');
    expect(ui.titleKey).toBe('chat.runError.title.credentialLoginInUse');
    expect(ui.messageKey).toBe('chat.runError.credentialLoginInUseMessage');
    expect(ui.primaryAction).toBe('retry');
    expect(ui.messageVars).toEqual({ name: 'codex' });
  });

  it('SECRET_MISSING:<name> → open account, secondary retry, carries the name', () => {
    const ui = resolveRunFailureUi('SECRET_MISSING:ANTHROPIC_API_KEY', null, 'claude');
    expect(ui.titleKey).toBe('chat.runError.title.secretMissing');
    expect(ui.messageKey).toBe('chat.runError.secretMissingMessage');
    expect(ui.primaryAction).toBe('open-account-settings');
    expect(ui.secondaryRetry).toBe(true);
    expect(ui.messageVars?.name).toBe('ANTHROPIC_API_KEY');
    expect(hubFailureBaseCode('SECRET_MISSING:ANTHROPIC_API_KEY')).toBe('SECRET_MISSING');
    expect(hubFailureSecretName('SECRET_MISSING:BYOK_API_KEY:acme')).toBe('BYOK_API_KEY:acme');
  });

  it('SECRET_INVALID:<name> → open account + retry', () => {
    const ui = resolveRunFailureUi('SECRET_INVALID:CODEX_API_KEY', null, 'codex');
    expect(ui.titleKey).toBe('chat.runError.title.secretInvalid');
    expect(ui.primaryAction).toBe('open-account-settings');
    expect(ui.secondaryRetry).toBe(true);
  });

  it('RUNTIME_KEY_* / RUN_ACTOR_REQUIRED → sign in again', () => {
    for (const code of ['RUNTIME_KEY_REJECTED', 'RUNTIME_KEY_REQUIRED', 'RUN_ACTOR_REQUIRED']) {
      const ui = resolveRunFailureUi(code, null, 'claude');
      expect(ui.titleKey).toBe('chat.runError.title.sessionRejected');
      expect(ui.primaryAction).toBe('sign-in-again');
      expect(ui.secondaryRetry).toBe(false);
    }
  });

  it('BYOK profile codes → open settings (execution)', () => {
    for (const code of ['BYOK_PROFILE_UNKNOWN', 'BYOK_CLIENT_KEY_REFUSED']) {
      const ui = resolveRunFailureUi(code, null, 'byok-opencode');
      expect(ui.titleKey).toBe('chat.runError.title.byokProfile');
      expect(ui.primaryAction).toBe('open-settings');
    }
  });

  it('isolation family', () => {
    expect(resolveRunFailureUi('ISOLATION_EXEC_LOST', null, 'claude')).toMatchObject({
      titleKey: 'chat.runError.title.isolationExecLost',
      primaryAction: 'retry',
      messageVars: { code: 'ISOLATION_EXEC_LOST' },
    });
    // F13c follow-up · run-time codes a user can act on get their own copy.
    const specific: Record<string, { titleKey: string; messageKey: string; primaryAction: string }> = {
      ISOLATION_PATH_UNMOUNTED: { titleKey: 'chat.runError.title.isolationPathUnmounted', messageKey: 'chat.runError.isolationPathUnmountedMessage', primaryAction: 'contact-support' },
      ISOLATION_AGENT_NOT_IN_IMAGE: { titleKey: 'chat.runError.title.isolationAgentNotInImage', messageKey: 'chat.runError.isolationAgentNotInImageMessage', primaryAction: 'open-settings' },
      ISOLATION_EXEC_FAILED: { titleKey: 'chat.runError.title.isolationExecFailed', messageKey: 'chat.runError.isolationExecFailedMessage', primaryAction: 'retry' },
      ISOLATION_UNSUPPORTED_SURFACE: { titleKey: 'chat.runError.title.isolationUnsupportedSurface', messageKey: 'chat.runError.isolationUnsupportedSurfaceMessage', primaryAction: 'contact-support' },
    };
    for (const [code, expected] of Object.entries(specific)) {
      const ui = resolveRunFailureUi(code, null, 'claude');
      expect(ui).toMatchObject({ ...expected, messageVars: { code } });
    }
    // Everything else in the family stays on the generic sandbox card.
    for (const code of ['ISOLATION_UNAVAILABLE', 'ISOLATION_SUBJECT_FAILED', 'ISOLATION_ACTOR_REQUIRED', 'ISOLATION_IMAGE_MISSING']) {
      const ui = resolveRunFailureUi(code, null, 'claude');
      expect(ui.titleKey).toBe('chat.runError.title.isolationUnavailable');
      expect(ui.messageKey).toBe('chat.error.isolationUnavailable');
      expect(ui.primaryAction).toBe('contact-support');
      expect(ui.messageVars?.code).toBe(code);
    }
    expect(resolveHubFailureUi('SOMETHING_ELSE')).toBeNull();
  });

});
