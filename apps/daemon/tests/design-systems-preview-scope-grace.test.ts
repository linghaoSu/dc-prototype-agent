// #39 — a design-system preview scope keeps serving for a grace after it
// expires, so a picker left open past the hour swaps to the renewed scope
// while the thumbnails it already shows keep loading. `acquire` never hands
// a graced scope out again and `renew` cannot extend it; project previews
// (grace 0) keep their exact previous behaviour.

import { describe, expect, it } from 'vitest';
import { DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS } from '@open-design/contracts';
import { PROJECT_PREVIEW_SCOPE_TTL_MS, createProjectPreviewScopeRegistry } from '../src/services/project-preview-scopes.js';

const HOLDER = { kind: 'local' as const };

describe('preview scope registry grace', () => {
  it('serves an expired scope through the grace, hands out a fresh one on acquire, and forgets it after', () => {
    let now = 1_000_000;
    const registry = createProjectPreviewScopeRegistry({ now: () => now, graceMs: DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS });
    const first = registry.acquire('user:dce6', null, { holder: HOLDER });
    expect(registry.validate('user:dce6', first)).toBe(true);
    expect(registry.acquire('user:dce6', null, { holder: HOLDER })).toBe(first);

    now += PROJECT_PREVIEW_SCOPE_TTL_MS + 1;
    // Expired: still serves, still describable (the renewal route needs its holder and workspace) …
    expect(registry.validate('user:dce6', first)).toBe(true);
    expect(registry.describe('user:dce6', first)?.holder).toEqual(HOLDER);
    // … but is neither renewed in place nor reused.
    expect(registry.renew('user:dce6', first)).toBeUndefined();
    const second = registry.acquire('user:dce6', null, { holder: HOLDER });
    expect(second).not.toBe(first);
    expect(registry.validate('user:dce6', second)).toBe(true);
    expect(registry.renew('user:dce6', second)).toBe(now + PROJECT_PREVIEW_SCOPE_TTL_MS);

    now += DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS;
    expect(registry.validate('user:dce6', first)).toBe(false);
    expect(registry.describe('user:dce6', first)).toBeUndefined();
    expect(registry.validate('user:dce6', second)).toBe(true);
  });

  it('without a grace (project previews) an expired scope is gone at once', () => {
    let now = 1_000_000;
    const registry = createProjectPreviewScopeRegistry({ now: () => now });
    const scope = registry.acquire('p1', null, { holder: HOLDER });
    now += PROJECT_PREVIEW_SCOPE_TTL_MS;
    expect(registry.validate('p1', scope)).toBe(false);
    expect(registry.describe('p1', scope)).toBeUndefined();
  });
});
