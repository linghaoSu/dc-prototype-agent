import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export function homeTemplateTrigger(page: Page): Locator {
  return page.getByTestId('home-hero-template-trigger').getByRole('button');
}

export const HOME_TYPE_PRIMARY_CHIP_IDS = ['prototype', 'deck', 'document'] as const;
export const HOME_TYPE_OTHER_CHIP_IDS = [
  'image',
  'hyperframes',
  'web-clone',
  'video',
  'audio',
  'live-artifact',
  'webgl',
] as const;


/**
 * Home is the workspace overview (2026-11-13): the composer is folded under the
 * header once the workspace has a project, and 新建项目 unfolds it. An empty
 * workspace shows it unfolded already, so this is a no-op there.
 */
export async function openHomeComposer(page: Page): Promise<void> {
  const composer = page.getByTestId('workspace-home-composer');
  if ((await composer.count()) === 0) return;
  if ((await composer.getAttribute('data-open')) !== 'true') {
    await page.getByTestId('workspace-home-new-project').click();
  }
  await expect(composer).toHaveAttribute('data-open', 'true');
}

export async function openHomeTemplates(page: Page): Promise<Locator> {
  await openHomeComposer(page);
  const trigger = homeTemplateTrigger(page);
  await expect(trigger).toBeEnabled();
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  const menu = page.getByTestId('home-hero-template-menu');
  await expect(menu).toBeVisible();
  return menu;
}

export async function pickHomeTemplate(page: Page, chipId: string): Promise<void> {
  if (chipId === 'wireframe' || chipId === 'mobile') {
    await openHomeComposer(page);
    await expect(homeTemplateTrigger(page)).toBeEnabled();
    await page.evaluate((id) => {
      window.dispatchEvent(new CustomEvent('open-design:home-apply-template', { detail: { chipId: id } }));
    }, chipId);
  } else {
    const menu = await openHomeTemplates(page);
    await menu.locator(`[data-chip="${chipId}"]`).click();
    await expect(menu).toHaveCount(0);
  }
  await expect(page.getByTestId('home-hero-template-picker')).toHaveAttribute(
    'data-type', chipId === 'wireframe' || chipId === 'mobile' ? 'prototype' : chipId,
  );
}
