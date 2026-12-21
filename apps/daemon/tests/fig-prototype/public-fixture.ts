import parts from '../../src/services/fig-prototype/dce6-table.json' with { type: 'json' };
import { vi } from 'vitest';
import * as assets from '../../src/services/fig-prototype/sketch-source.js';

// HTTP contract tests run on public CI without any private artwork. Exercise
// real FIG encoding with a test-only component for each public contract key.
// Configured runs always use the actual, digest-checked assets instead.
export async function installRouteLibraryFixture() {
  if (process.env.OD_FIG_LIBRARY_FILE || process.env.OD_FIG_LIBRARY_URL) return;
  const { SceneGraph } = await import('@open-pencil/scene-graph');
  const { exportFigFile } = await import('@open-pencil/core/io/formats/fig');
  const { initCodec } = await import('@open-pencil/kiwi/fig/codec');
  const { tags } = await import('../../src/services/fig-prototype/dce6.js');
  await initCodec();
  const graph = new SceneGraph();
  const page = graph.getPages()[0]!;
  const entries = Object.keys(tags).map((designKey) => ({ designKey, symbolID: '' }));
  for (const [role, part] of Object.entries(parts)) {
    const designKey =
      'fill' in part
        ? 'extend/state-icon'
        : role === 'action' || role === 'more'
          ? 'core/action-icon'
          : ['pager', 'size', 'pages', 'arrow'].includes(role)
            ? 'core/pagination'
            : 'core/table';
    entries.push({ designKey, symbolID: part.id });
  }
  for (const { designKey, symbolID } of entries) {
    const component = tags[designKey];
    if (!component) continue;

    const master = graph.createNode('COMPONENT', page.id, {
      name: designKey,
      width: 100,
      height: 32,
      pluginData: [
        {
          pluginId: 'design-loom',
          key: 'dce6',
          value: JSON.stringify({ designKey, component, symbol: 'Fixture', symbolID }),
        },
      ],
    });
    graph.createNode('TEXT', master.id, { name: 'Label', text: 'Label', width: 80, height: 20 });
  }
  const fig = await exportFigFile(graph);
  vi.spyOn(assets, 'loadFigLibrary').mockImplementation(async () => Uint8Array.from(fig).buffer);
  vi.spyOn(assets, 'loadPreviewSamples').mockResolvedValue([]);
}
