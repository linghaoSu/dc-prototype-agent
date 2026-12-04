// Catalogue scans behind `GET /api/design-systems`, `GET /api/skills` and
// `GET /api/projects/:id/files` must not redo per-entry file reads on every
// request (a page open fires dozens of these at once), yet must see every
// change to the files they summarize.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = ((p: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
    reads.paths.push(String(p));
    return (actual.readFile as (...args: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const { listDesignSystems, clearDesignSystemCatalogCacheForTests } = await import('../src/design-systems/index.js');
const { listSkills, clearSkillCatalogCacheForTests } = await import('../src/skills.js');
const { listFiles } = await import('../src/projects.js');
const { mapLimit } = await import('../src/fs-scan-cache.js');

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'od-scan-cache-'));
  reads.paths.length = 0;
  clearDesignSystemCatalogCacheForTests?.();
  clearSkillCatalogCacheForTests?.();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function bumpMtime(file: string) {
  const later = new Date(Date.now() + 5_000);
  utimesSync(file, later, later);
}

describe('design-system catalogue scan', () => {
  it('parses each DESIGN.md once while unchanged, and re-parses after an edit', async () => {
    const ds = path.join(root, 'ds');
    for (const name of ['alpha', 'beta', 'gamma']) {
      mkdirSync(path.join(ds, name), { recursive: true });
      writeFileSync(path.join(ds, name, 'DESIGN.md'), `# ${name}\n\nBody for ${name}.\n`);
    }
    const first = await listDesignSystems(ds);
    expect(first.map((s) => s.title)).toEqual(['alpha', 'beta', 'gamma']);
    const designReads = () => reads.paths.filter((p) => p.endsWith('DESIGN.md')).length;
    expect(designReads()).toBe(3);

    const second = await listDesignSystems(ds);
    expect(second).toEqual(first);
    expect(designReads()).toBe(3);

    const betaDesign = path.join(ds, 'beta', 'DESIGN.md');
    writeFileSync(betaDesign, '# Beta Renamed\n\nNew body.\n');
    bumpMtime(betaDesign);
    const third = await listDesignSystems(ds);
    expect(third.map((s) => s.title)).toEqual(['alpha', 'Beta Renamed', 'gamma']);
    expect(designReads()).toBe(4);

    // metadata.json changes (status, workspace claim) are seen too.
    writeFileSync(path.join(ds, 'gamma', 'metadata.json'), JSON.stringify({ status: 'draft', title: 'Gamma Draft' }));
    const fourth = await listDesignSystems(ds, { defaultStatus: 'published' });
    expect(fourth.find((s) => s.id === 'gamma')).toMatchObject({ title: 'Gamma Draft', status: 'draft' });

    // Removing an entry is seen immediately.
    rmSync(path.join(ds, 'alpha'), { recursive: true, force: true });
    expect((await listDesignSystems(ds)).map((s) => s.id)).toEqual(['beta', 'gamma']);
  });
});

describe('skill catalogue scan', () => {
  it('parses each SKILL.md once while unchanged, and sees edits and new examples', async () => {
    const skills = path.join(root, 'skills');
    for (const name of ['one', 'two']) {
      mkdirSync(path.join(skills, name), { recursive: true });
      writeFileSync(path.join(skills, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} desc\n---\n\nBody.\n`);
    }
    const skillReads = () => reads.paths.filter((p) => p.endsWith('SKILL.md')).length;
    const first = await listSkills([skills]);
    expect(first.map((s) => s.id)).toEqual(['one', 'two']);
    expect(first.every((s) => s.source === 'user')).toBe(true);
    expect(skillReads()).toBe(2);

    expect(await listSkills([skills])).toEqual(first);
    expect(skillReads()).toBe(2);

    // The same directory listed as a built-in root is stamped per call.
    const asBuiltIn = await listSkills([path.join(root, 'none'), skills]);
    expect(asBuiltIn.every((s) => s.source === 'built-in')).toBe(true);

    const twoSkill = path.join(skills, 'two', 'SKILL.md');
    writeFileSync(twoSkill, '---\nname: two\ndescription: changed\n---\n\nBody.\n');
    bumpMtime(twoSkill);
    expect((await listSkills([skills])).find((s) => s.id === 'two')?.description).toBe('changed');

    mkdirSync(path.join(skills, 'one', 'examples'));
    writeFileSync(path.join(skills, 'one', 'examples', 'demo.html'), '<p>demo</p>');
    const withExample = await listSkills([skills]);
    expect(withExample.map((s) => s.id)).toEqual(['one', 'one:demo', 'two']);
  });
});

describe('project file listing', () => {
  it('reads an artifact sidecar only when one is listed, and keeps the order', async () => {
    const projectsRoot = path.join(root, 'projects');
    const dir = path.join(projectsRoot, 'p1');
    mkdirSync(path.join(dir, 'sub'), { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(path.join(dir, `page-${i}.html`), `<p>${i}</p>`);
    writeFileSync(path.join(dir, 'sub', 'a.css'), 'a{}');
    writeFileSync(
      path.join(dir, 'page-0.html.artifact.json'),
      JSON.stringify({ version: 1, kind: 'deck', title: 'Deck', entry: 'page-0.html', renderer: 'deck-html', exports: ['html'] }),
    );
    const files = await listFiles(projectsRoot, 'p1');
    expect(files.map((f) => f.name).sort()).toEqual(['page-0.html', 'page-1.html', 'page-2.html', 'page-3.html', 'page-4.html', 'sub/a.css']);
    const sidecarReads = reads.paths.filter((p) => p.endsWith('.artifact.json'));
    expect(sidecarReads).toEqual([path.join(dir, 'page-0.html.artifact.json')]);
    const sorted = [...files].sort((a, b) => b.mtime - a.mtime);
    expect(files.map((f) => f.name)).toEqual(sorted.map((f) => f.name));
  });
});

describe('mapLimit', () => {
  it('keeps input order and never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 0], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
    expect(peak).toBe(2);
  });
});

describe('bundled root snapshots', () => {
  it('shares one scan of a registered bundled root within the window; other roots always rescan', async () => {
    const { BundledRootSnapshots, registerBundledScanRoot } = await import('../src/fs-scan-cache.js');
    let t = 1_000;
    const snapshots = new BundledRootSnapshots<number>(() => t);
    let scans = 0;
    const scan = async () => ++scans;
    const bundled = path.join(root, 'bundled');
    registerBundledScanRoot(bundled);
    expect(await Promise.all([snapshots.get(bundled, scan), snapshots.get(bundled, scan)])).toEqual([1, 1]);
    t += 1_999;
    expect(await snapshots.get(bundled, scan)).toBe(1);
    t += 1;
    expect(await snapshots.get(bundled, scan)).toBe(2);
    const user = path.join(root, 'user');
    expect(await snapshots.get(user, scan)).toBe(3);
    expect(await snapshots.get(user, scan)).toBe(4);
  });
});

describe('createLimiter', () => {
  it('bounds in-flight work across a recursive walk sharing one gate', async () => {
    const { createLimiter } = await import('../src/fs-scan-cache.js');
    const limit = createLimiter(3);
    let inFlight = 0;
    let peak = 0;
    const leaf = () => limit(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
    });
    const walk = async (depth: number): Promise<void> => {
      await Promise.all(Array.from({ length: 4 }, () => (depth === 0 ? leaf() : walk(depth - 1).then(leaf))));
    };
    await walk(3);
    expect(peak).toBe(3);
  });

  it('lists a nested project tree identically with the shared gate', async () => {
    const projectsRoot = path.join(root, 'deep');
    let dir = path.join(projectsRoot, 'p1');
    for (let d = 0; d < 5; d++) {
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 4; i++) writeFileSync(path.join(dir, `f${d}-${i}.html`), 'x');
      dir = path.join(dir, `d${d}`);
    }
    const files = await listFiles(projectsRoot, 'p1');
    expect(files).toHaveLength(20);
    expect(files.some((f) => f.name === 'd0/d1/d2/d3/f4-3.html')).toBe(true);
  });
});
