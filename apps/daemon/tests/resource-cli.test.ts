import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runNativeHubCommandMock } = vi.hoisted(() => ({
  runNativeHubCommandMock: vi.fn(),
}));

vi.mock('../src/integrations/native-hub-command.js', () => ({
  runNativeHubCommand: runNativeHubCommandMock,
}));

import { runResource } from '../src/resource-cli.js';

describe('od resource native Hub entry point', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    runNativeHubCommandMock.mockReset();
    vi.stubEnv('OD_WORKSPACE_ID', undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it('forwards resource arguments and explicit workspace authority to the native runner', async () => {
    runNativeHubCommandMock.mockResolvedValue('{"version":3}\n');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await runResource([
      'push',
      'project',
      'project-1',
      '/tmp/project-1',
      '--json',
      '--workspace-id', 'g1',
    ]);

    expect(runNativeHubCommandMock).toHaveBeenCalledWith('resource', [
      'push',
      'project',
      'project-1',
      '/tmp/project-1',
      '--json',
      '--workspace-id', 'g1',
    ], 'g1', undefined);
    expect(write).toHaveBeenCalledWith('{"version":3}\n');
  });

  it('shows native resource help locally without a session or network command', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await runResource([]);

    expect(runNativeHubCommandMock).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(expect.stringContaining('Native Hub: set OD_HUB_URL'));
  });

  it('surfaces native authority errors as a failed od command', async () => {
    runNativeHubCommandMock.mockRejectedValue(new Error('a native Hub user session is required'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runResource(['shared', '--json']);

    expect(error).toHaveBeenCalledWith('a native Hub user session is required');
    expect(process.exitCode).toBe(1);
  });

  it('refuses conflicting explicit and run-bound scope before invoking the runner', async () => {
    vi.stubEnv('OD_WORKSPACE_ID', 'g1');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runResource(['shared', '--workspace-id', 'g2', '--json']);
    expect(error).toHaveBeenCalledWith('workspace scope conflict');
    expect(process.exitCode).toBe(1);
    expect(runNativeHubCommandMock).not.toHaveBeenCalled();
  });
});
