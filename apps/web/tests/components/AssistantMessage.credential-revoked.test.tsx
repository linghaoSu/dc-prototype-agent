// @vitest-environment jsdom

/**
 * A run the daemon cancelled because the credential it used was disabled or
 * unbound (`cancelOrigin: credential_revoked`) is not "Stopped manually": the
 * turn says the credential stopped it and offers to bind another one. Any
 * other cancel keeps the plain stopped label and no card.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AssistantMessage } from '../../src/components/AssistantMessage';
import type { ChatMessage } from '../../src/types';

beforeAll(() => {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => store.delete(k),
      setItem: (k: string, v: string) => store.set(k, v),
    },
  });
});

afterEach(cleanup);

function canceled(cancelOrigin: ChatMessage['cancelOrigin']): ChatMessage {
  return {
    id: 'msg-canceled',
    role: 'assistant',
    content: 'Working on the hero section…',
    runStatus: 'canceled',
    cancelOrigin,
    startedAt: 1700000000,
    endedAt: 1700000005,
    events: [{ kind: 'text', text: 'Working on the hero section…' }] as ChatMessage['events'],
    producedFiles: [],
  } as ChatMessage;
}

describe('AssistantMessage · run stopped by a revoked credential', () => {
  it('explains the credential stopped the run and offers to bind another', () => {
    const onBindCredential = vi.fn();
    render(<AssistantMessage message={canceled('credential_revoked')} streaming={false} projectId="p1" onBindCredential={onBindCredential} />);
    const card = screen.getByTestId('chat-credential-revoked');
    expect(card.textContent).toContain('The credential this run used was disabled or unbound');
    expect(screen.queryByText('Stopped manually')).toBeNull();
    fireEvent.click(screen.getByTestId('chat-credential-revoked-bind'));
    expect(onBindCredential).toHaveBeenCalledTimes(1);
  });

  it('a user stop keeps the plain stopped turn', () => {
    render(<AssistantMessage message={canceled('user_stop')} streaming={false} projectId="p1" onBindCredential={vi.fn()} />);
    expect(screen.queryByTestId('chat-credential-revoked')).toBeNull();
  });
});
