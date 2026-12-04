// H3 — the template-page loader resolves the design system through the
// requester's catalogue partition (A1), like the H1 conformance loader. The
// id it is handed comes from a sidecar an agent wrote, so the partition — not
// the id — decides whether and where a package is read.

import { describe, expect, it, vi } from 'vitest';
import type { DesignTemplatePage } from '@open-design/contracts';

import type { DesignSystemCatalogPartition } from '../../src/services/design-conformance/index.js';
import { createDesignTemplatePageLoader } from '../../src/services/design-templates/loader.js';

type Summary = { id: string; title?: string | null; source: 'built-in' | 'user'; team?: 'mine' | 'theirs' };
const template: DesignTemplatePage = { id: 'app-create', displayName: '创建', page: 'preview/app-create.html', kind: 'form', tags: [], source: 'inferred' };

function loaderWith(opts: { multiUser: boolean; systems: Summary[]; actorTeam?: string }) {
  const readTemplatePage = vi.fn(async (root: string, id: string, templateId: string) =>
    (root.startsWith('/missing') || templateId !== 'app-create' ? null : { template, html: `<body>${root}:${id}</body>` }));
  const catalogFor = vi.fn(async (_project: unknown, actor: unknown): Promise<DesignSystemCatalogPartition<Summary>> => ({
    listOptions: { actor },
    visible: (summary) => summary.source === 'built-in' || summary.team === (opts.actorTeam ?? 'mine'),
    userRootFor: (summary) => (summary.team === 'mine' ? '/user-root/mine' : '/missing/theirs'),
  }));
  const load = createDesignTemplatePageLoader<Summary>({
    multiUser: opts.multiUser,
    builtInRoot: '/built-in',
    catalogFor,
    listDesignSystems: async () => opts.systems,
    readTemplatePage,
  });
  return { load, readTemplatePage, catalogFor };
}

describe('design template page loader (A1)', () => {
  const project = { id: 'p1', designSystemId: 'user:team-ds', metadata: {} };

  it('refuses a bare id on a multi-user daemon without a project, resolves it single-user', async () => {
    const multi = loaderWith({ multiUser: true, systems: [{ id: 'default', source: 'built-in' }] });
    expect(await multi.load('default', 'app-create', null, null)).toBeNull();
    expect(multi.catalogFor).not.toHaveBeenCalled();
    const single = loaderWith({ multiUser: false, systems: [{ id: 'default', source: 'built-in' }] });
    expect((await single.load('default', 'app-create', null, null))?.html).toBe('<body>/built-in:default</body>');
  });

  it("reads a team package from the actor's partition root and refuses another team's id, whatever a sidecar says", async () => {
    const systems: Summary[] = [
      { id: 'user:team-ds', source: 'user', team: 'mine' },
      { id: 'user:other-ds', source: 'user', team: 'theirs' },
    ];
    const loader = loaderWith({ multiUser: true, systems });
    const ours = await loader.load('user:team-ds', 'app-create', project, { hubUserId: 'u1' });
    expect(ours?.html).toBe('<body>/user-root/mine:user:team-ds</body>');
    expect(loader.catalogFor).toHaveBeenCalledWith(project, { hubUserId: 'u1' });
    expect(await loader.load('user:other-ds', 'app-create', project, { hubUserId: 'u1' })).toBeNull();
    expect(loader.readTemplatePage).not.toHaveBeenCalledWith(expect.anything(), 'user:other-ds', expect.anything());
    const theirs = loaderWith({ multiUser: true, systems, actorTeam: 'theirs' });
    expect(await theirs.load('user:team-ds', 'app-create', project, { hubUserId: 'u2' })).toBeNull();
  });

  it('returns null for a template the visible package does not have', async () => {
    const loader = loaderWith({ multiUser: true, systems: [{ id: 'user:team-ds', source: 'user', team: 'mine' }] });
    expect(await loader.load('user:team-ds', 'nope', project, {})).toBeNull();
  });
});
