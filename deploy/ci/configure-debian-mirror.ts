import fs from 'node:fs';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';

/** Keep Debian's suites, components and archive signing keys; change only URIs. */
export function configureDebianMirror(sourceFile: string, caBundle: string, aptConfigFile: string): void {
  const source = fs.readFileSync(sourceFile, 'utf8');
  const updated = source.replace(/^URIs:([ \t]+)https?:\/\/deb\.debian\.org\/(debian(?:-security)?)\/?([ \t]*)$/gm, 'URIs:$1https://deb.debian.org/$2$3');
  const uris = updated.split('\n').filter(line => line.startsWith('URIs:'));
  if (!uris.length || uris.some(line => !/^URIs:[ \t]+https:\/\/deb\.debian\.org\/debian(?:-security)?[ \t]*$/.test(line))) {
    throw new Error('unsupported Debian source URIs');
  }
  // Official Node slim images remove ca-certificates. Bootstrap HTTPS trust
  // from Node's bundled Mozilla roots until the signed Debian package installs.
  if (!fs.existsSync(caBundle) || fs.statSync(caBundle).size === 0) {
    fs.mkdirSync(path.dirname(caBundle), { recursive: true });
    fs.writeFileSync(caBundle, rootCertificates.join('\n') + '\n', { mode: 0o644 });
  }
  // APT's default system trust lookup is incomplete when the CA package was
  // purged. Explicitly load this PEM bundle without disabling TLS verification.
  fs.mkdirSync(path.dirname(aptConfigFile), { recursive: true });
  fs.writeFileSync(aptConfigFile, `Acquire::https::CAInfo ${JSON.stringify(caBundle)};\n`, { mode: 0o644 });
  fs.writeFileSync(sourceFile, updated);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  configureDebianMirror(process.argv[2] ?? '/etc/apt/sources.list.d/debian.sources', process.argv[3] ?? '/etc/ssl/certs/ca-certificates.crt', process.argv[4] ?? '/etc/apt/apt.conf.d/90design-loom-mirror-ca');
}
