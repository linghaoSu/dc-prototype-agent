import { describe, expect, it } from 'vitest';
import { CHAT_ATTACHMENTS_DIR, attachmentTimestamp, chatAttachmentUploadName } from '../src/runtime/chat-attachments.js';

const now = new Date(2026, 10, 16, 9, 5, 7);

describe('chat attachment naming', () => {
  it('stores attachments in attachments/', () => {
    expect(CHAT_ATTACHMENTS_DIR).toBe('attachments');
  });

  it('keeps a real file name', () => {
    expect(chatAttachmentUploadName('首页线框.png', 'image/png', now)).toBe('首页线框.png');
    expect(chatAttachmentUploadName('brief.pdf', 'application/pdf', now)).toBe('brief.pdf');
    expect(chatAttachmentUploadName('image-wall.png', 'image/png', now)).toBe('image-wall.png');
  });

  it('names a pasted image with only a generic name pasted-YYYYMMDD-HHMMSS', () => {
    expect(attachmentTimestamp(now)).toBe('20261116-090507');
    expect(chatAttachmentUploadName('image.png', 'image/png', now)).toBe('pasted-20261116-090507.png');
    expect(chatAttachmentUploadName('image-3.jpeg', 'image/jpeg', now)).toBe('pasted-20261116-090507.jpeg');
    expect(chatAttachmentUploadName('clipboard-screenshot-1731740000.png', 'image/png', now)).toBe('pasted-20261116-090507.png');
  });

  it('takes the extension from the MIME type when the name has none', () => {
    expect(chatAttachmentUploadName('', 'image/webp', now)).toBe('pasted-20261116-090507.webp');
    expect(chatAttachmentUploadName('blob', 'image/jpeg', now)).toBe('pasted-20261116-090507.jpg');
    expect(chatAttachmentUploadName(undefined, undefined, now)).toBe('pasted-20261116-090507.png');
  });
});
