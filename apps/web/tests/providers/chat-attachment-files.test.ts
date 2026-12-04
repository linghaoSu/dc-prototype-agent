// Chat attachments are renamed for upload only when the browser gave them a
// generic clipboard name; a file with a real name is passed through as is.
import { describe, expect, it } from 'vitest';
import { prepareChatAttachmentFiles } from '../../src/providers/registry';

describe('prepareChatAttachmentFiles', () => {
  const now = new Date(2026, 10, 16, 14, 30, 0);

  it('gives a pasted image a dated name and keeps its bytes and type', async () => {
    const pasted = new File(['pixels'], 'image.png', { type: 'image/png' });
    const [renamed] = prepareChatAttachmentFiles([pasted], now);
    expect(renamed!.name).toBe('pasted-20261116-143000.png');
    expect(renamed!.type).toBe('image/png');
    expect(await renamed!.text()).toBe('pixels');
  });

  it('passes a named file through untouched', () => {
    const named = new File(['x'], 'mood board.jpg', { type: 'image/jpeg' });
    expect(prepareChatAttachmentFiles([named], now)[0]).toBe(named);
  });
});
