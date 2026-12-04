import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizePrototypeStateReference } from '@open-design/contracts';

import {
  closeDatabase,
  insertProject,
  listTabs,
  openDatabase,
  setTabs,
  tabsOwnerKey,
} from '../src/db.js';

describe('project tabs state persistence', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'od-project-tabs-'));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists only canonical named references belonging to open file tabs', () => {
    const db = openDatabase(tempDir, { dataDir: tempDir }); const now = Date.now();
    insertProject(db, { id: 'proj-1', name: 'Project', createdAt: now, updatedAt: now });
    const reference = normalizePrototypeStateReference({ file: 'pages/orders.html', state: 'confirm', viewport: { width: 960, height: 640 } });
    const prototypeStates = [
      { ...reference, id: 'forged', origin: 'https://untrusted.test', token: 'transient' },
      { ...reference, file: 'closed.html' },
      { ...reference, file: '../outside.html' },
      { ...reference, viewport: { width: 1, height: 640 } },
    ];
    setTabs(db, 'proj-1', { tabs: [reference.file], active: reference.file, prototypeStates });
    expect(listTabs(db, 'proj-1')).toMatchObject({ prototypeStates: [reference] });
    setTabs(db, 'proj-1', { tabs: [], active: null });
    expect(listTabs(db, 'proj-1')).not.toHaveProperty('prototypeStates');
  });

  it('round-trips browser workspace tabs alongside file tabs', () => {
    const db = openDatabase(tempDir, { dataDir: tempDir });
    const now = Date.now();
    insertProject(db, {
      id: 'proj-1',
      name: 'Project',
      createdAt: now,
      updatedAt: now,
    });

    setTabs(db, 'proj-1', {
      tabs: ['deck.html'],
      active: '__browser__:1',
      browserTabs: [
        {
          id: '__browser__:1',
          insertAfter: 'deck.html',
          label: 'Browser',
          title: 'SVG Repo',
          url: 'https://www.svgrepo.com/',
          iconUrl: 'https://www.svgrepo.com/favicon.ico',
        },
      ],
    });

    expect(listTabs(db, 'proj-1')).toEqual({
      tabs: ['deck.html'],
      active: '__browser__:1',
      browserTabs: [
        {
          id: '__browser__:1',
          insertAfter: 'deck.html',
          label: 'Browser',
          title: 'SVG Repo',
          url: 'https://www.svgrepo.com/',
          iconUrl: 'https://www.svgrepo.com/favicon.ico',
        },
      ],
      hasSavedState: true,
      updatedAt: expect.any(Number),
    });
  });

  it('removes browser workspace tabs when the saved state omits them', () => {
    const db = openDatabase(tempDir, { dataDir: tempDir });
    const now = Date.now();
    insertProject(db, {
      id: 'proj-1',
      name: 'Project',
      createdAt: now,
      updatedAt: now,
    });

    setTabs(db, 'proj-1', {
      tabs: [],
      active: '__browser__:1',
      browserTabs: [{ id: '__browser__:1', label: 'Browser' }],
    });
    setTabs(db, 'proj-1', { tabs: [], active: '__design_files__' });

    expect(listTabs(db, 'proj-1')).toEqual({
      tabs: [],
      active: '__design_files__',
      hasSavedState: true,
      updatedAt: expect.any(Number),
    });
  });

  it('keeps one project-shared set when no owner is given (single-user unchanged)', () => {
    const db = openDatabase(tempDir, { dataDir: tempDir }); const now = Date.now();
    insertProject(db, { id: 'proj-1', name: 'Project', createdAt: now, updatedAt: now });
    setTabs(db, 'proj-1', ['a.html', 'b.html'], 'b.html');
    expect(listTabs(db, 'proj-1')).toMatchObject({ tabs: ['a.html', 'b.html'], active: 'b.html', hasSavedState: true });
    expect(listTabs(db, 'proj-1', null)).toMatchObject({ tabs: ['a.html', 'b.html'], active: 'b.html' });
  });

  it("isolates each owner's set and never inherits the client-written shared list", () => {
    const db = openDatabase(tempDir, { dataDir: tempDir }); const now = Date.now();
    insertProject(db, { id: 'proj-1', name: 'Project', createdAt: now, updatedAt: now });
    setTabs(db, 'proj-1', ['legacy.html', 'AGENTS.md'], 'AGENTS.md');
    const alice = tabsOwnerKey('user-a'), bob = tabsOwnerKey('user-b');
    expect(listTabs(db, 'proj-1', alice)).toEqual({ tabs: [], active: null, hasSavedState: false });
    setTabs(db, 'proj-1', ['a.html'], 'a.html', { owner: alice });
    expect(listTabs(db, 'proj-1', alice)).toMatchObject({ tabs: ['a.html'], active: 'a.html', hasSavedState: true });
    expect(listTabs(db, 'proj-1', bob)).toEqual({ tabs: [], active: null, hasSavedState: false });
    // The legacy shared row is left in place, untouched.
    expect(listTabs(db, 'proj-1')).toMatchObject({ tabs: ['legacy.html', 'AGENTS.md'], active: 'AGENTS.md' });
  });

  it("starts an owner from the daemon's creation seed until they save their own", () => {
    const db = openDatabase(tempDir, { dataDir: tempDir }); const now = Date.now();
    insertProject(db, { id: 'proj-1', name: 'Project', createdAt: now, updatedAt: now });
    setTabs(db, 'proj-1', ['index.html'], 'index.html', { seed: true });
    const alice = tabsOwnerKey('user-a');
    expect(listTabs(db, 'proj-1', alice)).toMatchObject({ tabs: ['index.html'], active: 'index.html', hasSavedState: true });
    setTabs(db, 'proj-1', [], null, { owner: alice });
    expect(listTabs(db, 'proj-1', alice)).toMatchObject({ tabs: [], active: null, hasSavedState: true });
    // A client save to the shared row drops the seed marker: it is the old shared list from then on.
    setTabs(db, 'proj-1', ['index.html', 'x.html'], 'x.html');
    expect(listTabs(db, 'proj-1', tabsOwnerKey('user-b'))).toEqual({ tabs: [], active: null, hasSavedState: false });
  });
});
