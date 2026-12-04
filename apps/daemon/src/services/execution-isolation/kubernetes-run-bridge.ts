import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Read credentials and the complete prompt from scoped files, never kubectl argv. */
export async function runKubernetesAttempt(args: string[]): Promise<number> {
  const [envFile, cwd, pidFile, stdinFile, command, ...argv] = args;
  if (!envFile || !cwd || !pidFile || stdinFile === undefined || !command) return 126;
  if (fs.existsSync(pidFile.replace('/pid.', '/cancel.'))) return 143;
  const env = JSON.parse(fs.readFileSync(envFile, 'utf8')) as NodeJS.ProcessEnv;
  if (!env || Array.isArray(env) || typeof env !== 'object' || Object.values(env).some((value) => typeof value !== 'string' || value.includes('\0'))) return 126;
  const fd = stdinFile ? fs.openSync(stdinFile, 'r') : 0;
  try {
    const child = spawn('/usr/bin/setsid', ['--wait', '/od/bin/od-exec-shim', pidFile, '--', command, ...argv], { cwd, env, stdio: [fd, 1, 2], shell: false });
    return await new Promise<number>((resolve) => {
      child.once('error', () => resolve(126));
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGKILL' ? 137 : signal === 'SIGTERM' ? 143 : 125)));
    });
  } finally { if (stdinFile) fs.closeSync(fd); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runKubernetesAttempt(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => { process.exitCode = 126; });
}
