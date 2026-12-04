// Presence heartbeats/list/leave retain a bounded deadline on native HTTP.

import { describe, expect, it, vi } from 'vitest';

const { runNativeHubCommandMock } = vi.hoisted(() => ({
  runNativeHubCommandMock: vi.fn(),
}));

vi.mock('../src/integrations/native-hub-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/integrations/native-hub-command.js')>()),
  runNativeHubCommand: runNativeHubCommandMock,
}));

import { createNativeHubCollabClient } from '../src/collab/native-hub-collab-client.js';

describe('native Hub presence request timeout', () => {
  it('bounds every presence request with a positive timeoutMs', async () => {
    runNativeHubCommandMock.mockReset();
    runNativeHubCommandMock.mockResolvedValue('{"viewers":[]}');
    const client = createNativeHubCollabClient();

    await client.heartbeatPresence('p1', { member: { memberId: 'm1' } }, 'w1');
    await client.listPresence('p1', 'w1');
    await client.leavePresence('p1', { memberId: 'm1' }, 'w1');

    expect(runNativeHubCommandMock).toHaveBeenCalledTimes(3);
    for (const [domain, args, workspaceId, , options] of runNativeHubCommandMock.mock.calls) {
      expect(domain).toBe('collab');
      expect(args[0]).toBe('presence');
      expect(workspaceId).toBe('w1');
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.timeoutMs).toBeLessThanOrEqual(30_000);
    }
  });
});
