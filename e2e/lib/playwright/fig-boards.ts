import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requirementsContentSha, type FigScreen } from '@open-design/contracts';
import type { ToolsDevSuite } from '../tools-dev/types.ts';

// Public browser CI has no private Sketch assets. Seed an actual, synthetic
// OpenPencil file in the isolated worker just like a previously saved design.
// The player, board index, revision lookup, anchors and pin writes then use the
// ordinary daemon. Generation from the private library is a separate test.
const dist = fileURLToPath(new URL('../../../apps/daemon/dist/', import.meta.url));
const resolve = createRequire(join(dist, 'db.js')).resolve;
const binding = (value: unknown) => [{ pluginId: 'design-loom', key: 'prototype', value: JSON.stringify(value) }];

async function orderBoards() {
  // Resolve the very same versions the built daemon uses to reopen the file.
  const { SceneGraph } = await import(resolve('@open-pencil/scene-graph'));
  const { exportFigFile } = await import(resolve('@open-pencil/core/io/formats/fig'));
  const { initCodec } = await import(resolve('@open-pencil/kiwi/fig/codec'));
  await initCodec();
  const graph = new SceneGraph();
  const page = graph.getPages()[0];
  const screens: FigScreen[] = [
    { id: 'orders', name: '订单画板', width: 1000, height: 500, elements: [{
      id: 'orders/open', name: '打开订单', kind: 'button', text: '打开订单',
      x: 350, y: 180, width: 280, height: 96, color: '#ffffff', fill: '#234567',
      radius: 6, fontSize: 18, fontWeight: 600, action: 'navigate', target: 'details',
    }] },
    { id: 'details', name: '详情画板', width: 1000, height: 500, elements: [{
      id: 'details/back', name: '返回订单', kind: 'button', text: '返回订单',
      x: 40, y: 50, width: 178, height: 54, color: '#ffffff', fill: '#234567',
      radius: 6, fontSize: 18, fontWeight: 600, action: 'navigate', target: 'orders',
    }] },
  ];
  const { paints, decode } = await import(join(dist, 'services/fig-prototype/codec.js'));
  for (const [i, { id, name, width, height, elements }] of screens.entries()) {
    const frame = graph.createNode('FRAME', page.id, {
      name, width, height, x: i * 1080, fills: paints('#ffffff'), pluginData: binding({ id, screen: id }),
    });
    for (const element of elements) {
      const { x, y, width, height, text, fontWeight, fontSize, name } = element;
      const button = graph.createNode('FRAME', frame.id, {
        name, x, y, width, height, cornerRadius: element.radius, fills: paints(element.fill), pluginData: binding(element),
      });
      graph.createNode('TEXT', button.id, { name, text, width, height, fontWeight, fontSize, fills: paints(element.color) });
    }
  }
  const bytes = Buffer.from(await exportFigFile(graph));
  const reopened: FigScreen[] = await decode(bytes);
  const labels = (pages: FigScreen[]) => pages.flatMap(s => s.elements.map(e => [s.id, e.id, e.text, e.target]));
  assert.deepEqual(labels(reopened), labels(screens));
  const { indexFigBoards } = await import(join(dist, 'services/fig-prototype/summary.js'));
  return { bytes, boards: indexFigBoards(reopened, []) };
}

export async function seedOrderBoards(
  runtime: Pick<ToolsDevSuite, 'root' | 'dataDir'>, projectId: string, reqId: string, markdown: string,
) {
  const { root, dataDir } = runtime;
  const subdir = relative(root, dataDir);
  assert(subdir && !isAbsolute(subdir) && !subdir.startsWith('..'), 'The fixture requires an isolated test data directory');
  const { bytes, boards } = await orderBoards();
  // As in lib/vitest/gitlab.ts, open the test DB through the daemon's built
  // entry point. Never replace an existing design, even within a worker.
  const { openDatabase, closeDatabase, getProject } = await import(join(dist, 'db.js'));
  const db = openDatabase(dataDir, { dataDir });
  try {
    assert(getProject(db, projectId), 'Create the fixture project before seeding its design');
    const title = '订单原型';
    const sourceDigest = createHash('sha256').update(title + '\n' + markdown).digest('hex');
    const requirement = { markdown, digest: requirementsContentSha(markdown), choices: [] };
    db.prepare(`INSERT INTO workbench_fig_versions
      (project_id, req_id, revision, created_at, source, source_digest, title, document, overrides)
      VALUES (?, ?, 1, ?, 'draft', ?, ?, ?, ?)`).run(
      projectId, reqId, Date.now(), sourceDigest, title, bytes, JSON.stringify({ edits: [], requirement, boards }),
    );
  } finally {
    closeDatabase();
  }
}
