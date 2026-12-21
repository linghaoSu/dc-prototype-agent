// Rebuild the curated reference index, never the component approval records.
// Source IDs come from a reviewed list. A moved or hidden layer must be
// reselected explicitly and cannot silently inherit a previous approval.
import type { FigPrecedent } from '@open-design/contracts';
import { writeFile } from 'node:fs/promises';
import { navigationPattern, openSketchSource } from '../src/services/fig-prototype/sketch-source.js';
import { inspectBoard, isReferenceBoard, sketchMasters, type SketchSlot } from '../src/services/fig-prototype/sketch-patterns.js';
import choices from './dce6-example-selection.json' with { type: 'json' };
import frames from '../src/services/fig-prototype/dce6-frames.json' with { type: 'json' };

const source = await openSketchSource();
const masters = sketchMasters(await source.page(frames.symbolsPage));
const seen = new Set<string>();
const examples: FigPrecedent[] = [];
for (const choice of choices) {
  if (seen.has(choice.board)) throw Error('重复的原稿先例 · ' + choice.label);
  seen.add(choice.board);
  const { page, layer } = await source.board(choice.board);
  if (!isReferenceBoard(layer)) throw Error('画板已停用 · ' + choice.label);
  const { sidebar, bar, title, footer, patterns } = inspectBoard(layer, masters);
  const selected = choice.focus === 'sidebar' && sidebar ? [sidebar] : patterns[choice.focus];
  if (!selected?.length) throw Error('画板缺少完整组合 · ' + choice.label);
  const parts: FigPrecedent['parts'] = [];
  const add = (role: string, slot?: SketchSlot) => {
    if (!slot || parts.some(p => p.path.at(-1) === slot.layer.do_objectID)) return;
    parts.push({
      role, label: slot.name, path: slot.path,
      ...(slot.master?.symbolID ? { symbolId: slot.master.symbolID } : {}),
      rect: [slot.x, slot.y, slot.width, slot.height],
    });
  };
  add('bar', bar);
  add('sidebar', sidebar);
  add('title', title);
  selected.forEach(slot => add(choice.focus, slot));
  add('footer', footer);
  examples.push({
    ...choice, product: source.pages[page]!.name.trim(), parts,
    ...(sidebar ? { navigation: navigationPattern(sidebar.layer, masters) } : {}),
  });
}
await writeFile(new URL('../src/services/fig-prototype/dce6-precedents.json', import.meta.url),
  JSON.stringify({ sourceDigest: source.sha256, examples }) + '\n');
console.log('Sketch 组合先例', examples.length);
