import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared by CI and local source image builds.
export function stageAgentRuntime(root: string, daemon: string, agents: string, output: string, mocks = false) {
  mkdirSync(join(output, 'bin'), { recursive: true });
  mkdirSync(join(output, 'scratch'), { recursive: true });
  mkdirSync(join(output, 'build'), { recursive: true });
  for (const file of ['versions.env', 'check-versions.mjs', 'write-manifest.mjs']) {
    cpSync(join(root, 'deploy/agent-image', file), join(output, 'build', file));
  }
  cpSync(join(root, 'deploy/agent-image/od-exec-shim'), join(output, 'bin/od-exec-shim'));
  writeFileSync(join(output, 'bin/od'), '#!/bin/sh\nexec node /opt/od/daemon/dist/cli.js "$@"\n');
  // Agent git children must fail without prompting or seeing daemon credentials.
  writeFileSync(join(output, 'bin/no-credentials'), '#!/bin/sh\nexit 1\n');
  for (const bin of ['od', 'od-exec-shim', 'no-credentials']) chmodSync(join(output, 'bin', bin), 0o755);
  symlinkSync('/od/agents/bin/hyperframes', join(output, 'bin/hyperframes'));
  execFileSync(process.execPath, [join(output, 'build/write-manifest.mjs'), join(output, 'build/versions.env'), agents, join(output, 'image-manifest.json')], {
    env: { ...process.env, OD_VERSION: JSON.parse(readFileSync(join(daemon, 'package.json'), 'utf8')).version },
    stdio: ['ignore', 'inherit', 'pipe'],
  });
  if (mocks) {
    cpSync(join(root, 'mocks'), join(output, 'mocks'), { recursive: true, verbatimSymlinks: true });
    for (const bin of readdirSync(join(output, 'mocks/bin'))) {
      chmodSync(join(output, 'mocks/bin', bin), 0o755);
      // Unlink npm's launcher first so the overlay cannot overwrite its target.
      rmSync(join(agents, 'bin', bin), { force: true });
      writeFileSync(join(agents, 'bin', bin), `#!/bin/sh\nexec /od/mocks/bin/${bin} "$@"\n`, { mode: 0o755 });
    }
  }
  execFileSync('chmod', ['-R', 'a+rX', output]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, daemon, agents, output, mocks] = process.argv.slice(2);
  if (!root || !daemon || !agents || !output) throw new Error('Expected root, daemon, agents and output directories');
  stageAgentRuntime(root, daemon, agents, output, mocks === '1');
}
