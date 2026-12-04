/**
 * A refused credential route names the i18n hint that says how to fix it.
 * The SSE `error` frame carries it in `error.details.hintKey`; the persisted
 * `status:error` event a reloaded conversation renders from must keep it, so
 * the web never re-derives the hint from the reason suffix.
 */
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_ROUTE_HINT_KEYS } from '@open-design/contracts';

import { runSseEventToPersistedAgentEvent } from '../../src/runtimes/chat-run-messages.js';

describe('persisted run failure carries the route hint key', () => {
  it('copies error.details.hintKey onto the status:error event', () => {
    const persisted = runSseEventToPersistedAgentEvent('error', {
      message: 'credential route refused: no_binding',
      error: {
        code: 'BLOCKED_CREDENTIAL_SCOPE:no_binding',
        message: 'credential route refused: no_binding',
        details: { code: 'BLOCKED_CREDENTIAL_SCOPE', reason: 'no_binding', hintKey: CREDENTIAL_ROUTE_HINT_KEYS.no_binding },
      },
    });
    expect(persisted).toMatchObject({ kind: 'status', label: 'error', code: 'BLOCKED_CREDENTIAL_SCOPE:no_binding', hintKey: 'credentialRoute.hint.noBinding' });
  });

  it('ignores a non-string hint and leaves other failures untouched', () => {
    const persisted = runSseEventToPersistedAgentEvent('error', { error: { code: 'AGENT_EXECUTION_FAILED', message: 'boom', details: { hintKey: 42 } } });
    expect(persisted).not.toHaveProperty('hintKey');
  });
});
