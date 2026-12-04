import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createProjectFlowService } from '../../src/services/project-flow.js';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const summaryPath = 'docs/project.flow-summary.json';
function fixture() {
  const files = new Map<string, string>([
    ['a.html', '<title>A</title>\n<a href="b.html">Continue</a>'],
    ['b.html', '<title>B</title>'],
    ['docs/project.spec.html', '<h1>Business rules</h1>\n<p>Continue to B after approval.</p>'],
  ]);
  const writes = vi.fn(), captures = vi.fn(), reads: string[] = [];
  const context = { projectId: 'p', metadata: null, workspace: null, actor: null };
  const service = createProjectFlowService({
    projectsRoot: 'fixture', provenanceKey: Buffer.alloc(32, 17),
    listFiles: async () => [...files.keys()].map(name => ({ name })),
    readProjectFile: async (_root, _id, name) => {
      reads.push(name); const value = files.get(name);
      if (value === undefined) throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
      return { buffer: Buffer.from(value) };
    }, writeProjectFile: writes,
    specSnapshots: { captureAvailable: () => false, withCapturer: captures },
  });
  async function author() {
    const base = await service.status(context), edge = base.edges[0]!;
    const summary = { version: 1, sourceDigest: base.sourceDigest, relations: [{
      id: 'approval', from: edge.from, to: edge.to, label: 'Continue after approval', condition: 'Approved',
      kind: 'branch', importance: 'primary', provenance: 'inferred', edgeIds: [edge.id],
      evidence: [{ file: 'docs/project.spec.html', sha256: sha(files.get('docs/project.spec.html')!), lineStart: 2, lineEnd: 2 }],
    }] };
    files.set(summaryPath, JSON.stringify(summary)); return { base, summary };
  }
  return { files, writes, captures, reads, context, service, author };
}

describe('actor-read project Flow semantic companion', () => {
  it('validates authored evidence, binds summary changes to revision and never writes or invokes capture', async () => {
    const f = fixture(), { base, summary } = await f.author();
    const result = await f.service.status(f.context);
    expect(result.semanticSummary).toEqual({ status: 'ready', sourceDigest: base.sourceDigest, relations: summary.relations });
    expect(result.sourceDigest).toBe(base.sourceDigest); expect(result.revision).not.toBe(base.revision);
    expect(result.edges).toEqual(base.edges); expect(f.writes).not.toHaveBeenCalled(); expect(f.captures).not.toHaveBeenCalled();
    summary.relations[0]!.label = 'Approved continuation'; f.files.set(summaryPath, JSON.stringify(summary));
    expect((await f.service.status(f.context)).revision).not.toBe(result.revision);
  });
  it('falls back to canonical relations when prototype or document evidence changed', async () => {
    const f = fixture(), { base } = await f.author();
    f.files.set('docs/project.spec.html', '<h1>Changed business rules</h1>');
    const stale = await f.service.status(f.context);
    expect(stale.semanticSummary).toEqual({ status: 'stale' }); expect(stale.edges).toEqual(base.edges);
    f.files.set('a.html', '<title>A changed</title><a href="b.html">Continue</a>');
    expect((await f.service.status(f.context)).semanticSummary).toEqual({ status: 'stale' });
  });
  it('rejects unknown evidence without reading it, malformed content and out-of-bounds lines', async () => {
    const f = fixture(), { summary } = await f.author();
    summary.relations[0]!.evidence[0]!.file = 'docs/unapproved.html'; f.files.set(summaryPath, JSON.stringify(summary));
    expect((await f.service.status(f.context)).semanticSummary).toEqual({ status: 'invalid' });
    expect(f.reads).not.toContain('docs/unapproved.html');
    f.files.set(summaryPath, '{'); expect((await f.service.status(f.context)).semanticSummary).toEqual({ status: 'invalid' });
    summary.relations[0]!.evidence[0]!.file = 'docs/project.spec.html'; summary.relations[0]!.evidence[0]!.lineEnd = 100;
    f.files.set(summaryPath, JSON.stringify(summary));
    expect((await f.service.status(f.context)).semanticSummary).toEqual({ status: 'invalid' });
  });
  it('rechecks authority after reading the semantic evidence', async () => {
    const f = fixture(); await f.author();
    let checks = 0; const context = { ...f.context, assertAuthorized: async () => {
      if (++checks === 2) throw Object.assign(new Error('authority revoked'), { code: 'FORBIDDEN' });
    } };
    await expect(f.service.status(context)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.writes).not.toHaveBeenCalled(); expect(f.captures).not.toHaveBeenCalled();
  });
});
