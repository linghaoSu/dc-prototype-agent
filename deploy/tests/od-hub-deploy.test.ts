import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Guards deploy/od-hub against drifting from the hub runtime contract in
// tools/od-hub. Image builds run only in the GitLab pipeline.
//
//   node --test deploy/tests/od-hub-deploy.test.ts

const repoRoot = join(import.meta.dirname, '../..');
const deployDir = join(repoRoot, 'deploy/od-hub');
const dockerfilePath = join(deployDir, 'Dockerfile');

// Must match tools/od-hub/src/index.ts defaults and the /healthz route.
const CONTAINER_PORT = '18790';
const HEALTH_PATH = '/healthz';
const DATA_DIR = '/data';

async function read(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('Dockerfile: copies only paths that exist in the repository', async () => {
  const src = await read(dockerfilePath);
  const copied = [...src.matchAll(/^COPY (?!--from=)(\S+) /gm)].map((m) => m[1]!);
  assert.ok(copied.length > 0, 'expected build-context COPY instructions');
  for (const rel of copied) {
    if (rel.startsWith('.ci-bundles/')) {
      const producer = await read(join(repoRoot, 'deploy/ci/build-bundles.ts'));
      assert.ok(producer.includes(`join(bundles, '${rel.slice('.ci-bundles/'.length)}'`), 'CI produces the prebuilt artifact');
      continue;
    }
    assert.ok(await exists(join(repoRoot, rel)), `Dockerfile copies ${rel}, which does not exist`);
  }
});

test('Dockerfile: native workspace closure is built and resolvable in the runtime image', async () => {
  const src = await read(dockerfilePath);
  assert.match(src, /--filter @open-design\/tools-od-hub\.\.\./, 'install must include workspace dependencies');
  for (const pkg of ['release', 'contracts', 'hub-client']) {
    assert.match(src, new RegExp(`^COPY packages/${pkg} \\./packages/${pkg}$`, 'm'), `build stage needs ${pkg} sources`);
    assert.match(src, new RegExp(`^COPY packages/${pkg}/package\\.json \\./packages/${pkg}/package\\.json$`, 'm'), `production install needs ${pkg} manifest`);
    for (const output of ['package.json', 'dist']) {
      assert.ok(src.includes(`/app/packages/${pkg}/${output} ./packages/${pkg}/${output}`), `runtime needs ${pkg}/${output}`);
    }
  }
  for (const pkg of ['contracts', 'hub-client']) {
    assert.ok(src.includes(`/app/packages/${pkg}/node_modules ./packages/${pkg}/node_modules`), `runtime needs ${pkg} dependency symlinks`);
  }
});

test('Dockerfile: ships dist, migrations and templates as siblings under one tool root', async () => {
  const src = await read(dockerfilePath);
  // dist/index.mjs resolves migrations/ and templates/ by walking up from its own
  // directory (src/server/{sqlite-store,templates}.ts), so the three must land
  // under the same parent in the runtime image.
  for (const dir of ['dist', 'migrations', 'templates']) {
    assert.match(
      src,
      new RegExp(`^COPY --from=build [^\\n]*/tools/od-hub/${dir} \\./tools/od-hub/${dir}$`, 'm'),
      `runtime stage must copy tools/od-hub/${dir}`,
    );
  }
  assert.match(src, /^CMD \["start", "--sqlite", "\/data\/hub\.sqlite"\]$/m, 'default command must start the SQLite store under /data');
  assert.match(src, /^ENTRYPOINT \["\/usr\/bin\/tini", "--", "node", "tools\/od-hub\/dist\/index\.mjs"\]$/m);
});

test('Dockerfile: does not ship sources, tests, or a package manager in the runtime stage', async () => {
  const src = await read(dockerfilePath);
  const runtime = src.slice(src.lastIndexOf('FROM ${RUNTIME_IMAGE}'));
  assert.doesNotMatch(runtime, /tools\/od-hub\/(?:src|tests|scripts)\b/, 'runtime stage must not copy src/tests/scripts');
  const runInstructions = runtime.replace(/\\\n/g, ' ').split('\n').filter((line) => line.startsWith('RUN '));
  assert.ok(runInstructions.length > 0);
  for (const line of runInstructions) {
    assert.doesNotMatch(line, /corepack|pnpm/, 'runtime stage must not install pnpm');
  }
  assert.match(runtime, /^USER od-hub$/m, 'runtime must drop to the unprivileged user');
});

test('Dockerfile: pins the hub port, data dir and health endpoint', async () => {
  const src = await read(dockerfilePath);
  assert.match(src, new RegExp(`^EXPOSE ${CONTAINER_PORT}$`, 'm'));
  assert.match(src, new RegExp(`^ENV OD_HUB_PORT=${CONTAINER_PORT}$`, 'm'));
  assert.match(src, new RegExp(`^ENV OD_HUB_DATA_DIR=${DATA_DIR}$`, 'm'));
  // The probe follows OD_HUB_PORT so an operator who overrides the port in
  // the image env is not left with a permanently unhealthy container.
  assert.ok(
    src.includes(`fetch('http://127.0.0.1:'+(process.env.OD_HUB_PORT||'${CONTAINER_PORT}')+'${HEALTH_PATH}')`),
    `HEALTHCHECK must probe ${HEALTH_PATH} on OD_HUB_PORT (default ${CONTAINER_PORT})`,
  );
});
