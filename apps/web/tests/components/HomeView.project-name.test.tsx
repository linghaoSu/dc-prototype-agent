// @vitest-environment jsdom

// Home could only name a new project after the plugin or the prompt head, so a
// user who wanted "推理控制台原型" got "这是前端已经实现的功能". The composer row
// now carries an optional project name; left empty, the automatic name stays.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../src/components/home-hero/PlaceholderCarousel', () => ({
  PlaceholderCarousel: () => null,
}));

vi.mock('../../src/collab/useWorkspaceContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/collab/useWorkspaceContext')>();
  return {
    ...actual,
    useWorkspaceContext: () => ({ context: null, loading: false, failure: 'unsupported' as const }),
  };
});

import { HomeView } from '../../src/components/HomeView';
import { I18nProvider } from '../../src/i18n';
import { writeHomeGuideStage } from '../../src/components/home-hero/firstRunGuide';
import { setHomeHeroPrompt } from '../helpers/home-hero-lexical';

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  window.localStorage.clear();
});

function renderHome(onSubmit: (payload: unknown) => Promise<boolean>) {
  writeHomeGuideStage('done');
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    if (typeof url === 'string' && url === '/api/plugins') {
      return new Response(JSON.stringify({ plugins: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
  return render(
    <I18nProvider initial="en">
      <HomeView projects={[]} onSubmit={onSubmit} onOpenProject={() => undefined} />
    </I18nProvider>,
  );
}

describe('Home project name', () => {
  it('sends the name the user typed with the first prompt', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    renderHome(onSubmit);

    await screen.findByTestId('home-hero-input');
    setHomeHeroPrompt('这是前端已经实现的功能，基于已有内容创建原型');
    fireEvent.click(await screen.findByTestId('home-project-name-trigger'));
    const field = await screen.findByTestId('home-project-name-input');
    fireEvent.change(field, { target: { value: '推理控制台原型 ' } });
    fireEvent.blur(field);
    expect(screen.getByTestId('home-project-name-trigger')).toHaveTextContent('推理控制台原型');
    fireEvent.click(await screen.findByTestId('home-hero-submit'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      projectName: '推理控制台原型',
    }));
  });

  it('leaves the name to the automatic derivation when the field stays empty', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    renderHome(onSubmit);

    await screen.findByTestId('home-hero-input');
    setHomeHeroPrompt('Build a launch dashboard');
    expect(screen.getByTestId('home-project-name-trigger')).toHaveTextContent('Automatic');
    fireEvent.click(await screen.findByTestId('home-hero-submit'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty('projectName');
  });

  it('keeps what the user typed in the field and commits only when they finish', async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    renderHome(onSubmit);

    await screen.findByTestId('home-hero-input');
    fireEvent.click(await screen.findByTestId('home-project-name-trigger'));
    const field = await screen.findByTestId('home-project-name-input') as HTMLInputElement;
    fireEvent.change(field, { target: { value: '  ' } });
    // Typing spaces must not snap the field back to empty under the caret.
    expect(field.value).toBe('  ');
    fireEvent.change(field, { target: { value: '  Q4 dashboard' } });
    expect(field.value).toBe('  Q4 dashboard');
    fireEvent.keyDown(field, { key: 'Escape' });
    // Escape abandons the edit: nothing was committed yet.
    expect(screen.getByTestId('home-project-name-trigger')).toHaveTextContent('Automatic');

    fireEvent.click(screen.getByTestId('home-project-name-trigger'));
    const again = await screen.findByTestId('home-project-name-input') as HTMLInputElement;
    fireEvent.change(again, { target: { value: '   ' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect(screen.getByTestId('home-project-name-trigger')).toHaveTextContent('Automatic');
  });
});

