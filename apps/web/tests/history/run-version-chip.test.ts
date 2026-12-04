// W6 (pure half) — chip visibility for an assistant message's recorded version.

import { describe, expect, it } from 'vitest';

import { runVersionChipState } from '../../src/runtime/chat/run-version-chip';

const V = 'b'.repeat(40);

describe('run version chip (W6)', () => {
  it('shows only for succeeded assistant messages with a valid version id and available history', () => {
    expect(runVersionChipState({ role: 'assistant', historyVersionId: V, runStatus: 'succeeded', historyAvailable: true })).toEqual({ visible: true, versionId: V, active: false });
    expect(runVersionChipState({ role: 'assistant', historyVersionId: V, runStatus: 'succeeded', historyAvailable: true, viewingVersionId: V })).toEqual({ visible: true, versionId: V, active: true });
    expect(runVersionChipState({ role: 'user', historyVersionId: V, historyAvailable: true })).toEqual({ visible: false });
    expect(runVersionChipState({ role: 'assistant', historyVersionId: 'HEAD', historyAvailable: true })).toEqual({ visible: false });
    expect(runVersionChipState({ role: 'assistant', historyVersionId: V, runStatus: 'failed', historyAvailable: true })).toEqual({ visible: false });
    expect(runVersionChipState({ role: 'assistant', historyVersionId: V, historyAvailable: false })).toEqual({ visible: false });
  });
});
