// The composer's placeholder caret (OPEND-2698), pinned so a drift fails here
// before it reaches a screenshot — and the guarantee that the example rows the
// home used to show under the composer stay gone.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const homeHeroCss = readFileSync(
  new URL('../../src/styles/home/home-hero.css', import.meta.url),
  'utf8',
);

function declarations(selector: string): string {
  const cssWithoutComments = homeHeroCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const rulePattern = /([^{}]+)\{([^}]*)\}/g;
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = rulePattern.exec(cssWithoutComments)) !== null) {
    const selectors = (match[1] ?? '').split(',').map((item) => item.trim());
    if (selectors.includes(selector)) blocks.push(match[2] ?? '');
  }
  return blocks.join('\n');
}

describe('home hero — no example rows under the composer (2026-11-13)', () => {
  it('ships no rule for the removed example preset rows or prompt-example cards', () => {
    expect(homeHeroCss).not.toMatch(/\.home-hero__plugin-presets?[\s{.:,-]/);
    expect(homeHeroCss).not.toMatch(/\.home-hero__prompt-examples?[\s{.:,-]/);
    expect(homeHeroCss).not.toContain('plugin-preset-row');
  });
});

describe('home hero — placeholder caret', () => {
  it('OPEND-2698: the typewriter caret matches the native caret it stands in for', () => {
    const caret = declarations('.home-hero__carousel-caret');
    // Native Chromium caret on the 14px composer text: 1px wide, 17px tall
    // (font ascent + descent), in the editor's caret-color.
    expect(caret).toMatch(/width:\s*1px/);
    expect(caret).toMatch(/height:\s*17px/);
    expect(caret).toMatch(/align-self:\s*center/);
    expect(caret).toMatch(/background:\s*var\(--accent\)/);
    // No vertical margins: the height is explicit now, not derived from the
    // line box minus a margin — the old 3px pair is what shrank it to 14px.
    expect(caret).not.toMatch(/margin:\s*3px/);
    expect(caret).not.toMatch(/align-self:\s*stretch/);
    expect(caret).not.toMatch(/width:\s*1\.5px/);
    // Square ends, like the native caret — a 1px radius on a 1px bar rounds it off.
    expect(caret).not.toMatch(/border-radius/);
  });
});
