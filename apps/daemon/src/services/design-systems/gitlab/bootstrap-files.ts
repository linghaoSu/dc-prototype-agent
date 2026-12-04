import {
  isTextDesignSystemPullFile,
  listUserDesignSystemFiles,
  readUserDesignSystemFileBytes,
} from '../../../design-systems/index.js';

/** One file of a design system's first Git tree. Text travels as a string, bytes as a Buffer. */
export type DesignSystemBootstrapFile = { name: string; content: string | Buffer };

/** Daemon-private sidecars that describe the catalogue copy, never the design system itself. */
const BOOTSTRAP_EXCLUDED_RE = /^(?:metadata\.json|\.od-generated\.json|\.od-catalogue-base\.json)$/u;

/**
 * The files a design system contributes to its ds-<id> repository's bootstrap
 * commit. Binary package files (icon fonts under `assets/`, logo PNGs) must
 * reach Git byte for byte: decoding them as UTF-8 and re-encoding the result
 * silently corrupts every one of them, and a teammate's clone then renders
 * `icons.css` against a font the browser refuses.
 */
export async function designSystemBootstrapFiles(
  root: string,
  designSystemId: string,
  title: string,
): Promise<DesignSystemBootstrapFile[]> {
  const id = `user:${designSystemId}`;
  const files = (await listUserDesignSystemFiles(root, id)) ?? [];
  const out: DesignSystemBootstrapFile[] = [];
  for (const file of files) {
    if (file.kind === 'folder') continue;
    if (BOOTSTRAP_EXCLUDED_RE.test(file.path) || file.path.startsWith('revisions/')) continue;
    const detail = await readUserDesignSystemFileBytes(root, id, file.path);
    if (!detail) continue;
    out.push({
      name: file.path,
      content: isTextDesignSystemPullFile(file.path) ? detail.bytes.toString('utf8') : detail.bytes,
    });
  }
  // The version publisher rewrites `manifest.json.version`; generated/imported
  // systems that do not have one yet still need a complete first Git tree.
  if (!out.some((file) => file.name === 'manifest.json')) {
    out.push({
      name: 'manifest.json',
      content: `${JSON.stringify({
        schemaVersion: 'od-design-system-project/v1',
        id: designSystemId,
        name: title,
        category: 'Custom',
        version: '0.0.0',
        files: { design: 'DESIGN.md', tokens: 'tokens.css' },
      }, null, 2)}\n`,
    });
  }
  return out;
}
