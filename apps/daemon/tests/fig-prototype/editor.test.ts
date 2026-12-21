import { expect, it } from 'vitest';
import { openPencilEndpoint } from '../../src/services/fig-prototype/editor.js';

it('uses an operator editor URL, distinguishing an unconfigured origin from an invalid setting', () => {
  expect(openPencilEndpoint('')).toBeUndefined();
  expect(openPencilEndpoint('https://editor.example')).toBe('https://editor.example/');
  expect(openPencilEndpoint('http://127.0.0.1:60944/')).toBe('http://127.0.0.1:60944/');
  for (const input of [
    '/editor',
    'data:text/html,editor',
    'file:///editor',
    'https://user:pass@editor.example',
    'https://editor.example/?room=example',
    'https://editor.example/#example',
  ]) {
    expect(openPencilEndpoint(input)).toBeNull();
  }
});
