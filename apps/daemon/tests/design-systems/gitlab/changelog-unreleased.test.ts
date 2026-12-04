// CHANGELOG.md at version-proposal time: a leading `## Unreleased` section
// (written by the Sketch update run) becomes the version's section.

import { describe, expect, it } from 'vitest';

import { foldChangelogForVersion } from '../../../src/services/design-systems/gitlab/changelog.js';

describe('foldChangelogForVersion', () => {
  it('adds a version section on top when there is no Unreleased section (unchanged behaviour)', () => {
    expect(foldChangelogForVersion(null, '1.0.0', '')).toEqual({ content: '# Changelog\n\n## 1.0.0\n\n', notes: '' });
    expect(foldChangelogForVersion('# Changelog\n\n## 1.0.0\n\nFirst.\n', '1.1.0', 'Second.')).toEqual({
      content: '# Changelog\n\n## 1.1.0\n\nSecond.\n\n## 1.0.0\n\nFirst.\n',
      notes: 'Second.',
    });
  });

  it('folds a leading Unreleased section into the version and uses it as the notes', () => {
    const previous = '# Changelog\n\n## Unreleased — Sketch dce6-20261104 → dce6-20261112\n\n### Tokens\n\n| token | old | new |\n|---|---|---|\n| --accent | #226BDB | #1F66D1 |\n\n## 1.0.0\n\nFirst.\n';
    const folded = foldChangelogForVersion(previous, '1.1.0', '');
    expect(folded.content).toBe('# Changelog\n\n## 1.1.0\n\n### Tokens\n\n| token | old | new |\n|---|---|---|\n| --accent | #226BDB | #1F66D1 |\n\n## 1.0.0\n\nFirst.\n');
    expect(folded.notes).toBe('### Tokens\n\n| token | old | new |\n|---|---|---|\n| --accent | #226BDB | #1F66D1 |');
  });

  it('keeps the proposer notes first and the Unreleased text after them', () => {
    const folded = foldChangelogForVersion('# Changelog\n\n## unreleased\n\nTokens moved.\n', '2', 'Reviewed by design.');
    expect(folded).toEqual({ content: '# Changelog\n\n## 2\n\nReviewed by design.\n\nTokens moved.\n\n', notes: 'Reviewed by design.' });
  });

  it('leaves an Unreleased section that is not the first one alone', () => {
    const previous = '# Changelog\n\n## 1.0.0\n\nFirst.\n\n## Unreleased\n\nOld.\n';
    expect(foldChangelogForVersion(previous, '1.1.0', '').content).toBe('# Changelog\n\n## 1.1.0\n\n## 1.0.0\n\nFirst.\n\n## Unreleased\n\nOld.\n');
  });

  it('accepts the Keep a Changelog spelling ## [Unreleased]', () => {
    expect(foldChangelogForVersion('# Changelog\n\n## [Unreleased]\n\nA.\n\n## [1.0.0] - 2026-11-01\n\nB.\n', '1.1.0', '')).toEqual({
      content: '# Changelog\n\n## 1.1.0\n\nA.\n\n## [1.0.0] - 2026-11-01\n\nB.\n',
      notes: 'A.',
    });
  });

  it('keeps an introduction between the title and the first section, and folds an Unreleased section after it', () => {
    const previous = '# Changelog\n\nAll notable changes to this design system.\n\n## Unreleased\n\nA.\n\n## 1.0.0\n\nB.\n';
    expect(foldChangelogForVersion(previous, '1.1.0', '').content).toBe('# Changelog\n\nAll notable changes to this design system.\n\n## 1.1.0\n\nA.\n\n## 1.0.0\n\nB.\n');
    expect(foldChangelogForVersion('# Changelog\n\nIntro.\n', '1.0.0', 'First.').content).toBe('# Changelog\n\nIntro.\n\n## 1.0.0\n\nFirst.\n\n');
  });

  it('does not take a heading that only starts with the word for an Unreleased section', () => {
    expect(foldChangelogForVersion('# Changelog\n\n## Unreleasedx\n\nA.\n', '2', '').content).toBe('# Changelog\n\n## 2\n\n## Unreleasedx\n\nA.\n');
  });

  it('reads a file without the # Changelog title', () => {
    expect(foldChangelogForVersion('## Unreleased\n\nA.\n', '2', '')).toEqual({ content: '# Changelog\n\n## 2\n\nA.\n\n', notes: 'A.' });
  });

  it('reads CRLF changelogs', () => {
    expect(foldChangelogForVersion('# Changelog\r\n\r\n## Unreleased\r\n\r\nA.\r\n', '3', '').notes).toBe('A.');
  });
});
