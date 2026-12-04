// @vitest-environment jsdom
// H3 — "+" → start from a template page: the picker lists the current design
// system's template pages, picking one stages a chip, the send carries
// `designTemplate`, and the viewer's "switch template page…" intent reopens
// the picker with the page's current template marked.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesignTemplatePagesResponse } from '@open-design/contracts';

import { ChatComposer } from '../../src/components/ChatComposer';
import { I18nProvider } from '../../src/i18n';
import { requestDesignTemplatePick } from '../../src/runtime/design-template-intent';
import { typeAndSettle } from '../helpers/lexical-composer';

const TEMPLATES: DesignTemplatePagesResponse = {
  designSystemId: 'user:dce6',
  templates: [
    { id: 'app', displayName: '告警策略', page: 'preview/app.html', kind: 'list', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app.html' },
    { id: 'app-create', displayName: '创建命名空间', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred', previewUrl: '/api/design-systems/user%3Adce6/static/preview/app-create.html' },
  ],
};

let templateCalls: string[] = [];

beforeEach(() => {
  templateCalls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url === '/api/plugins') return json({ plugins: [] });
    if (url === '/api/skills') return json({ skills: [] });
    if (url === '/api/design-systems/user%3Adce6/templates') {
      templateCalls.push(url);
      return json(TEMPLATES);
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderComposer(overrides: Partial<ComponentProps<typeof ChatComposer>> = {}) {
  const onSend = vi.fn();
  render(
    <I18nProvider initial="zh-CN">
      <ChatComposer
        projectId="project-1"
        projectFiles={[]}
        streaming={false}
        onEnsureProject={async () => 'project-1'}
        onSend={onSend}
        onStop={vi.fn()}
        skills={[]}
        currentDesignSystemId="user:dce6"
        {...overrides}
      />
    </I18nProvider>,
  );
  return { onSend };
}

async function flushMounts() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('ChatComposer — start from a template page', () => {
  it('lists the design system’s template pages, stages the pick, and sends designTemplate', async () => {
    const { onSend } = renderComposer();
    await flushMounts();

    fireEvent.click(screen.getByTestId('chat-plus-trigger'));
    fireEvent.click(screen.getByTestId('composer-plus-template'));
    await waitFor(() => expect(templateCalls).toHaveLength(1));
    const cards = await screen.findAllByTestId('template-picker-card');
    expect(cards.map((card) => card.getAttribute('data-template-id'))).toEqual(['app', 'app-create']);
    fireEvent.click(cards[1]!);
    fireEvent.click(screen.getByTestId('template-picker-use'));

    await waitFor(() => expect(screen.queryByTestId('template-picker')).toBeNull());
    expect(screen.getByTestId('staged-template').textContent).toContain('样板页 · 创建命名空间');

    await typeAndSettle('做一个创建集群的表单页');
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[3]?.designTemplate).toEqual({ designSystemId: 'user:dce6', templateId: 'app-create' });
    // The staged template is a one-send thing.
    await waitFor(() => expect(screen.queryByTestId('staged-template')).toBeNull());
  });

  it('removes the staged template and then sends without it', async () => {
    const { onSend } = renderComposer();
    await flushMounts();
    fireEvent.click(screen.getByTestId('chat-plus-trigger'));
    fireEvent.click(screen.getByTestId('composer-plus-template'));
    fireEvent.click((await screen.findAllByTestId('template-picker-card'))[0]!);
    fireEvent.click(screen.getByTestId('template-picker-use'));
    await screen.findByTestId('staged-template');
    fireEvent.click(screen.getByLabelText('移除 告警策略'));
    await waitFor(() => expect(screen.queryByTestId('staged-template')).toBeNull());

    await typeAndSettle('随便');
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[3]?.designTemplate).toBeUndefined();
  });

  it('opens the picker from the viewer’s switch intent with the current template marked', async () => {
    renderComposer();
    await flushMounts();
    act(() => { requestDesignTemplatePick({ currentTemplateId: 'app' }); });
    const cards = await screen.findAllByTestId('template-picker-card');
    expect(cards[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('template-picker-use').textContent).toBe('换成这张样板页');
  });

  it('hides the entry when the project has no design system', async () => {
    renderComposer({ currentDesignSystemId: null });
    await flushMounts();
    fireEvent.click(screen.getByTestId('chat-plus-trigger'));
    expect(screen.queryByTestId('composer-plus-template')).toBeNull();
  });
});
