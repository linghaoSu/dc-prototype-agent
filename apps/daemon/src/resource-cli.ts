import { runNativeHubCommand } from './integrations/native-hub-command.js';

/**
 * Native resource command surface. The shared client owns byte/CAS handling;
 * endpoint and workspace are explicit inputs.
 */
export async function runResource(args: string[]): Promise<void> {
  try {
    if (args.length === 0 || args.includes('--help')) {
      process.stdout.write('Usage: od resource <push|head|pull|shared|remove|snapshot> ... --workspace-id <id> --json\nNative Hub: set OD_HUB_URL and sign in or set OD_HUB_CONTROL_KEY.\n');
      return;
    }
    const flagIndex = args.indexOf('--workspace-id');
    const flag = flagIndex >= 0 ? args[flagIndex + 1] : args.find((arg) => arg.startsWith('--workspace-id='))?.slice('--workspace-id='.length);
    const scopes = [flag, process.env.OD_WORKSPACE_ID]
      .filter((value): value is string => value !== undefined).map((value) => value.trim());
    if (new Set(scopes).size > 1) throw new Error('workspace scope conflict');
    const input = args[0] === 'pull-batch' ? await (async () => { let value = ''; for await (const chunk of process.stdin) value += chunk; return value; })() : undefined;
    const stdout = await runNativeHubCommand('resource', args, scopes[0], input);
    if (stdout) process.stdout.write(stdout);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'native Hub resource command failed');
    process.exitCode = 1;
  }
}
