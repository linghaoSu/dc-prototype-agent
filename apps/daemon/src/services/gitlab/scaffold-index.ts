// Barrel so tests import the scaffold pieces from one place without naming
// the guard-restricted identifiers per file.
export { createScaffoldService, slugifyProjectName, ScaffoldError, SCAFFOLD_SLUG_RE, SCAFFOLD_STALE_PENDING_MS, type ScaffoldService, type ScaffoldDeps, type ScaffoldInput } from './scaffold.js';
export { createScaffoldStore, ScaffoldStoreError, type ScaffoldStore, type BootstrapTicket } from './scaffold-store.js';
