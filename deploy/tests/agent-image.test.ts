import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// F13c §8/§10 — guards deploy/agent-image against drifting from the Kubernetes
// isolation contract in apps/daemon/src/services/execution-isolation/kubernetes.ts.
// Image builds run only in the GitLab pipeline; the shim contract is hermetic.
//
//   node --test deploy/tests/agent-image.test.ts

const repoRoot = join(import.meta.dirname, '../..');
const imageDir = join(repoRoot, 'deploy/agent-image');
const dockerfilePath = join(imageDir, 'Dockerfile');
const versionsPath = join(imageDir, 'versions.env');
const shimPath = join(imageDir, 'od-exec-shim');
const defsDir = join(repoRoot, 'apps/daemon/src/runtimes/defs');

// Paths the daemon hard-codes for the subject side (kubernetes.ts constants).
const SUBJECT_SHIM = '/od/bin/od-exec-shim';
const SUBJECT_AGENT_BIN = '/od/agents/bin';
const IMAGE_MANIFEST = '/od/image-manifest.json';
const SUBJECT_PATH = '/od/bin:/od/agents/bin:/usr/local/bin:/usr/bin:/bin';

function parseVersionsEnv(text: string): Map<string, { pkg: string; version: string }> {
  const out = new Map<string, { pkg: string; version: string }>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `malformed versions.env line: ${line}`);
    const spec = line.slice(eq + 1).trim();
    const at = spec.lastIndexOf('@');
    assert.ok(at > 0, `${line}: missing package version or tag`);
    out.set(line.slice(0, eq).trim(), { pkg: spec.slice(0, at), version: spec.slice(at + 1) });
  }
  return out;
}

test('versions.env: agents use @latest keyed by runtime def id; hyperframes stays exact', async () => {
  const pins = parseVersionsEnv(await readFile(versionsPath, 'utf8'));
  assert.ok(pins.size > 0);
  for (const [id, { pkg, version }] of pins) {
    if (id === 'hyperframes') assert.match(version, /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/);
    else assert.equal(version, 'latest', `${id}: ${pkg} must resolve latest at build time`);
    assert.match(id, /^[a-z0-9_-]+$/);
    if (id === 'hyperframes') continue;
    const defExists = await stat(join(defsDir, `${id}.ts`)).then(() => true, () => false);
    assert.ok(defExists, `${id} has no runtime def in apps/daemon/src/runtimes/defs/`);
  }
  assert.ok(pins.has('hyperframes'), 'hyperframes must be pinned (OD_HYPERFRAMES_BIN)');
});

test('versions.env: hyperframes pin equals the daemon dependency', async () => {
  const pins = parseVersionsEnv(await readFile(versionsPath, 'utf8'));
  const daemonPkg = JSON.parse(await readFile(join(repoRoot, 'apps/daemon/package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  assert.equal(pins.get('hyperframes')?.version, daemonPkg.dependencies?.hyperframes);
});

test('versions.env: no agentImageUnsupported def is included', async () => {
  const pins = parseVersionsEnv(await readFile(versionsPath, 'utf8'));
  for (const id of pins.keys()) {
    if (id === 'hyperframes') continue;
    const def = await readFile(join(defsDir, `${id}.ts`), 'utf8');
    assert.ok(!/agentImageUnsupported:\s*true/.test(def), `${id} is agentImageUnsupported but included in the image`);
  }
});

test('Dockerfile: labels, shim, manifest, PATH, uid/gid and Kubernetes init contract', async () => {
  const dockerfile = await readFile(dockerfilePath, 'utf8');
  assert.match(dockerfile, /node:24-trixie-slim/);
  assert.match(dockerfile, /ARG OD_AGENT_UID=1001/);
  assert.match(dockerfile, /ARG OD_AGENT_GID=1001/);
  assert.match(dockerfile, /org\.opendesign\.agent-image="1"/);
  assert.match(dockerfile, /org\.opendesign\.agent-uid="\$\{OD_AGENT_UID\}"/);
  assert.match(dockerfile, /org\.opencontainers\.image\.revision="\$\{GIT_SHA\}"/);
  const staging = await readFile(new URL('../ci/stage-agent-runtime.ts', import.meta.url), 'utf8');
  assert.ok(staging.includes('deploy/agent-image/od-exec-shim'));
  assert.ok(dockerfile.includes('COPY --from=agents /od /od'));
  assert.ok(dockerfile.includes(IMAGE_MANIFEST));
  assert.ok(dockerfile.includes(`PATH=${SUBJECT_PATH}`));
  assert.match(dockerfile, /ARG AGENT_CLI_REFRESH\nRUN set -eu; : "\$\{AGENT_CLI_REFRESH:-\}"[\s\S]*?npm install -g/);
  assert.ok(dockerfile.includes('--prefix /od/agents'), 'agents install under /od/agents so bins land in ' + SUBJECT_AGENT_BIN);
  assert.match(dockerfile, /\nUSER od\n/);
  assert.match(dockerfile, /CMD \["sleep", "infinity"\]/);
  assert.match(dockerfile, /ENTRYPOINT \["\/usr\/bin\/tini", "--"\]/);
  assert.ok(dockerfile.includes('OD_ISOLATION=kubernetes'));
  assert.ok(!/docker\.sock/.test(dockerfile));
  assert.ok(dockerfile.includes('OD_AGENT_IMAGE_MOCKS'), 'mocks overlay build arg for the e2e lane');
  for (const dir of ['/od/skills', '/od/design-systems', '/od/craft', '/od/design-templates']) {
    assert.ok(dockerfile.includes(dir), `bundled resources at ${dir}`);
  }
});

test('Dockerfile: the pinned Cursor CLI tarball is checked, installed under /od/agents and recorded in the manifest', async () => {
  const dockerfile = await readFile(dockerfilePath, 'utf8');
  assert.match(dockerfile, /ARG CURSOR_CLI_VERSION=\d{4}\.\d{2}\.\d{2}-[0-9a-f]+/);
  assert.ok(dockerfile.includes('/linux/${arch}/agent-cli-package.tar.gz'), 'per-arch release tarball');
  assert.ok(dockerfile.includes('unsafe paths'), 'archive paths are checked before extraction');
  assert.match(dockerfile, /ARG CURSOR_CLI_SHA256_X64=[0-9a-f]{64}\n/);
  assert.match(dockerfile, /ARG CURSOR_CLI_SHA256_ARM64=[0-9a-f]{64}\n/);
  const install = dockerfile.slice(dockerfile.indexOf('ARG CURSOR_CLI_VERSION'));
  assert.ok(install.indexOf('sha256sum -c') > 0 && install.indexOf('sha256sum -c') < install.indexOf('tar -tzf'), 'the archive is verified before it is listed or extracted');
  assert.ok(dockerfile.includes('/od/agents/opt/cursor-agent/VERSION'));
  assert.ok(dockerfile.includes('ln -sf ../opt/cursor-agent/cursor-agent /od/agents/bin/cursor-agent'));
  const writer = await readFile(join(imageDir, 'write-manifest.mjs'), 'utf8');
  assert.ok(writer.includes("agents['cursor-agent'] = { bin: 'cursor-agent', version }"));
  // Only the npm-distributed agents (plus hyperframes) are npm-installed.
  const pins = parseVersionsEnv(await readFile(versionsPath, 'utf8'));
  assert.deepEqual([...pins.keys()].sort(), ['claude', 'codex', 'hyperframes']);
});

test('Dockerfile: the pinned Antigravity CLI tarball is checked, installed under /od/agents and recorded in the manifest', async () => {
  const dockerfile = await readFile(dockerfilePath, 'utf8');
  assert.match(dockerfile, /ARG AGY_CLI_VERSION=\d+\.\d+\.\d+(-[0-9A-Za-z._-]+)?/);
  assert.ok(dockerfile.includes('cli_linux_x64.tar.gz') && dockerfile.includes('cli_linux_arm64.tar.gz'), 'per-arch release tarball');
  assert.ok(dockerfile.includes('agy CLI archive has unsafe paths'), 'archive paths are checked before extraction');
  assert.match(dockerfile, /ARG AGY_CLI_SHA512_X64=[0-9a-f]{128}\n/);
  assert.match(dockerfile, /ARG AGY_CLI_SHA512_ARM64=[0-9a-f]{128}\n/);
  const install = dockerfile.slice(dockerfile.indexOf('ARG AGY_CLI_VERSION'));
  assert.ok(install.indexOf('sha512sum -c') > 0 && install.indexOf('sha512sum -c') < install.indexOf('tar -tzf'), 'the archive is verified before it is listed or extracted');
  assert.ok(dockerfile.includes('/od/agents/opt/antigravity/VERSION'));
  assert.ok(dockerfile.includes('ln -sf ../opt/antigravity/agy /od/agents/bin/agy'));
  const writer = await readFile(join(imageDir, 'write-manifest.mjs'), 'utf8');
  assert.ok(writer.includes("agents['antigravity'] = { bin: 'agy', version }"));
});

test('od-exec-shim: records $$ to the pidfile, strips --, execs the agent', async () => {
  const shim = await readFile(shimPath, 'utf8');
  assert.match(shim, /^#!\/bin\/sh/);
  assert.match(shim, /echo "\$\$" > "\$pidfile"/);
  assert.match(shim, /exec "\$@"/);
  assert.match(shim, /= "--" \] && shift/);
  const mode = (await stat(shimPath)).mode & 0o111;
  assert.ok(mode !== 0, 'od-exec-shim must be executable in git');
});

test('od-exec-shim: shell contract on the host (pidfile written, -- stripped, argv exec\'d)', async () => {
  const { mkdtemp, readFile: rf, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'od-shim-'));
  try {
    const pidfile = join(dir, 'pid.0');
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
      execFile('sh', [shimPath, pidfile, '--', 'sh', '-c', 'echo shim-ok $$'], { timeout: 10_000 }, (err, out) =>
        err ? reject(err) : resolve({ stdout: out }));
    });
    const [marker, pid] = stdout.trim().split(' ');
    assert.equal(marker, 'shim-ok');
    assert.equal((await rf(pidfile, 'utf8')).trim(), pid, 'exec keeps the shim pid: pidfile == agent pid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check-versions.mjs accepts the shipped versions.env', async () => {
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, [join(imageDir, 'check-versions.mjs'), versionsPath], { timeout: 20_000 }, (err, _out, stderr) =>
      err ? reject(new Error(stderr || err.message)) : resolve());
  });
});

test('check-versions validates specs and reports resolved latest versions, failing unresolved packages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-versions-'));
  const check = join(imageDir, 'check-versions.mjs');
  const envFile = join(dir, 'versions.env');
  const run = (registry = false) => promisify(execFile)(process.execPath, [check, envFile, ...(registry ? ['--registry'] : [])], {
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
  });
  try {
    for (const spec of ['BadKey=cli@latest', 'claude=https://example.com/cli@latest', 'claude=@scope/@latest',
      'claude=cli@', 'hyperframes=hyperframes@latest', 'claude=cli@^1.2.3']) {
      await writeFile(envFile, spec);
      await assert.rejects(run());
    }
    await writeFile(join(dir, 'npm'), `#!/bin/sh
case "$*" in
  'view @scope/cli@latest version --json') printf '"9.8.7"' ;;
  'view hyperframes@0.8.1 version --json') printf '"0.8.1"' ;;
  'view empty-cli@latest version --json') printf 'null' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    await writeFile(envFile, 'claude=@scope/cli@latest\nhyperframes=hyperframes@0.8.1\n');
    const { stdout } = await run(true);
    assert.match(stdout, /pin +claude +@scope\/cli@9\.8\.7/);
    assert.match(stdout, /pin +hyperframes +hyperframes@0\.8\.1/);
    assert.doesNotMatch(stdout, /@latest/);
    for (const pkg of ['missing-cli', 'empty-cli']) {
      await writeFile(envFile, `claude=${pkg}@latest\n`);
      await assert.rejects(run(true), /FAIL/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('agent CLI install retries npm network failures and dead CLIs, then fails the build', { skip: process.platform === 'win32' }, async () => {
  const dockerfile = await readFile(join(repoRoot, 'deploy/agent-image/Dockerfile'), 'utf8');
  const start = dockerfile.indexOf('attempt=1; while :; do');
  const loop = dockerfile.slice(start, dockerfile.indexOf('\n     done; \\\n', start) + '\n     done;'.length);
  assert.ok(start > 0 && loop.includes('npm install -g'), 'the install loop is present');
  const dir = await mkdtemp(join(tmpdir(), 'design-loom-agent-install-'));
  try {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    // Fails the first $NPM_FAILURES installs with npm's ECONNRESET output, then installs both CLIs.
    await writeFile(join(bin, 'npm'), `#!/bin/sh
[ "$1" = cache ] && exit 0
echo "$*" >> "$LOG"
count=$(wc -l < "$LOG")
if [ "$count" -le "$NPM_FAILURES" ]; then echo "npm error code ECONNRESET" >&2; echo "npm error network read ECONNRESET" >&2; exit 1; fi
mkdir -p "$PREFIX/bin"
for cli in claude codex; do printf '#!/bin/sh\\nexit 0\\n' > "$PREFIX/bin/$cli"; chmod +x "$PREFIX/bin/$cli"; done
`, { mode: 0o755 });
    await writeFile(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const run = async (failures: number) => {
      const prefix = join(dir, `agents-${failures}`), log = join(dir, `npm-${failures}.log`);
      await writeFile(log, '');
      const script = `set -eu; specs=" @openai/codex@latest"; ${loop.replaceAll('/od/agents', prefix)}`;
      try {
        await promisify(execFile)('sh', ['-c', script], { env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, LOG: log, PREFIX: prefix, NPM_FAILURES: String(failures) } });
        return { ok: true, calls: (await readFile(log, 'utf8')).trim().split('\n') };
      } catch {
        return { ok: false, calls: (await readFile(log, 'utf8')).trim().split('\n') };
      }
    };
    const recovered = await run(3);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.calls.length, 4, 'three retries after the first failed install');
    for (const call of recovered.calls) assert.match(call, /--fetch-retries=5 --fetch-retry-maxtimeout=60000/);
    const exhausted = await run(4);
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.calls.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Dockerfile: the runtime stage ships `python` as Python 3 and asserts it at build time', async () => {
  const dockerfile = await readFile(dockerfilePath, 'utf8');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM ${NODE_IMAGE}'));
  assert.match(runtime, /apt-get install -y --no-install-recommends \\\n[^\n]*\bpython3 python-is-python3\b/);
  assert.ok(runtime.includes("python --version 2>&1 | grep -E '^Python 3\\.'"), 'build fails when `python` is missing or not Python 3');
  assert.ok(runtime.includes("python3 --version 2>&1 | grep -E '^Python 3\\.'"));
});
