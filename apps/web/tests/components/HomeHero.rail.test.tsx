// @vitest-environment jsdom
import { homeTemplateTrigger } from '../helpers/home-template-picker';
//
// Stage B of plugin-driven-flow-plan — Home intent tabs / shortcuts.
// Covers:
//   - Every chip in the catalog renders with its test id.
//   - Clicking a chip forwards the full chip descriptor to onPickChip
//     so the dispatcher in HomeView can route to the right flow.
//   - The active + pending UI states light up the right chip and
//     disable all chips while a plugin is mid-apply.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstalledPluginRecord } from '@open-design/contracts';
import { automaticStrategyTaskProfileForRouteId } from '@open-design/contracts';

vi.mock('../../src/components/home-hero/PlaceholderCarousel', () => ({
  PlaceholderCarousel: () => null,
}));

import { HomeHero } from '../../src/components/HomeHero';
import {
  HOME_HERO_CHIPS,
  findChip,
  orderedCreateChips,
} from '../../src/components/home-hero/chips';

afterEach(() => {
  cleanup();
});

function makePlugin(
  id: string,
  mode: string,
  title = id,
  extraTags: string[] = [],
  options: { query?: string | null } = {},
): InstalledPluginRecord {
  return {
    id,
    title,
    version: '1.0.0',
    sourceKind: 'bundled',
    source: '/tmp',
    trust: 'bundled',
    capabilitiesGranted: ['prompt:inject'],
    manifest: {
      name: id,
      version: '1.0.0',
      title,
      description: 'Plugin preset fixture',
      tags: [mode, ...extraTags],
      od: {
        mode,
        useCase: {
          ...(options.query !== null
            ? { query: options.query ?? `Create with {{topic}} using ${title}` }
            : {}),
        },
        inputs: [
          {
            name: 'topic',
            label: 'Topic',
            type: 'text',
            default: 'a focused brief',
          },
        ],
        preview: { type: 'image', poster: '/preview.png' },
      },
    },
    fsPath: '/tmp',
    installedAt: 0,
    updatedAt: 0,
  };
}

function renderHero(overrides: Partial<React.ComponentProps<typeof HomeHero>> = {}) {
  const onPickChip = vi.fn();
  const onPickPlugin = vi.fn();
  const onOpenPluginDetails = vi.fn();
  const onClearActiveChip = vi.fn();
  render(
    <HomeHero
      prompt=""
      onPromptChange={() => undefined}
      onSubmit={() => undefined}
      activePluginTitle={null}
      activeChipId={null}
      onClearActivePlugin={() => undefined}
      pluginOptions={[]}
      pluginsLoading={false}
      pendingPluginId={null}
      pendingChipId={null}
      onPickPlugin={onPickPlugin}
      onOpenPluginDetails={onOpenPluginDetails}
      onPickChip={onPickChip}
      onClearActiveChip={onClearActiveChip}
      contextItemCount={0}
      error={null}
      {...overrides}
    />,
  );
  return { onPickChip, onPickPlugin, onOpenPluginDetails, onClearActiveChip };
}

function typePill(chipId: string): HTMLElement | null {
  if (!screen.queryByTestId('home-hero-template-menu')) fireEvent.click(homeTemplateTrigger());
  return screen.queryByTestId('home-hero-template-menu')?.querySelector(`[data-chip="${chipId}"]`) ?? null;
}

function pickTemplate(chipId: string) {
  const option = typePill(chipId);
  if (!option) throw new Error(`No type option for ${chipId}`);
  fireEvent.click(option);
}

describe('HomeHero intent rail', () => {
  it('offers every creation type in the dropdown', () => {
    renderHero();
    // The row is a curated entry set, not the whole create catalog (product,
    // 2026-08-31). Everything else — Brand Kit's own action, the migrate
    // shortcuts, and the create scenarios that left the row — is reached from
    // the Brand Kit tab, the Extensions tab, and the composer + menu.
    // OPEND-3146 (2026-09-16): three entry types inline plus every other
    // create type behind 更多.
    const reachable = new Set([
      'prototype', 'deck', 'document',
      'image', 'hyperframes', 'web-clone', 'video', 'audio', 'live-artifact', 'webgl',
    ]);
    for (const chip of HOME_HERO_CHIPS) {
      const wedge = typePill(chip.id);
      if (reachable.has(chip.id)) {
        expect(wedge).toBeTruthy();
      } else {
        expect(wedge).toBeNull();
      }
    }
  });

  it('no longer renders the inline template rail below the composer', () => {
    renderHero({ onStartBlankProject: vi.fn() });

    expect(screen.queryByTestId('home-hero-template-section')).toBeNull();
    expect(screen.queryByTestId('home-hero-template-toggle')).toBeNull();
    expect(screen.queryByTestId('home-hero-blank-project')).toBeNull();
    expect(screen.queryByTestId('home-hero-type-tabs')).toBeNull();
    expect(screen.queryByTestId('home-hero-shortcuts-trigger')).toBeNull();
    for (const chip of HOME_HERO_CHIPS) {
      expect(screen.queryByTestId(`home-hero-rail-${chip.id}`)).toBeNull();
    }
  });

  it('renders execution switcher inside the input footer when provided', () => {
    renderHero({
      executionSwitcher: (
        <button type="button" data-testid="home-execution-switcher">
          Local CLI
        </button>
      ),
    });

    const switcher = screen.getByTestId('home-execution-switcher');
    const footer = switcher.closest('.home-hero__input-foot');
    expect(footer).toBeTruthy();
  });

  it('forwards the matching chip descriptor when clicked', () => {
    const { onPickChip } = renderHero();
    pickTemplate('image');
    expect(onPickChip).toHaveBeenCalledTimes(1);
    expect(onPickChip).toHaveBeenCalledWith(findChip('image'));
  });

  it('moves the active creation chip into the composer and hides the tab row', () => {
    renderHero({ activeChipId: 'video' });
    expect(screen.queryByTestId('home-hero-type-tabs')).toBeNull();
    expect(screen.queryByTestId('home-hero-rail-video')).toBeNull();
    const node = screen.getByTestId('home-hero-template-trigger');
    expect(node.textContent).toContain('Video');
  });

  it('does not reserve an empty active-context row for a hidden chip-bound plugin', () => {
    renderHero({
      activeChipId: 'prototype',
      activePrototypeSubtypeId: 'wireframe',
      activePluginTitle: 'Wireframe',
      showActivePluginChip: false,
      contextItemCount: 3,
    });

    expect(document.querySelector('.home-hero__active')).toBeNull();
    expect(screen.getByTestId('home-hero-template-trigger').textContent).toContain('Prototype');
  });

  it('switches the creation type without a clear control', () => {
    const onClearActiveChip = vi.fn();
    const { onPickChip } = renderHero({ activeChipId: 'prototype', onClearActiveChip });
    expect(screen.queryByTestId('home-hero-template-clear')).toBeNull();
    pickTemplate('deck');
    expect(onPickChip).toHaveBeenCalledWith(findChip('deck'));
    expect(onClearActiveChip).not.toHaveBeenCalled();
  });

  it('tracks the committed template on the footer pill and resets it on clear', () => {
    // The pill mirrors the committed chip: it must pick the label up when a
    // template becomes active and fall back to the empty "Template" kicker the
    // moment the chip is cleared (issue: the pill stayed "Slide deck").
    const baseProps = {
      prompt: '',
      onPromptChange: () => undefined,
      onSubmit: () => undefined,
      activePluginTitle: null,
      activeChipId: null,
      onClearActivePlugin: () => undefined,
      pluginOptions: [],
      pluginsLoading: false,
      pendingPluginId: null,
      pendingChipId: null,
      onPickPlugin: vi.fn(),
      onPickChip: vi.fn(),
      onClearActiveChip: vi.fn(),
      contextItemCount: 0,
      error: null,
    } as React.ComponentProps<typeof HomeHero>;

    const { rerender } = render(<HomeHero {...baseProps} activeChipId={null} />);
    expect(homeTemplateTrigger().textContent).toContain('Creation type');
    expect(typePill('deck')).toBeTruthy();

    // Picking a template from the menu commits the chip through the host.
    rerender(<HomeHero {...baseProps} activeChipId="deck" />);
    expect(screen.getByTestId('home-hero-template-trigger').textContent).toContain('Slide deck');

    rerender(<HomeHero {...baseProps} activeChipId={null} />);
    expect(homeTemplateTrigger().textContent).toContain('Creation type');
  });

  it('uses the active creation chip as the only clear control for a chip-bound plugin', () => {
    const activePlugin = makePlugin('example-image-a', 'image', 'Product image');
    renderHero({
      activeChipId: 'image',
      activePluginTitle: 'Product image',
      activePluginRecord: activePlugin,
      showActivePluginChip: true,
    });

    expect(screen.getByTestId('home-hero-active-plugin')).toBeTruthy();
    expect(screen.getByTestId('home-hero-template-trigger').textContent).not.toContain('None');
    expect(screen.queryByLabelText('Clear active plugin')).toBeNull();
  });

  it('keeps the active plugin clear control when no creation chip is active', () => {
    const activePlugin = makePlugin('example-image-a', 'image', 'Product image');
    const onClearActivePlugin = vi.fn();
    renderHero({
      activeChipId: null,
      activePluginTitle: 'Product image',
      activePluginRecord: activePlugin,
      onClearActivePlugin,
      showActivePluginChip: true,
    });

    const clear = screen.getByLabelText('Clear active plugin');
    fireEvent.click(clear);

    expect(onClearActivePlugin).toHaveBeenCalledTimes(1);
  });

  // 2026-11-13: Home is the workspace overview; the composer carries no example
  // gallery under it any more, whatever type is picked and whatever example
  // plugins are installed.
  it('renders no example prompts or preset rows under the composer', () => {
    const deckPlugin = makePlugin('example-deck-a', 'deck', 'Investor deck');
    const imagePlugin = makePlugin('example-image-a', 'image', 'Product image');
    for (const activeChipId of ['deck', 'image', 'prototype', 'web-clone', null]) {
      renderHero({ activeChipId, pluginOptions: [deckPlugin, imagePlugin] });
      expect(screen.queryByTestId('home-hero-prompt-examples')).toBeNull();
      expect(screen.queryAllByTestId('home-hero-prompt-example')).toHaveLength(0);
      expect(screen.queryByTestId('home-hero-plugin-presets')).toBeNull();
      expect(screen.queryAllByTestId('home-hero-plugin-preset')).toHaveLength(0);
      cleanup();
    }
  });

  it('renders no headline above the composer', () => {
    renderHero();
    expect(document.querySelector('.home-hero__title')).toBeNull();
    expect(document.querySelector('.home-hero__subtitle')).toBeNull();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  });

  it('disables every template while a plugin apply is in flight', () => {
    const { onPickChip } = renderHero({
      pendingPluginId: 'od-figma-migration',
      pendingChipId: 'figma',
    });
    expect(homeTemplateTrigger().disabled).toBe(true);
    fireEvent.click(homeTemplateTrigger());
    expect(screen.queryByTestId('home-hero-template-menu')).toBeNull();
    expect(onPickChip).not.toHaveBeenCalled();
  });

  it('keeps the generic fallback in the free-form prompt instead of an Other chip', () => {
    renderHero();

    expect(findChip('other')).toBeUndefined();
    expect(screen.queryByTestId('home-hero-rail-other')).toBeNull();
  });

  it('migration chips carry the right action discriminator', () => {
    expect(findChip('create-plugin')?.action).toMatchObject({ kind: 'create-plugin' });
    expect(findChip('figma')?.action).toMatchObject({ kind: 'apply-figma-migration' });
    expect(findChip('folder')).toBeUndefined();
    expect(findChip('template')?.action).toMatchObject({ kind: 'open-template-picker' });
  });

  it('leads the create group with the Brand Kit chip and its own action discriminator', () => {
    const createChips = HOME_HERO_CHIPS.filter((chip) => chip.group === 'create');
    expect(createChips[0]?.id).toBe('create-brand-kit');
    expect(findChip('create-brand-kit')?.action).toMatchObject({ kind: 'create-brand-kit' });
    expect(findChip('create-brand-kit')?.icon).toBe('swatchbook');
  });

  it('media chips route to od-media-generation with the matching project kind', () => {
    expect(findChip('image')?.action).toMatchObject({
      kind: 'apply-scenario',
      pluginId: 'od-media-generation',
      projectKind: 'image',
    });
    expect(findChip('video')?.action).toMatchObject({ pluginId: 'od-media-generation', projectKind: 'video' });
    expect(findChip('audio')?.action).toMatchObject({ pluginId: 'od-media-generation', projectKind: 'audio' });
  });

  it('marks prototype and slide-deck as daemon-owned automatic scenarios', () => {
    // Prototype now binds to web-prototype's seed template instead of
    // the generic od-new-generation router. Same for Slide deck →
    // simple-deck. See packages/contracts/src/plugins/scenario-defaults.ts
    // for the rationale (battle-tested seed + layouts + checklist).
    expect(findChip('prototype')?.action).toMatchObject({
      pluginId: 'example-web-prototype',
      projectKind: 'prototype',
      automaticDefault: true,
    });
    expect(findChip('deck')?.action).toMatchObject({
      pluginId: 'example-simple-deck',
      projectKind: 'deck',
      automaticDefault: true,
    });
  });

  it('specialised category chips route to their bundled scenario plugin', () => {
    // HyperFrames is the motion-graphics specialisation of Video,
    // surfaced as a separate chip so users can target it directly
    // instead of routing through the generic Video chip.
    expect(findChip('hyperframes')?.action).toMatchObject({
      kind: 'apply-scenario',
      pluginId: 'example-hyperframes',
      projectKind: 'video',
      automaticDefault: true,
      projectMetadata: expect.objectContaining({ intent: 'hyperframes' }),
    });
    expect(findChip('live-artifact')?.action).toMatchObject({
      kind: 'apply-scenario',
      pluginId: 'example-live-artifact',
      projectKind: 'prototype',
      automaticDefault: true,
      projectMetadata: {
        kind: 'prototype',
        intent: 'live-artifact',
        fidelity: 'high-fidelity',
      },
    });
  });

  // `automaticDefault` is not the OD Next gate and never was — it says the
  // chip's plugin is the product's own choice for that surface, so the create
  // travels without a plugin id and the daemon stamps the automatic scenario
  // binding. The OD Next route is decided separately, by chip id, and these
  // surfaces own none.
  it('keeps ordinary media chips outside automatic OD Next routing', () => {
    for (const id of ['image', 'video', 'audio', 'live-artifact']) {
      expect(automaticStrategyTaskProfileForRouteId(id), id).toBeNull();
      expect(findChip(id)?.action, id).toMatchObject({ automaticDefault: true });
    }
  });
});
