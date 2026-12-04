import { describe, expect, it, vi } from 'vitest';
import { createComponentPreviewService } from '../../../src/services/design-runtime/component-preview.js';

describe('retired React component source preview', () => {
  it('refuses before acquiring project authority or reading source', async () => {
    const acquireAuthority = vi.fn();
    const service = createComponentPreviewService({ acquireAuthority });
    await expect(service.componentPreview('p', { sourcePath: 'src/Card.tsx', exportName: 'Card', props: {} })).rejects.toMatchObject({ code: 'CAPABILITY_RETIRED' });
    expect(acquireAuthority).not.toHaveBeenCalled();
  });
});
