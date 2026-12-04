// @vitest-environment jsdom
/**
 * F13a §6.5 · a media task that failed because the user's hub account holds no
 * `MEDIA_API_KEY:<id>` (daemon `nextStep: 'add-account-key'`) renders
 * "Add {provider} key" in the failed cell instead of Retry — retrying cannot
 * help until the key exists — and the click lands on Account & keys with the
 * secret name. Without the handler, or for any other next step, the cell keeps
 * today's failed / retry shape.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { PersistedAgentEvent, ProjectMediaTask } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ImageRow } from '../../../src/components/chat/primitives/ImageRow';
import { buildTurnBlocks } from '../../../src/runtime/chat/build-turn-blocks';
import type { ImageRow as ImageRowData } from '../../../src/runtime/chat/contract';

afterEach(cleanup);
const render = (ui: ReactElement) => rtlRender(<I18nProvider initial="en">{ui}</I18nProvider>);

const row = (cell: NonNullable<ImageRowData['cells']>[number]): ImageRowData => ({
  kind: 'image', id: 'media-task:t1', surface: 'image', total: 1, done: 0, failed: 1, thumbs: [],
  cells: [cell], pending: false, elapsedMs: null,
});

describe('failed media cell · add-account-key', () => {
  it('renders "Add openai key" and calls onAddAccountKey with the secret name', () => {
    const onAdd = vi.fn();
    const onRetry = vi.fn();
    render(<ImageRow row={row({ taskId: 't1', status: 'failed', nextStep: 'add-account-key', secretName: 'MEDIA_API_KEY:openai', providerId: 'openai' })} onRetry={onRetry} onAddAccountKey={onAdd} />);
    const cta = screen.getByTestId('chat-media-add-account-key');
    expect(cta.textContent).toContain('Add openai key');
    fireEvent.click(cta);
    expect(onAdd).toHaveBeenCalledWith('MEDIA_API_KEY:openai');
    expect(onRetry).not.toHaveBeenCalled();
    expect(document.querySelector('[data-image-cell="failed"]')?.getAttribute('data-fail-state')).toBe('add-account-key');
  });

  it('falls back to Retry when no handler is wired, and for any other next step', () => {
    const onRetry = vi.fn();
    const { unmount } = render(<ImageRow row={row({ taskId: 't1', status: 'failed', nextStep: 'add-account-key', secretName: 'MEDIA_API_KEY:openai' })} onRetry={onRetry} />);
    expect(screen.queryByTestId('chat-media-add-account-key')).toBeNull();
    expect(document.querySelector('[data-image-cell="failed"]')?.getAttribute('data-fail-state')).toBe('retryable');
    unmount();
    render(<ImageRow row={row({ taskId: 't1', status: 'failed', nextStep: 'retry-later' })} onRetry={onRetry} onAddAccountKey={vi.fn()} />);
    expect(screen.queryByTestId('chat-media-add-account-key')).toBeNull();
  });

  it('buildTurnBlocks carries nextStep / secretName / providerId from the task error into the cell, names only', () => {
    const events: PersistedAgentEvent[] = [
      { kind: 'tool_use', id: 'g1', name: 'Bash', input: { command: 'od media generate --surface image --model custom-image --prompt x' }, startedAt: 0 },
      { kind: 'tool_result', toolUseId: 'g1', content: JSON.stringify({ status: 'failed', error: { code: 'SECRET_MISSING' } }), isError: false, completedAt: 1200 },
    ];
    const task: ProjectMediaTask = {
      taskId: 't1', runId: 'r1', status: 'failed', startedAt: 1, endedAt: 2, elapsed: 1, surface: 'image', model: 'custom-image',
      progress: [], progressCount: 0,
      error: { message: 'no hub secret is set for MEDIA_API_KEY:custom-image', status: 424, code: 'SECRET_MISSING', nextStep: 'add-account-key', details: { name: 'MEDIA_API_KEY:custom-image', providerId: 'custom-image' } },
    };
    const built = buildTurnBlocks({ events, mediaTasks: [task], runStatus: 'succeeded' });
    const cells = JSON.stringify(built);
    expect(cells).toContain('"nextStep":"add-account-key"');
    expect(cells).toContain('"secretName":"MEDIA_API_KEY:custom-image"');
    expect(cells).toContain('"providerId":"custom-image"');
    expect(cells).not.toContain('no hub secret is set');
  });
});
