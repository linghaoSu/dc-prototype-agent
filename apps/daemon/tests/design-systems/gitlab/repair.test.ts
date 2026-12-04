// #65 — a design system whose first team version stored fonts and images
// damaged (the old bootstrap wrote every file through a UTF-8 string) is
// detected and repaired: `check` lists each damaged binary with where its
// original bytes are, `repair` writes them back on the requester's own line
// and publishes that line through the ordinary merge path, and a teammate's
// fresh clone of the team version then holds the original bytes. A damaged
// file with no known original is listed for a manual upload and left alone.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { withDesignSystemCatalogueLock } from '../../../src/services/design-systems/gitlab/catalogue-refresh.js';
import { createDesignSystemOwnLineSync } from '../../../src/services/design-systems/gitlab/own-line-sync.js';
import { createDesignSystemRepairService, damagedBinaryReason, utf8RoundTrip } from '../../../src/services/design-systems/gitlab/repair.js';
import { remoteTrackingRef } from '../../../src/services/gitlab/refs.js';
import { readHead } from '../../../src/services/project-history/repo.js';
import { gitAvailable } from '../../gitlab/helpers.js';
import { DS_ID, dsHarness, type DsHarness } from './helpers.js';

const ctx = { controlKey: 'odc_test' };
const FONT = 'assets/fonts/Icons.woff2';
const LOGO = 'assets/logo.png';

/** A woff2-ish blob: the signature, then bytes no UTF-8 decoder accepts. */
function binary(seed: number, length = 512): Buffer {
  const out = Buffer.alloc(length);
  Buffer.from('wOF2').copy(out, 0);
  for (let i = 4; i < length; i += 1) out[i] = (i * 131 + seed * 17) & 0xff;
  return out;
}

describe('damaged-binary heuristic', () => {
  it('a real binary is not damaged; its UTF-8 round trip is; text files are never scanned', () => {
    const font = binary(1);
    expect(damagedBinaryReason(FONT, font)).toBeNull();
    expect(damagedBinaryReason(FONT, utf8RoundTrip(font))).toBe('decodes-as-utf8');
    expect(damagedBinaryReason('tokens.css', Buffer.from('a�b�c�d�'))).toBeNull();
    // Extensionless text the scaffold writes is UTF-8 because it is text, not damage.
    expect(damagedBinaryReason('.gitattributes', Buffer.from('* text=auto\n'))).toBeNull();
    expect(damagedBinaryReason('LICENSE', Buffer.from('MIT\n'))).toBeNull();
    // Replacement characters alone are not damage: a blob that is not valid UTF-8
    // cannot have come out of the string round trip, however many U+FFFD it carries.
    const mixed = Buffer.concat([Buffer.from([0xff]), Buffer.from('����', 'utf8')]);
    expect(damagedBinaryReason(LOGO, mixed)).toBeNull();
  });
});

describe.skipIf(!gitAvailable())('#65 od ds repair', { timeout: 180_000 }, () => {
  let d: DsHarness | null = null;
  afterEach(async () => { if (d) await d.close(); d = null; });

  async function setup(opts: { catalogue?: Record<string, Buffer>; extraFiles?: Array<{ name: string; content: string | Buffer }> } = {}) {
    const font = binary(1);
    const logo = binary(2, 300);
    // The bug: the bootstrap committed each binary's UTF-8 string round trip.
    d = await dsHarness(undefined, { extraFiles: [{ name: FONT, content: font.toString('utf8') }, { name: LOGO, content: logo.toString('utf8') }, ...(opts.extraFiles ?? [])] });
    const h = d;
    const userRoot = path.join(h.h.dataDir, 'design-systems');
    // The design system this team copy was made from still holds the original font (not the logo).
    await mkdir(path.join(userRoot, 'acme-source', 'assets', 'fonts'), { recursive: true });
    await writeFile(path.join(userRoot, 'acme-source', 'assets', 'fonts', 'Icons.woff2'), font);
    await writeFile(path.join(userRoot, 'acme-source', 'metadata.json'), '{}');
    // An unrelated design system with a same-path font must never be taken.
    await mkdir(path.join(userRoot, 'other', 'assets', 'fonts'), { recursive: true });
    await writeFile(path.join(userRoot, 'other', 'assets', 'fonts', 'Icons.woff2'), binary(9));
    // The catalogue copy was refreshed from the damaged tree, so it holds the damage too.
    const catalogue = path.join(h.h.dataDir, 'catalogue', DS_ID);
    await mkdir(path.join(catalogue, 'assets', 'fonts'), { recursive: true });
    await writeFile(path.join(catalogue, FONT), utf8RoundTrip(font));
    for (const [rel, bytes] of Object.entries(opts.catalogue ?? {})) {
      await mkdir(path.dirname(path.join(catalogue, rel)), { recursive: true });
      await writeFile(path.join(catalogue, rel), bytes);
    }
    let catalogueRefreshes = 0;
    const ownLineSync = createDesignSystemOwnLineSync({
      git: h.h.git, ownLine: h.ownLine, limits: { maxFileBytes: 1024 * 1024, maxFilesPerCommit: 2000 },
      catalogueBase: async () => 'f'.repeat(40),
      refreshCatalogue: async () => {},
      withCatalogueLock: (ds, fn) => withDesignSystemCatalogueLock(h.h.dataDir, ds.designSystemId, fn),
      log: (m) => h.h.logs.push(m),
    });
    const repair = createDesignSystemRepairService({
      git: h.h.git, clones: h.h.clones, ownLineSync, publish: h.publish,
      catalogueDir: () => catalogue,
      userDesignSystemsRoot: userRoot,
      refreshCatalogue: async () => { catalogueRefreshes += 1; },
      log: (m) => h.h.logs.push(m),
    });
    return { h, font, logo, repair, refreshes: () => catalogueRefreshes };
  }

  it('check lists the damaged font (source found) and logo (manual); repair publishes the original font and a teammate clones it byte for byte', async () => {
    const { h, font, logo, repair, refreshes } = await setup();
    const report = await repair.check(h.h.actorU, h.ds());
    expect(report.damaged.map((f) => [f.path, f.reason, f.source?.kind ?? null, f.source?.designSystemId ?? null])).toEqual([
      [FONT, 'decodes-as-utf8', 'design-system', 'acme-source'],
      [LOGO, 'decodes-as-utf8', null, null],
    ]);
    expect(report.repairable).toEqual([FONT]);
    expect(report.manual).toEqual([LOGO]);

    const out = await repair.repair(h.h.actorU, h.ds(), ctx);
    expect(out.repaired).toEqual([FONT]);
    expect(out.publish.kind).toBe('merged');
    expect(out.catalogueRefreshed).toBe(true);
    expect(refreshes()).toBe(1);
    // Through a merge request, never a direct push of the default branch.
    const mrs = h.h.gitlab.mergeRequests().filter((m) => m.project === h.ds().metadata.gitlab.pathWithNamespace);
    expect(mrs.length).toBe(1);

    // Another user's fresh clone of the team version holds the original font; the logo is untouched.
    await h.h.clones.fetchUserClone(h.h.actorV, h.ds(), { force: true });
    const { repo } = await h.h.clones.ensureUserClone(h.h.actorV, h.ds());
    const teamHead = await readHead(h.h.git, { ...repo, ref: remoteTrackingRef('main') });
    expect(teamHead).toBeTruthy();
    expect((await readFile(path.join(repo.root, FONT))).equals(font)).toBe(true);
    expect((await readFile(path.join(repo.root, LOGO))).equals(utf8RoundTrip(logo))).toBe(true);

    // Checked again, only the manual file is left; repairing again has nothing to write.
    const after = await repair.check(h.h.actorV, h.ds());
    expect(after.damaged.map((f) => f.path)).toEqual([LOGO]);
    await expect(repair.repair(h.h.actorV, h.ds(), ctx)).rejects.toMatchObject({ code: 'DS_NOTHING_TO_REPAIR', status: 409 });
  });

  it('a named source that does not round-trip to the damaged blob is not taken', async () => {
    const { h, repair } = await setup();
    const report = await repair.check(h.h.actorU, h.ds(), { sourceDesignSystemId: 'other' });
    // `other` is tried first and refused (its font is a different file); the real source still wins.
    expect(report.damaged.find((f) => f.path === FONT)?.source?.designSystemId).toBe('acme-source');
  });

  const teamClone = async (h: DsHarness) => {
    await h.h.clones.fetchUserClone(h.h.actorV, h.ds(), { force: true });
    return (await h.h.clones.ensureUserClone(h.h.actorV, h.ds())).repo.root;
  };
  const dsMrs = (h: DsHarness) => h.h.gitlab.mergeRequests().filter((m) => m.project === h.ds().metadata.gitlab.pathWithNamespace);

  it('a catalogue copy that still holds the original is a source; a catalogue that merely differs is not', async () => {
    // A healthy PDF that happens to be plain ASCII looks damaged to the heuristic; the catalogue
    // holds an OLDER, different PDF. The old bytes must never be written over the team's file.
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
    const olderPdf = Buffer.from('%PDF-1.4\n% older draft\n%%EOF\n');
    const font = binary(1);
    // The logo's catalogue copy is a different real image (a stale version), not the logo's original.
    const staleLogo = binary(7, 300);
    const { h, logo, repair } = await setup({ extraFiles: [{ name: 'assets/spec.pdf', content: pdf }], catalogue: { [FONT]: font, 'assets/spec.pdf': olderPdf, [LOGO]: staleLogo } });
    const report = await repair.check(h.h.actorU, h.ds());
    expect(report.damaged.find((f) => f.path === FONT)?.source).toEqual({ kind: 'catalogue', designSystemId: DS_ID, size: font.length });
    expect(report.damaged.find((f) => f.path === 'assets/spec.pdf')?.source).toBeNull();
    expect(report.damaged.find((f) => f.path === LOGO)?.source).toBeNull();
    expect(report.repairable).toEqual([FONT]);
    expect(report.manual).toEqual(expect.arrayContaining(['assets/spec.pdf', LOGO]));
    const out = await repair.repair(h.h.actorU, h.ds(), ctx);
    expect(out.repaired).toEqual([FONT]);
    const root = await teamClone(h);
    expect((await readFile(path.join(root, FONT))).equals(font)).toBe(true);
    expect((await readFile(path.join(root, 'assets/spec.pdf'))).equals(pdf)).toBe(true);
    expect((await readFile(path.join(root, LOGO))).equals(utf8RoundTrip(logo))).toBe(true);
  });

  it('a design system the requester may not read is never taken or named; naming it is refused', async () => {
    const { h, repair } = await setup();
    const canReadSource = async (id: string) => id !== 'acme-source';
    const report = await repair.check(h.h.actorU, h.ds(), { canReadSource });
    expect(report.repairable).toEqual([]);
    expect(report.manual).toEqual([FONT, LOGO]);
    expect(JSON.stringify(report)).not.toContain('acme-source');
    await expect(repair.check(h.h.actorU, h.ds(), { canReadSource, sourceDesignSystemId: 'acme-source' })).rejects.toMatchObject({ code: 'WORKSPACE_ACCESS_DENIED', status: 403 });
  });

  it('refuses while the requester has unpublished work of their own, so it never ships under the repair', async () => {
    const { h, repair } = await setup();
    await h.edit(h.h.actorU, { 'tokens.css': ':root {\n  --color-primary: #ff6600;\n}\n' });
    await expect(repair.repair(h.h.actorU, h.ds(), ctx)).rejects.toMatchObject({ code: 'DS_REPAIR_HAS_UNPUBLISHED_WORK', status: 409 });
    expect(dsMrs(h)).toHaveLength(0);
    const root = await teamClone(h);
    expect(await readFile(path.join(root, 'tokens.css'), 'utf8')).not.toContain('#ff6600');
  });
});
