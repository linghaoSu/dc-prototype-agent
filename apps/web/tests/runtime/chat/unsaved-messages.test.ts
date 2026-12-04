import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '@open-design/contracts';

import { backfillUnsavedMessages, projectIsPreparing, unsavedMessagesToBackfill } from '../../../src/runtime/chat/unsaved-messages';
import { runCreateRetryDelayMs } from '../../../src/providers/daemon';

const msg = (id: string, saveFailed?: boolean): ChatMessage => ({ id, role: 'user', content: id, ...(saveFailed ? { saveFailed } : {}) });

describe('unsaved messages', () => {
  it('backfills unsaved messages in order, without the client-only flag, and stops at the first refusal', async () => {
    const history = [msg('a', true), msg('b'), msg('c', true), msg('d', true)];
    expect(unsavedMessagesToBackfill(history).map((m) => m.id)).toEqual(['a', 'c', 'd']);
    const sent: ChatMessage[] = [];
    const result = await backfillUnsavedMessages(unsavedMessagesToBackfill(history), async (m) => {
      sent.push(m);
      return m.id === 'c' ? { ok: false, status: 503, code: 'GITLAB_PROJECT_PREPARING' } : { ok: true, message: m };
    });
    expect(sent.map((m) => [m.id, m.saveFailed])).toEqual([['a', undefined], ['c', undefined]]);
    expect(result).toEqual({ saved: ['a'], unsaved: ['c', 'd'] });
  });

  it('only repository_preparing holds sends', () => {
    expect(projectIsPreparing('repository_preparing')).toBe(true);
    expect(projectIsPreparing('repository_not_ready')).toBe(false);
    expect(projectIsPreparing('not_member')).toBe(false);
    expect(projectIsPreparing(null)).toBe(false);
  });

  it('POST /api/runs waits out a project that is still being prepared, and nothing else', () => {
    const preparing = { code: 'GITLAB_PROJECT_PREPARING', retryable: true };
    expect(runCreateRetryDelayMs(503, preparing, 0)).toBe(3_000);
    expect(runCreateRetryDelayMs(503, preparing, 59)).toBe(3_000);
    expect(runCreateRetryDelayMs(503, preparing, 60)).toBeNull();
    expect(runCreateRetryDelayMs(403, { code: 'WORKSPACE_PROJECT_PERMISSION_DENIED' }, 0)).toBeNull();
    expect(runCreateRetryDelayMs(503, { code: 'GITLAB_UNAVAILABLE', retryable: true }, 0)).toBeNull();
    const outage = { code: 'WORKSPACE_AUTHORITY_UNAVAILABLE', retryable: true };
    expect([0, 1, 2, 3].map((attempt) => runCreateRetryDelayMs(503, outage, attempt))).toEqual([500, 1_000, 2_000, null]);
  });
});
