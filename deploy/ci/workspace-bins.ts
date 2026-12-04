import { chmodSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspacePatterns } from './workspace-manifests.ts';

// Manifest-only installs cannot create launchers whose workspace sources do not exist yet.
export function linkWorkspaceBins(root: string) {
  const packages = globSync(workspacePatterns.map(pattern => `${pattern}/package.json`), { cwd: root })
    .map(file => ({ directory: dirname(file), manifest: JSON.parse(readFileSync(join(root, file), 'utf8')) }));
  for (const consumer of ['.', ...packages.map(pkg => pkg.directory)]) {
    for (const { directory, manifest } of packages) {
      if (!manifest.bin || !existsSync(join(root, consumer, 'node_modules', manifest.name))) continue;
      const bins: Record<string, string> = typeof manifest.bin === 'string'
        ? { [manifest.name.split('/').at(-1)]: manifest.bin } : manifest.bin;
      for (const [name, entry] of Object.entries(bins)) {
        const source = join(root, directory, entry);
        const target = join(root, consumer, 'node_modules/.bin', name);
        chmodSync(source, 0o755);
        mkdirSync(dirname(target), { recursive: true });
        rmSync(target, { force: true });
        symlinkSync(relative(dirname(target), source), target);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) linkWorkspaceBins(resolve('.'));
