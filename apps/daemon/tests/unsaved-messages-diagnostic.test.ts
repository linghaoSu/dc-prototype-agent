import { describe, expect, it } from 'vitest';

import { unsavedMessagesDiagnostic } from '../src/services/unsaved-messages-diagnostic.js';

describe('unsaved messages run diagnostic', () => {
  it('names the messages the client could not save; nothing for an empty or malformed list', () => {
    expect(unsavedMessagesDiagnostic(['m1', 'm2', 'm1'])).toEqual({ type: 'conversation_messages_unsaved', count: 2, messageIds: ['m1', 'm2'] });
    expect(unsavedMessagesDiagnostic([])).toBeNull();
    expect(unsavedMessagesDiagnostic(undefined)).toBeNull();
    expect(unsavedMessagesDiagnostic(['', 3, null])).toBeNull();
    const many = Array.from({ length: 80 }, (_, i) => `m${i}`);
    expect(unsavedMessagesDiagnostic(many)).toMatchObject({ count: 80, messageIds: many.slice(0, 50) });
  });
});
