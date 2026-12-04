import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Build-only node-gyp input: never fetch headers for a different Node carrier. */
export function validateNodeHeaders(prefix = dirname(dirname(realpathSync(process.execPath))), version = process.versions.node): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('unsupported Node header version');
  const root = realpathSync(prefix);
  const include = join(root, 'include', 'node');
  for (const name of ['node.h', 'node_version.h', 'common.gypi', 'config.gypi']) {
    const file = join(include, name);
    const info = lstatSync(file);
    if (!info.isFile() || info.size === 0) throw new Error(`incomplete Node headers: ${name}`);
  }
  const header = readFileSync(join(include, 'node_version.h'), 'utf8');
  const expected = version.split('.');
  for (const [index, part] of ['MAJOR', 'MINOR', 'PATCH'].entries()) {
    const definitions = [...header.matchAll(new RegExp(`^#\\s*define\\s+NODE_${part}_VERSION\\s+(\\d+)\\s*$`, 'gm'))];
    if (definitions.length !== 1 || definitions[0]![1] !== expected[index]) {
      throw new Error(`Node headers do not match carrier ${version}: ${part}`);
    }
  }
  return root;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = validateNodeHeaders();
  process.stderr.write(`node-headers version=${process.versions.node} verified\n`);
  process.stdout.write(root + '\n');
}
