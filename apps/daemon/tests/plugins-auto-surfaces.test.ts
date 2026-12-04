// Phase 8 entry slice — auto-derived choice surface for diff-review.

import { describe, expect, it } from 'vitest';
import type {
  InstalledPluginRecord,
  PluginManifest,
} from '@open-design/contracts';
import { applyPlugin } from '../src/plugins/apply.js';

const baseRegistry = (scenarios: any[] = []) => ({
  skills: [],
  designSystems: [],
  craft: [],
  atoms: [],
  scenarios,
});

const consumer = (od: NonNullable<PluginManifest['od']>): InstalledPluginRecord => ({
  id: 'fixture',
  title: 'Fixture',
  version: '0.1.0',
  sourceKind: 'local',
  source: '/tmp/fixture',
  fsPath: '/tmp/fixture',
  trust: 'trusted',
  capabilitiesGranted: ['prompt:inject'],
  installedAt: Date.now(),
  updatedAt: Date.now(),
  manifest: {
    $schema: 'https://open-design.ai/schemas/plugin.v1.json',
    name: 'fixture',
    title: 'Fixture',
    version: '0.1.0',
    od,
  } as PluginManifest,
});

describe('applyPlugin — diff-review auto-surface integration', () => {
  it('does not create a generated surface for a diff-review pipeline', () => {
    const out = applyPlugin({
      plugin: consumer({
        taskKind: 'code-migration',
        pipeline: {
          stages: [
            { id: 'review', atoms: ['diff-review'] },
          ],
        },
      }),
      inputs: {},
      registry: baseRegistry(),
    });
    const ids = out.result.genuiSurfaces?.map((s) => s.id) ?? [];
    expect(ids).toEqual([]);

  });

  it('does not create a generated surface for a bundled diff-review fallback', () => {
    const out = applyPlugin({
      plugin: consumer({ taskKind: 'code-migration' }), // no pipeline
      inputs: {},
      registry: baseRegistry([
        {
          id: 'od-code-migration',
          taskKind: 'code-migration',
          pipeline: {
            stages: [
              { id: 'verify',  atoms: ['patch-edit', 'build-test'] },
              { id: 'review',  atoms: ['diff-review'] },
              { id: 'handoff', atoms: ['handoff'] },
            ],
          },
        },
      ]),
    });
    const ids = out.result.genuiSurfaces?.map((s) => s.id) ?? [];
    expect(ids).toEqual([]);
  });

  it('refuses explicitly declared generated surfaces instead of applying them', () => {
    expect(() => applyPlugin({ plugin: consumer({ taskKind: 'code-migration', genui: { surfaces: [{ id: 'old', kind: 'choice', persist: 'project' }] } }), inputs: {}, registry: baseRegistry() })).toThrowError(expect.objectContaining({ code: 'CAPABILITY_RETIRED' }));
  });
});
