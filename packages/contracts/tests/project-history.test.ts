import { describe, expect, it } from 'vitest';

import {
  API_ERROR_CODES,
  exampleProjectHistoryResponse,
  exampleProjectVersionSummary,
  isProjectVersionId,
  type ChatSseEndPayload,
  type ProjectHistoryChangedSsePayload,
  type ProjectHistoryResponse,
} from '../src/index';

describe('project history contracts (F13e)', () => {
  it('registers every history error code', () => {
    for (const code of [
      'HISTORY_UNAVAILABLE',
      'HISTORY_DISABLED_FOR_PROJECT',
      'HISTORY_REPO_READ_ONLY',
      'HISTORY_REPO_UNREADABLE',
      'HISTORY_INVALID_VERSION_ID',
      'HISTORY_VERSION_NOT_FOUND',
      'HISTORY_FILE_NOT_IN_VERSION',
      'HISTORY_ENTRY_NOT_A_FILE',
      'HISTORY_BLOB_TOO_LARGE',
      'HISTORY_PROJECT_BUSY',
      'HISTORY_CONFLICT',
      'HISTORY_NOTHING_TO_RESTORE',
      'HISTORY_REF_MOVED',
      'HISTORY_RESTORE_TOO_LARGE',
    ]) {
      expect(API_ERROR_CODES).toContain(code);
    }
  });

  it('ships a DTO fixture that round-trips through JSON', () => {
    const parsed = JSON.parse(JSON.stringify(exampleProjectHistoryResponse)) as ProjectHistoryResponse;
    expect(parsed.available).toBe(true);
    expect(parsed.versions[0]).toEqual(exampleProjectVersionSummary);
    expect(parsed.current).toBe(exampleProjectVersionSummary.versionId);
    expect(isProjectVersionId(parsed.current)).toBe(true);
  });

  it('only accepts full opaque version ids', () => {
    expect(isProjectVersionId('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(isProjectVersionId('0123456789abcdef0123456789abcdef0123456')).toBe(false);
    expect(isProjectVersionId('HEAD')).toBe(false);
    expect(isProjectVersionId('main')).toBe(false);
    expect(isProjectVersionId('@{1}')).toBe(false);
    expect(isProjectVersionId('--output=/tmp/x')).toBe(false);
  });

  it('carries history-changed on the project stream and versionId on the terminal frame', () => {
    const changed: ProjectHistoryChangedSsePayload = {
      type: 'history-changed',
      projectId: 'p1',
      versionId: exampleProjectVersionSummary.versionId,
      kind: 'run',
    };
    expect(changed.type).toBe('history-changed');
    const end: ChatSseEndPayload = { code: 0, status: 'succeeded', versionId: exampleProjectVersionSummary.versionId };
    expect(end.versionId).toBe(exampleProjectVersionSummary.versionId);
  });
});
