// F14g §5.2 — the combine prompt is pure: verbatim bodies (no markup
// stripping), theirs first as the base, mine as reference, defined fallback for
// a missing request, optional designer's note, `<question-form>` disabled.

import { describe, expect, it } from 'vitest';

import { composeCombinePrompt, formatPromptWhen } from '../../src/services/gitlab/resolve-prompt.js';

describe('composeCombinePrompt (F14g §5.2)', () => {
  const now = Date.UTC(2026, 8, 14, 12);
  it('carries both bodies verbatim, team first, mine as reference, with the note', () => {
    const p = composeCombinePrompt({
      path: 'pages/index.html',
      theirs: { body: '**Add** a pricing table\n\n- under the hero', actor: 'Chen', at: Date.UTC(2026, 8, 10) },
      mine: { body: 'Make the hero bold. Use two columns.', actor: 'Linghao', at: now },
      note: 'keep the hero red',
      now,
    });
    expect(p.indexOf('Request behind the team version (Chen, Sep 10):')).toBeLessThan(p.indexOf("Request behind your teammate's work (Linghao, today):"));
    expect(p).toContain('"""**Add** a pricing table\n\n- under the hero"""'); // verbatim, markup kept
    expect(p).toContain('"""Make the hero bold. Use two columns."""');
    expect(p).toContain('The file on disk at `pages/index.html` is the\nteam version');
    expect(p).toContain('`.od/resolve/mine/pages/index.html` for reference only');
    expect(p).toContain('Write ONLY `pages/index.html`.');
    expect(p).toContain('<question-form> is disabled');
    expect(p.trimEnd().endsWith("[Designer's note for this redo: keep the hero red]")).toBe(true);
  });
  it('a side without a recorded request gets the defined fallback and Combine stays available', () => {
    const p = composeCombinePrompt({ path: 'index.html', theirs: { body: null, actor: null, at: null }, mine: { body: '  ', actor: 'U', at: null }, note: null, now });
    expect(p).toContain('Request behind the team version (earlier):\nNo request is recorded for this side; use the page at `index.html` as the source of truth');
    expect(p).toContain("Request behind your teammate's work (U, earlier):\nNo request is recorded for this side; use the page at `.od/resolve/mine/index.html`");
    expect(p).not.toContain("Designer's note");
  });
  it('formatPromptWhen: today vs a date', () => {
    expect(formatPromptWhen(now, now)).toBe('today');
    expect(formatPromptWhen(Date.UTC(2026, 0, 3), now)).toBe('Jan 3');
    expect(formatPromptWhen(null, now)).toBe('earlier');
  });
});
