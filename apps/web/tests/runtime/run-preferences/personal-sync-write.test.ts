// A revision conflict on the Personal write retries once against the fresh
// hub document; a second conflict is a failed save, not a silent drop.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const account = vi.hoisted(() => ({
  putSettings: vi.fn(),
  refreshUserAccount: vi.fn(async () => undefined),
  getUserAccountSnapshot: vi.fn(() => ({ data: { settings: {} } })),
}));
vi.mock('../../../src/runtime/account/use-user-account', () => account);

import { writePersonalRunPreferences } from '../../../src/runtime/run-preferences/personal-sync';

const previous = { agentId: 'claude', agentModels: {} };
const next = { agentId: 'codex', agentModels: {} };

describe('writePersonalRunPreferences', () => {
  beforeEach(() => { account.putSettings.mockReset(); account.refreshUserAccount.mockClear(); });

  it('retries once after a revision conflict', async () => {
    account.putSettings.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(writePersonalRunPreferences(previous, next, null)).resolves.toBeUndefined();
    expect(account.putSettings).toHaveBeenCalledTimes(2);
    expect(account.refreshUserAccount).toHaveBeenCalledTimes(1);
  });

  it('a second conflict fails the save', async () => {
    account.putSettings.mockResolvedValue(false);
    await expect(writePersonalRunPreferences(previous, next, null)).rejects.toThrow();
    expect(account.putSettings).toHaveBeenCalledTimes(2);
  });
});
