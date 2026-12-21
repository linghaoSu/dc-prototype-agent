// Release engineering only. Use a new private output directory. Neither the
// editor's licensed icon font nor a project file belongs in the source release.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { create } from 'tar';
import { openPencilAsset } from '../src/server/openpencil-static.js';

const [, , source, target] = process.argv;
if (!source || !target || !isAbsolute(source) || !isAbsolute(target))
  throw Error('Use absolute paths for the built editor and a new private output directory');

const archive = 'editor.tar.gz';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const needed = new Set([
  'index.html',
  'LICENSE',
  'THIRD-PARTY-NOTICES.md',
  'NotoSansSC-OFL.txt',
  'Nunito-OFL.txt',
  'DaoCloudIconFont.ttf',
  'Nunito.ttf',
  'Nunito-Regular.ttf',
  'Nunito-Medium.ttf',
  'Nunito-SemiBold.ttf',
  'Nunito-Bold.ttf',
  'Nunito-Black.ttf',
  'NotoSansSC.ttf',
  'NotoSansSC-SemiBold.ttf',
]);
const files: string[] = [];
let uncompressed = 0;
for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
  const file = join(entry.parentPath, entry.name);
  const path = relative(source, file);
  if (entry.isSymbolicLink()) throw Error('Unexpected symbolic link in editor output');
  if (!entry.isFile() || (path !== 'index.html' && !openPencilAsset.test('/' + path))) continue;
  const info = await lstat(file);
  if (!info.isFile() || info.size === 0 || info.nlink !== 1) throw Error('Invalid editor file ' + path);
  files.push(path);
  uncompressed += info.size;
  needed.delete(path);
}
if (needed.size) throw Error('Missing required files ' + [...needed].join(', '));
const html = await readFile(join(source, 'index.html'), 'utf8');
if (
  !html.includes('src="/api/fig-editor/assets/') ||
  !files.some((name) => /^assets\/canvaskit-[\w-]+\.wasm$/.test(name))
)
  throw Error('Expected a subpath build including CanvasKit');
if (uncompressed > 128 * 1024 * 1024) throw Error('Editor build exceeds deployment size limit');
const inputs: Record<string, string> = {};
for (const name of [
  'deploy/openpencil/loom.patch',
  'deploy/openpencil/mounted.patch',
  'apps/daemon/src/services/fig-prototype/symbol-text.ts',
]) {
  inputs[name] = sha(await readFile(new URL('../../../' + name, import.meta.url)));
}
await mkdir(target);
const file = join(target, archive);
await create({ cwd: source, file, gzip: { level: 9 }, portable: true, noMtime: true }, files.sort());
const bytes = await readFile(file);
const manifest = {
  schemaVersion: 1,
  upstream: '992f6377d034dd68d9dabb17ecfaa9b7051ee1c1',
  base: '/api/fig-editor/',
  archive,
  sha256: sha(bytes),
  bytes: bytes.length,
  files: files.length,
  uncompressed,
  inputs,
};
await writeFile(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(manifest));
