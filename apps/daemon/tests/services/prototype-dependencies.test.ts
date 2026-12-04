import { describe, expect, it, vi } from 'vitest';
import { createPrototypeFingerprinter, fingerprintPrototype, prototypeResources, resolvePrototypeResource } from '../../src/services/prototype-dependencies.js';

describe('actor-scoped prototype dependencies', () => {
  it('reuses bounded summaries within one scan with exactly the standalone dependency hashes', async () => {
    const files = new Map(Object.entries({
      'pages/a.html': '<script src="../assets/main.js"></script>',
      'pages/b.html': '<script src="../assets/main.js"></script>',
      'assets/main.js': 'import "./child.js"; fetch("./missing.json");',
      'assets/child.js': 'export const version=1;',
    }));
    const read = vi.fn(async (name: string) => files.has(name) ? Buffer.from(files.get(name)!) : null);
    const scan = createPrototypeFingerprinter(read), [a, b] = await Promise.all([scan('pages/a.html'), scan('pages/b.html')]);
    expect(read.mock.calls.filter(([name]) => name === 'assets/main.js')).toHaveLength(1);
    expect(read.mock.calls.filter(([name]) => name === 'assets/missing.json')).toHaveLength(1);
    expect(a).toEqual(await fingerprintPrototype('pages/a.html', read));
    expect(b).toEqual(await fingerprintPrototype('pages/b.html', read));
    files.set('assets/child.js', 'export const version=2;'); files.set('assets/missing.json', '{"ready":true}');
    const nextScan = createPrototypeFingerprinter(read);
    expect((await nextScan('pages/a.html'))!.digest).not.toBe(a!.digest);
    expect((await nextScan('pages/b.html'))!.digest).not.toBe(b!.digest);
  });
  it('counts memoized dependency bytes against each prototype limit', async () => {
    const read = async (name: string) => name.endsWith('.html') ? Buffer.from('<img src="/one.png"><img src="/two.png">') : Buffer.alloc(9 * 1024 * 1024);
    const scan = createPrototypeFingerprinter(read);
    await expect(scan('a.html')).rejects.toThrow('dependency size');
    await expect(scan('b.html')).rejects.toThrow('dependency size');
  });
  it('resolves local browser paths while rejecting hidden, escaping and encoded separator paths', () => {
    expect(resolvePrototypeResource('pages/orders.html', '../assets/main.css?v=1#part')).toBe('assets/main.css');
    expect(resolvePrototypeResource('pages/orders.html', '/assets/main.css')).toBe('assets/main.css');
    for (const resource of ['../../secret', '../.git/config', '//example.com/a', 'https://example.com/a', '%2fsecret', '%5csecret', '../%252e%252e/secret', '../%2e%2e/secret', 'bad%zz']) {
      expect(resolvePrototypeResource('pages/orders.html', resource)).toBeNull();
    }
  });
  it('tracks recursive CSS, module imports and missing images, deduplicates cycles and ignores navigation links', async () => {
    const files = new Map(Object.entries({
      'pages/a.html': '<link rel="stylesheet" href="../assets/a.css"><script type="module" src="../assets/a.js"></script><a href="b.html">B</a>',
      'assets/a.css': '@import "b.css";body{background:url("missing.png")}',
      'assets/b.css': '@import "a.css";',
      'assets/a.js': 'import "./b.js";import "some-package";',
      'assets/b.js': 'export {x} from "./a.js";export const x=1;',
    }));
    const read = vi.fn(async (name: string) => files.has(name) ? Buffer.from(files.get(name)!) : null);
    const first = (await fingerprintPrototype('pages/a.html', read))!;
    expect(first.files.map(row => row.file)).toEqual(['assets/a.css', 'assets/a.js', 'assets/b.css', 'assets/b.js', 'assets/missing.png', 'pages/a.html']);
    expect(read).toHaveBeenCalledTimes(6);
    files.set('pages/b.html', 'unrelated page');
    expect((await fingerprintPrototype('pages/a.html', read))!.digest).toBe(first.digest);
    files.set('assets/missing.png', 'now present');
    expect((await fingerprintPrototype('pages/a.html', read))!.digest).not.toBe(first.digest);
  });
  it('parses inline resources, local base URLs, srcset, poster and imports without fetching external resources', () => {
    expect(prototypeResources('pages/a.html', '<base href="../assets/"><style>body{background:url(bg.png)}</style><script>import "./a.js"</script><video poster="poster.png"></video><img srcset="small.png 1x, large.png 2x"><img src="https://example.com/remote.png">')).toEqual(['assets/poster.png', 'assets/small.png', 'assets/large.png', 'assets/bg.png', 'assets/a.js']);
  });
  it('has no cross-actor or stale missing-file cache', async () => {
    const a = await fingerprintPrototype('pages/a.html', async name => name === 'pages/a.html' ? Buffer.from('<img src="a.png">') : Buffer.from('actor a'));
    const b = await fingerprintPrototype('pages/a.html', async name => name === 'pages/a.html' ? Buffer.from('<img src="a.png">') : Buffer.from('actor b'));
    expect(a!.digest).not.toBe(b!.digest);
    expect(await fingerprintPrototype('pages/a.html', async () => null)).toBeNull();
  });
  it('bounds recursive local dependency scanning', async () => {
    await expect(fingerprintPrototype('pages/a.html', async name => Buffer.from(name === 'pages/a.html'
      ? Array.from({ length: 256 }, (_item, index) => `<img src="${index}.png">`).join('') : 'image'))).rejects.toThrow('dependency count');
  });
});
