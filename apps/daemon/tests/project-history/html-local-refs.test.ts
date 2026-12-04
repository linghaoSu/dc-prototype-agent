import { describe, expect, it } from 'vitest';
import { cssLocalRefs, htmlLocalRefs } from '../../src/services/project-history/html-local-refs.js';

describe('htmlLocalRefs', () => {
  it('lists the local stylesheets, scripts and images a page needs, relative to the page', () => {
    const html = `<link rel="stylesheet" href="./app-shell.css"><link href="tokens.css?v=2">
      <script src="./assets/jf.js"></script><img src="assets/logo/a.svg" srcset="assets/a@2x.png 2x, assets/a@3x.png 3x">
      <a href="index.html">x</a><a href="#top">t</a><img src="https://cdn.example.com/x.png"><img src="data:image/png;base64,AA">
      <style>.h{background:url('img/bg.png')}</style>`;
    expect(htmlLocalRefs('pipeline-edit.html', html).sort()).toEqual([
      'app-shell.css', 'assets/a@2x.png', 'assets/a@3x.png', 'assets/jf.js', 'assets/logo/a.svg', 'img/bg.png', 'index.html', 'tokens.css',
    ]);
  });

  it('resolves against a nested page and never leaves the project', () => {
    expect(htmlLocalRefs('pages/a.html', '<link href="../shared.css"><link href="../../etc/passwd"><script src="/abs.js"></script>')).toEqual(['shared.css']);
  });

  it('follows css url() and @import', () => {
    expect(cssLocalRefs('styles/app.css', `@import "tokens.css"; .i{background:url(../icons/a.svg)}`).sort()).toEqual(['icons/a.svg', 'styles/tokens.css']);
  });
});
