import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, globSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateNodeHeaders } from './validate-node-headers.ts';

export function copyBundle(source: string, destination: string) {
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
}

// Match the daemon and Hub Dockerfile pruning; the agent keeps its full closure.
export function pruneDependencies(root: string) {
  rmSync(join(root, '.cache'), { recursive: true, force: true });
  for (const pkg of readdirSync(join(root, '.pnpm')).filter(name => name.startsWith('better-sqlite3@'))) {
    for (const path of ['deps', 'src']) {
      rmSync(join(root, '.pnpm', pkg, 'node_modules/better-sqlite3', path), { recursive: true, force: true });
    }
  }
  execFileSync('find', [root, '-type', 'd', '(',
    '-name', 'test', '-o', '-name', 'tests', '-o', '-name', '__tests__', '-o',
    '-name', 'docs', '-o', '-name', 'doc', '-o', '-name', 'example', '-o',
    '-name', 'examples', '-o', '-name', '.github',
    ')', '-prune', '-exec', 'rm', '-rf', '{}', '+']);
  execFileSync('find', [root, '-type', 'f', '(',
    '-name', '*.md', '-o', '-name', '*.markdown', '-o', '-name', '*.d.ts', '-o',
    '-name', '*.d.cts', '-o', '-name', '*.d.mts', '-o', '-name', '*.map', '-o',
    '-name', '*.tsbuildinfo', '-o', '-name', 'binding.gyp',
    ')', '-delete']);
}

// Copy lifecycle outputs into production closures without modifying store hardlinks.
export function copyDependencyBuilds(source: string, destination: string) {
  const { pnpm } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  for (const path of globSync(pnpm.onlyBuiltDependencies.map((name: string) =>
    `node_modules/.pnpm/*/node_modules/${name}`), { cwd: source })) {
    const target = join(destination, path);
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    copyBundle(join(source, path), target);
  }
}

function prepareBundleDependencies() {
  const root = resolve('.');
  const hubInstall = join(root, '.tmp/ci-deps/hub');
  const installEnv = {
    ...process.env,
    npm_config_nodedir: validateNodeHeaders(),
    npm_config_store_dir: process.env.PNPM_STORE_DIR,
    npm_config_registry: process.env.NPM_REGISTRY ?? process.env.npm_config_registry ?? 'https://registry.npmmirror.com',
  };
  const run = (command: string, args: string[], cwd = root, env = process.env) =>
    execFileSync(command, args, { cwd, env, stdio: 'inherit' });
  rmSync(join(root, '.tmp/ci-deps'), { recursive: true, force: true });
  // Legacy deploy resolves peer metadata even when frozen install has warmed the store.
  run('pnpm', ['--filter', '@open-design/daemon', 'deploy', '--legacy', '--prod', '--ignore-scripts', join(root, '.tmp/ci-deps/agent-daemon')], root, installEnv);
  copyDependencyBuilds(root, join(root, '.tmp/ci-deps/agent-daemon'));
  // Keep Hub's existing image layout; deploy would relocate its workspace packages.
  const hubPackages = ['packages/release', 'packages/contracts', 'packages/hub-client', 'tools/od-hub'];
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/postinstall.mjs',
    ...hubPackages.map(pkg => `${pkg}/package.json`)]) {
    copyBundle(join(root, file), join(hubInstall, file));
  }
  run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--prod', '--filter', '@open-design/tools-od-hub...'], hubInstall, installEnv);
  copyDependencyBuilds(root, hubInstall);
  rmSync(join(hubInstall, 'node_modules/.modules.yaml'), { force: true });
  pruneDependencies(join(hubInstall, 'node_modules'));
}

function buildBundles() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Bundles require the pinned CI Node image on linux/amd64');
  }
  const root = resolve('.');
  const bundles = join(root, '.ci-bundles');
  const hubInstall = join(root, '.tmp/ci-deps/hub');
  const run = (command: string, args: string[], cwd = root, env = process.env) =>
    execFileSync(command, args, { cwd, env, stdio: 'inherit' });
  rmSync(bundles, { recursive: true, force: true });
  mkdirSync(bundles, { recursive: true });
  for (const file of ['configure-debian-mirror.ts', '../native-sqlite-smoke.ts']) {
    copyBundle(join(root, 'deploy/ci', file), join(bundles, 'runtime-inputs', basename(file)));
  }
  run('pnpm', ['--filter', '@open-design/web', 'build'], root, { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096' });
  copyBundle(join(root, '.tmp/ci-deps/agent-daemon'), join(bundles, 'agent-daemon'));
  rmSync(join(bundles, 'agent-daemon/node_modules/.cache'), { recursive: true, force: true });
  copyBundle(join(bundles, 'agent-daemon'), join(bundles, 'daemon'));
  const daemonModules = join(bundles, 'daemon/node_modules');
  rmSync(join(daemonModules, '@types'), { recursive: true, force: true });
  for (const pkg of readdirSync(join(daemonModules, '.pnpm')).filter(name => name.startsWith('@types+'))) {
    rmSync(join(daemonModules, '.pnpm', pkg), { recursive: true, force: true });
  }
  pruneDependencies(daemonModules);
  copyBundle(join(root, 'apps/web/out'), join(bundles, 'web'));
  for (const path of ['skills', 'design-systems', 'design-templates', 'craft', 'prompt-templates', 'assets', 'data', 'plugins/_official']) {
    copyBundle(join(root, path), join(bundles, 'resources', path));
  }

  const hubPackages = ['packages/release', 'packages/contracts', 'packages/hub-client', 'tools/od-hub'];
  for (const path of ['node_modules', 'tools/od-hub/node_modules', 'packages/contracts/node_modules', 'packages/hub-client/node_modules']) {
    copyBundle(join(hubInstall, path), join(bundles, 'hub', path));
  }
  for (const pkg of hubPackages) {
    for (const path of ['package.json', 'dist']) copyBundle(join(root, pkg, path), join(bundles, 'hub', pkg, path));
  }
  for (const path of ['migrations', 'templates']) {
    copyBundle(join(root, 'tools/od-hub', path), join(bundles, 'hub/tools/od-hub', path));
  }

  run('chmod', ['-R', 'a+rX', join(bundles, 'agent-daemon')]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'dependencies') prepareBundleDependencies();
  else if (process.argv[2] === undefined) buildBundles();
  else throw new Error('Usage: build-bundles.ts [dependencies]');
}
