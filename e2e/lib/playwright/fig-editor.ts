import type { Page } from '@playwright/test';
import { expect } from './suite.ts';
import { T } from '../timeouts.ts';
import { button } from './fig-project.ts';

interface EditorNode {
  type: string;
  id: string;
  text: string;
  width: number;
  height: number;
  visible: boolean;
  childIds: string[];
}
type EditorWindow = Window & {
  openPencil: {
    getStore(): {
      graph: { getNode(id: string): EditorNode; getAbsolutePosition(id: string): { x: number; y: number } };
      state: {
        panX: number;
        panY: number;
        zoom: number;
        selectedIds: Set<string>;
        editingTextId: string | null;
      };
    };
  };
};

// Inspect the selected frame solely to locate a real canvas glyph. All edits
// go through the original editor's pointer and keyboard handling.
export async function editPageHeading(page: Page, before: string, after: string) {
  await button(page, '设计').click();
  await expect(button(page, '保存并预览')).toBeEnabled({ timeout: T.xlong });
  const canvas = page.frameLocator('iframe[title=OpenPencil]').locator('canvas.touch-none').first();
  await expect(canvas).toBeVisible({ timeout: T.long });
  await expect.poll(() => canvas.evaluate((el) => el.clientHeight), { timeout: T.long }).toBeGreaterThan(500);
  const target = await canvas.evaluate(async (el, label) => {
    const store = (window as unknown as EditorWindow).openPencil.getStore();
    const { state, graph } = store;
    let last = '',
      stable = 0;
    for (let i = 0; i < 120 && stable < 10; i++) {
      await new Promise(requestAnimationFrame);
      const key = [
        state.panX,
        state.panY,
        state.zoom,
        el.clientWidth,
        el.clientHeight,
        ...state.selectedIds,
      ].join();
      stable = key === last && state.selectedIds.size === 1 ? stable + 1 : 0;
      last = key;
    }
    const first = Array.from(state.selectedIds)[0];
    if (!first) throw Error('OpenPencil did not focus a FIG artboard');
    const candidates: EditorNode[] = [];
    function visit(id: string) {
      const node = graph.getNode(id);
      if (!node.visible) return;
      if (node.type === 'TEXT' && node.text === label) candidates.push(node);
      node.childIds.forEach(visit);
    }
    visit(first);
    const root = graph.getAbsolutePosition(first);
    const node = candidates.find((n) => graph.getAbsolutePosition(n.id).x > root.x + 210);
    if (!node) throw Error('No visible page title in the focused FIG frame');
    const pos = graph.getAbsolutePosition(node.id);
    return {
      id: node.id,
      x: state.panX + (pos.x + Math.min(node.width / 2, 24)) * state.zoom,
      y: state.panY + (pos.y + node.height / 2) * state.zoom,
    };
  }, before);
  const editing = () =>
    canvas.evaluate(() => (window as unknown as EditorWindow).openPencil.getStore().state.editingTextId);
  for (let i = 0; i < 9 && !(await editing()); i++) {
    await canvas.dblclick({ position: { x: target.x, y: target.y }, delay: 52 });
  }
  expect(await editing()).toBe(target.id);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(after);
  await page.keyboard.press('Escape');
  expect(
    await canvas.evaluate(
      (_, id) => (window as unknown as EditorWindow).openPencil.getStore().graph.getNode(id).text,
      target.id,
    ),
  ).toBe(after);
}
