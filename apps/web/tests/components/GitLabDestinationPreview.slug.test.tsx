import { describe, expect, it } from 'vitest';

import { effectiveGitLabSlug } from '../../src/components/GitLabDestinationPreview';

describe('effectiveGitLabSlug', () => {
  it('normalizes a free-form repo name into a valid slug, else derives from the project name', () => {
    expect(effectiveGitLabSlug('My Landing!', '')).toBe('my-landing');
    expect(effectiveGitLabSlug(null, 'Untitled')).toBe('untitled');
  });
});
