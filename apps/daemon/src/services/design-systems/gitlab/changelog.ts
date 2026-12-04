/**
 * `CHANGELOG.md` of a design-system package at version-proposal time.
 *
 * An update prepared before a version number is chosen (for example the
 * Sketch update run) writes its entry as an Unreleased section: the first
 * `## ` section of the file, headed `## Unreleased` or `## [Unreleased]` (any
 * case, optionally followed by text such as `— Sketch a → b`). Proposing
 * version `v` folds that section into `## v`: its text follows the proposer's
 * notes, and it becomes the release notes when the proposer gave none. A
 * changelog whose first section is not Unreleased gets a new `## v` section
 * before its first section, as before. Text between the `# Changelog` title
 * and the first section (an introduction) stays where it is.
 */

const UNRELEASED_HEADING = /^##[ \t]+\[?unreleased\]?(?![\p{L}\p{N}])[^\n]*$/iu;

export interface FoldedChangelog {
  /** The whole new `CHANGELOG.md`. */
  content: string;
  /** Notes for the version: the proposer's, else the folded Unreleased text. */
  notes: string;
}

export function foldChangelogForVersion(previousContent: string | null, version: string, proposerNotes: string): FoldedChangelog {
  const text = (previousContent ?? '').replace(/\r\n/gu, '\n');
  const body = text.replace(/^# Changelog[ \t]*\n+/u, '');
  const notes = proposerNotes.trim();
  const firstSection = body.search(/^## /mu);
  const preamble = firstSection === -1 ? body.trim() : body.slice(0, firstSection).trim();
  let sections = firstSection === -1 ? '' : body.slice(firstSection);
  let unreleased = '';
  const headingEnd = sections.indexOf('\n');
  const heading = headingEnd === -1 ? sections : sections.slice(0, headingEnd);
  if (sections && UNRELEASED_HEADING.test(heading)) {
    const after = headingEnd === -1 ? '' : sections.slice(headingEnd + 1);
    const next = after.search(/^## /mu);
    unreleased = (next === -1 ? after : after.slice(0, next)).trim();
    sections = next === -1 ? '' : after.slice(next);
  }
  const parts = [notes, unreleased].filter((part) => part.length > 0);
  const entry = `## ${version}\n\n${parts.map((part) => `${part}\n\n`).join('')}`;
  return {
    content: `# Changelog\n\n${preamble ? `${preamble}\n\n` : ''}${entry}${sections}`.replace(/\n{3,}/gu, '\n\n'),
    notes: notes || unreleased,
  };
}
