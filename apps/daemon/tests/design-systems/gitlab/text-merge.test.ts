import { expect, it } from 'vitest';

import { mergeText } from '../../../src/services/design-systems/gitlab/text-merge.js';

const base = 'a\nb\nc\nd\ne\nf\n';

it('takes the only side that changed', () => {
  expect(mergeText(base, base, 'x\n')).toEqual({ ok: true, text: 'x\n' });
  expect(mergeText(base, 'y\n', base)).toEqual({ ok: true, text: 'y\n' });
});

it('combines changes separated by an unchanged line', () => {
  expect(mergeText(base, 'A\nb\nc\nd\ne\nf\n', 'a\nb\nc\nD\ne\nf\n')).toEqual({ ok: true, text: 'A\nb\nc\nD\ne\nf\n' });
  expect(mergeText(base, 'a\nb\nc\nd\ne\nf\ng\n', 'z\na\nb\nc\nd\ne\nf\n')).toEqual({ ok: true, text: 'z\na\nb\nc\nd\ne\nf\ng\n' });
});

it('accepts the identical change made on both sides', () => {
  expect(mergeText(base, 'a\nB\nc\nd\ne\nf\n', 'a\nB\nc\nd\ne\nF\n')).toEqual({ ok: true, text: 'a\nB\nc\nd\ne\nF\n' });
});

it('reports overlapping or touching changes as a conflict', () => {
  expect(mergeText(base, 'a\nX\nc\nd\ne\nf\n', 'a\nY\nc\nd\ne\nf\n')).toEqual({ ok: false });
  expect(mergeText(base, 'a\nX\nc\nd\ne\nf\n', 'a\nb\nY\nd\ne\nf\n')).toEqual({ ok: false });
  expect(mergeText(base, 'a\nb\nINS1\nc\nd\ne\nf\n', 'a\nb\nINS2\nc\nd\ne\nf\n')).toEqual({ ok: false });
});

it('handles text without a trailing newline and deletions', () => {
  expect(mergeText('one\ntwo\nthree', 'one\nthree', 'one\ntwo\nthree!')).toEqual({ ok: false });
  expect(mergeText('one\ntwo\nthree\nfour', 'two\nthree\nfour', 'one\ntwo\nthree\nfour!')).toEqual({ ok: true, text: 'two\nthree\nfour!' });
});
