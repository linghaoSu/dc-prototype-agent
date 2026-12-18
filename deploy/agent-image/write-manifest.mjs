#!/usr/bin/env node
// F13c §8 — writes /od/image-manifest.json inside the agent image build.
//
// Generated/vendor-style build script that runs INSIDE the image (no
// TypeScript toolchain there), hence .mjs; allowlisted in scripts/guard.ts.
//
// The daemon's container isolation reads this file once per image digest
// (`resolveAgentLaunch`): an agent id absent from `agents` resolves to
// launchPath:null, so `GET /api/agents` hides it and a run fails with the
// existing AGENT_NOT_INSTALLED path instead of an opaque exit 127.
//
// Usage: node write-manifest.mjs <versions.env> <agents-prefix> <out.json>
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [versionsPath, agentsPrefix, outPath] = process.argv.slice(2);
if (!versionsPath || !agentsPrefix || !outPath) {
  console.error('usage: write-manifest.mjs <versions.env> <agents-prefix> <out.json>');
  process.exit(2);
}

export function parseVersionsEnv(text) {
  const entries = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) throw new Error(`versions.env: malformed line "${line}"`);
    const key = line.slice(0, eq).trim();
    const spec = line.slice(eq + 1).trim();
    const at = spec.lastIndexOf('@');
    if (at <= 0) throw new Error(`versions.env: ${key} must specify @latest or an exact version (got "${spec}")`);
    if (key === 'hyperframes' && !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(spec.slice(at + 1))) {
      throw new Error('hyperframes must pin an exact version');
    }
    entries[key] = { pkg: spec.slice(0, at), version: spec.slice(at + 1) };
  }
  return entries;
}

function installedVersion(pkg) {
  const pkgJson = path.join(agentsPrefix, 'lib', 'node_modules', pkg, 'package.json');
  if (!existsSync(pkgJson)) return null;
  return JSON.parse(readFileSync(pkgJson, 'utf8')).version ?? null;
}

function binsOf(pkg) {
  const pkgJson = path.join(agentsPrefix, 'lib', 'node_modules', pkg, 'package.json');
  if (!existsSync(pkgJson)) return [];
  const bin = JSON.parse(readFileSync(pkgJson, 'utf8')).bin;
  if (!bin) return [];
  return typeof bin === 'string' ? [pkg.split('/').pop()] : Object.keys(bin);
}

const versions = parseVersionsEnv(readFileSync(versionsPath, 'utf8'));
const agents = {};
let hyperframes = null;
for (const [id, { pkg, version }] of Object.entries(versions)) {
  const installed = installedVersion(pkg);
  if (installed === null) throw new Error(`${id}: ${pkg} is not installed under ${agentsPrefix}`);
  if (version !== 'latest' && installed !== version) throw new Error(`${id}: pinned ${version} but installed ${installed}`);
  console.log(`pin  ${id.padEnd(14)} ${pkg}@${installed}`);
  if (id === 'hyperframes') {
    hyperframes = installed;
    continue;
  }
  const bins = binsOf(pkg);
  const bin = bins.length === 1 ? bins[0] : bins.find((b) => b === id) ?? bins[0] ?? id;
  if (!existsSync(path.join(agentsPrefix, 'bin', bin))) throw new Error(`${id}: binary ${bin} missing from ${agentsPrefix}/bin`);
  agents[id] = { bin, version: installed };
}

// cursor-agent is not an npm package: the Dockerfile installs the pinned
// release tarball under <prefix>/opt/cursor-agent and writes its VERSION.
const cursorVersionFile = path.join(agentsPrefix, 'opt', 'cursor-agent', 'VERSION');
if (existsSync(cursorVersionFile)) {
  const version = readFileSync(cursorVersionFile, 'utf8').trim();
  if (!/^[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]+$/.test(version)) throw new Error(`cursor-agent: unexpected VERSION "${version}"`);
  if (!existsSync(path.join(agentsPrefix, 'bin', 'cursor-agent'))) throw new Error(`cursor-agent: binary missing from ${agentsPrefix}/bin`);
  console.log(`pin  ${'cursor-agent'.padEnd(14)} cursor-agent@${version}`);
  agents['cursor-agent'] = { bin: 'cursor-agent', version };
}

// antigravity (`agy`) is not an npm package: the Dockerfile installs the pinned
// release tarball under <prefix>/opt/antigravity and writes its VERSION.
const agyVersionFile = path.join(agentsPrefix, 'opt', 'antigravity', 'VERSION');
if (existsSync(agyVersionFile)) {
  const version = readFileSync(agyVersionFile, 'utf8').trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z._-]+)?$/.test(version)) throw new Error(`antigravity: unexpected VERSION "${version}"`);
  if (!existsSync(path.join(agentsPrefix, 'bin', 'agy'))) throw new Error(`antigravity: binary missing from ${agentsPrefix}/bin`);
  console.log(`pin  ${'antigravity'.padEnd(14)} agy@${version}`);
  agents['antigravity'] = { bin: 'agy', version };
}

const manifest = {
  schema: 1,
  node: process.version,
  od: process.env.OD_VERSION ?? null,
  hyperframes,
  agents,
};
writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o444 });
console.log(`wrote ${outPath}: ${Object.keys(agents).join(', ') || '(no agents)'}`);
try {
  execFileSync('chmod', ['0444', outPath]);
} catch {
  // best effort; the Dockerfile sets ownership/mode afterwards
}
