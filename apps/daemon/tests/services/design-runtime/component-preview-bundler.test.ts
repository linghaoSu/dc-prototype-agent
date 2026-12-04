import { describe, expect, it, vi } from 'vitest';
import { bundleComponentPreview } from '../../../src/services/design-runtime/preview-bundler.js';

describe('retired React component bundler', () => {
  it('cannot be called internally to execute or compile JSX', async () => {
    const readProjectSource = vi.fn();
    await expect(bundleComponentPreview({ sourcePath: 'Card.tsx', sourceText: 'throw new Error("executed")', exportName: 'Card', props: {}, callbacks: [] }, { readProjectSource })).rejects.toMatchObject({ code: 'CAPABILITY_RETIRED' });
    expect(readProjectSource).not.toHaveBeenCalled();
  });
});
