import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

// Run against the installed package closure, including the final image binary.
// Every database is memory-only; the package root is supplied by its carrier.
const packageRoot = process.argv[2];
assert(packageRoot && isAbsolute(packageRoot), 'An absolute package root is required');
const expectedDriverVersion = process.argv[3];
assert(expectedDriverVersion && /^\d+\.\d+\.\d+$/.test(expectedDriverVersion), 'The carrier must specify its exact SQLite version');
const gc = globalThis.gc;
assert(typeof gc === 'function', 'Run with --expose-gc');
const require = createRequire(join(packageRoot, 'package.json'));
const driverRoot = resolve(dirname(require.resolve('better-sqlite3')), '..');
const driverVersion = JSON.parse(readFileSync(join(driverRoot, 'package.json'), 'utf8')).version;
assert.equal(driverVersion, expectedDriverVersion, 'The runtime SQLite dependency must match its carrier');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
const nativePaths = Object.keys(require.cache).filter(file => file.endsWith('.node') && file.startsWith(driverRoot + sep));
assert.equal(nativePaths.length, 1, 'Exactly one SQLite native binding must be loaded');
const nativePath = nativePaths[0];
assert(typeof nativePath === 'string');
const nativeSha256 = createHash('sha256').update(readFileSync(nativePath)).digest('hex');
const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
console.log(JSON.stringify({ type: 'sqlite-native-runtime', node: process.version, driverVersion, sqliteVersion, nativeSha256, memoryOnly: true }));

db.pragma('foreign_keys = ON');
assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
db.exec('CREATE TABLE nonce (id INTEGER PRIMARY KEY, payload BLOB NOT NULL, label TEXT NOT NULL)');
const payload = Buffer.from([0, 127, 255]);
db.transaction(() => { db.prepare('INSERT INTO nonce VALUES (?, ?, ?)').run(1, payload, 'nonce'); })();
const row = db.prepare('SELECT payload, label FROM nonce WHERE id = ?').get(1);
assert(Buffer.isBuffer(row.payload) && row.payload.equals(payload));
assert.equal(row.label, 'nonce');
assert.throws(db.transaction(() => {
  db.prepare('INSERT INTO nonce VALUES (?, ?, ?)').run(2, payload, 'rollback');
  throw new Error('NONCE_ROLLBACK');
}), /NONCE_ROLLBACK/);
assert.equal(db.prepare('SELECT count(*) AS count FROM nonce').get().count, 1);

const held = db.prepare('SELECT 1 AS ok');
assert.equal(held.get().ok, 1);
const junk = [];
for (let i = 0; i < 300000; i++) {
  db.prepare('SELECT 1 AS ok').get();
  junk.push(new Array(128).fill(i));
  if (junk.length > 1000) junk.shift();
}
// Allocation-driven GC reproduces the Node ObjectWrap regression; explicit GC
// alone did not reproduce it in the former Linux runtime.
assert.equal(held.get().ok, 1);
gc();
assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
db.close();
gc();
console.log(JSON.stringify({ type: 'sqlite-native-complete', allocations: 300000, transactions: true, blobBinding: true, pragmaIntegrity: true, closed: !db.open, memoryOnly: true }));
