#!/usr/bin/env node
// F13c §8 — validates deploy/agent-image/versions.env.
//
// Runs in two places (hence a plain .mjs, allowlisted in scripts/guard.ts):
//   1. On the operator / CI host before a build:
//        node deploy/agent-image/check-versions.mjs --registry
//      parses every spec and confirms `npm view <spec> version`
//      resolves on the registry, so a yanked or mistyped package fails here rather
//      than as ISOLATION_AGENT_NOT_IN_IMAGE at run time.
//   2. Inside the image build (no --registry): parses and asserts the exact
//      version or @latest format; the manifest writer records the install.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const versionsPath = process.argv.find((a) => a.endsWith('.env')) ?? path.join(here, 'versions.env');
const checkRegistry = process.argv.includes('--registry');

const pins = [];
for (const raw of readFileSync(versionsPath, 'utf8').split('\n')) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq <= 0) {
    console.error(`malformed line: ${line}`);
    process.exit(1);
  }
  const id = line.slice(0, eq).trim();
  const spec = line.slice(eq + 1).trim();
  const at = spec.lastIndexOf('@');
  const version = at > 0 ? spec.slice(at + 1) : '';
  const exact = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;
  const pkg = spec.slice(0, at);
  if (at <= 0 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg)
      || !(exact.test(version) || (id !== 'hyperframes' && version === 'latest'))) {
    console.error(`${id}: expected an npm package with @latest or an exact version (hyperframes must be exact), got "${spec}"`);
    process.exit(1);
  }
  if (!/^[a-z0-9_-]+$/.test(id)) {
    console.error(`${id}: key must be a runtime def id`);
    process.exit(1);
  }
  pins.push({ id, pkg, version });
}
if (pins.length === 0) {
  console.error('versions.env contains no packages');
  process.exit(1);
}

let failed = false;
if (checkRegistry) {
  for (const { id, pkg, version } of pins) {
    try {
      const out = execFileSync('npm', ['view', `${pkg}@${version}`, 'version', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const resolved = out ? JSON.parse(out) : null;
      const ok = typeof resolved === 'string' && /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(resolved)
        && (version === 'latest' || resolved === version);
      if (!ok) throw new Error(`registry answered ${out || '(nothing)'}`);
      console.log(`pin  ${id.padEnd(14)} ${pkg}@${resolved}`);
    } catch (error) {
      failed = true;
      console.error(`FAIL ${id.padEnd(14)} ${pkg}@${version}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }
} else {
  for (const { id, pkg, version } of pins) console.log(`spec ${id.padEnd(14)} ${pkg}@${version}`);
}
process.exit(failed ? 1 : 0);
