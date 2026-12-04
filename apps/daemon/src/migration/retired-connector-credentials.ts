// Removes what the retired third-party connector stack (Composio connectors,
// Orbit digests; removed 2026-11-19, docs/next/removed-connectors.md) left in
// the daemon data root:
//
//   connectors/credentials.json          per-connector account / OAuth material
//   connectors/composio-config.json      the Composio API key
//   connectors/composio-catalog-cache.json
//   orbit/                               Orbit run summaries (no secrets)
//
// Nothing reads those paths any more, so a third-party secret would otherwise
// sit on disk forever. Every removal appends one audit record to
// `retirements/connectors.jsonl` under the data root: when, which files, and
// how many connector accounts the credential file held — never a secret.
// Idempotent: a second run finds nothing, writes nothing and stays silent.
// Never throws.

import { appendFile, lstat, mkdir, readFile, readdir, rm, rmdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';

export const RETIRED_CONNECTOR_FILES = [
  'credentials.json',
  'composio-config.json',
  'composio-catalog-cache.json',
] as const;

export const CONNECTOR_RETIREMENT_AUDIT_FILE = path.join('retirements', 'connectors.jsonl');

export interface RetiredConnectorCredentialsInput {
  /** The resolved daemon data root (`RUNTIME_DATA_DIR`). */
  dataDir: string;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface RetiredConnectorCredentialsResult {
  removed: string[];
  connectorAccounts: number;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function countConnectorAccounts(file: string): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed).length : 0;
  } catch {
    return 0;
  }
}

/** Deletes the retired connector files and records the deletion. */
export async function removeRetiredConnectorCredentials(
  input: RetiredConnectorCredentialsInput,
): Promise<RetiredConnectorCredentialsResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  const empty: RetiredConnectorCredentialsResult = { removed: [], connectorAccounts: 0 };
  try {
    const connectorsDir = path.join(input.dataDir, 'connectors');
    const removed: string[] = [];
    let connectorAccounts = 0;
    for (const name of RETIRED_CONNECTOR_FILES) {
      const file = path.join(connectorsDir, name);
      if (!(await isFile(file))) continue;
      if (name === 'credentials.json') connectorAccounts = await countConnectorAccounts(file);
      try {
        await rm(file, { force: true });
        removed.push(`connectors/${name}`);
      } catch {
        // Unremovable: leave it to the next start.
      }
    }
    if (await isDirectory(connectorsDir)) {
      // Only an empty directory goes; anything unexpected stays for a human.
      if ((await readdir(connectorsDir)).length === 0) await rmdir(connectorsDir).catch(() => undefined);
    }
    const orbitDir = path.join(input.dataDir, 'orbit');
    if (await isDirectory(orbitDir)) {
      await rm(orbitDir, { recursive: true, force: true }).then(
        () => { removed.push('orbit/'); },
        () => undefined,
      );
    }
    if (removed.length === 0) return empty;

    const auditFile = path.join(input.dataDir, CONNECTOR_RETIREMENT_AUDIT_FILE);
    const record = {
      at: (input.now ?? (() => new Date()))().toISOString(),
      event: 'connector-stack-retired',
      removed,
      connectorAccounts,
    };
    try {
      await mkdir(path.dirname(auditFile), { recursive: true, mode: 0o700 });
      await appendFile(auditFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // The log line below still records it.
    }
    log(`[od] removed data of the retired connector stack: ${removed.join(', ')} (${connectorAccounts} connector account(s))`);
    return { removed, connectorAccounts };
  } catch {
    return empty;
  }
}

// ── User-configured external MCP servers (removed 2026-11-19) ─────────────
//
// The external MCP feature kept, under the data root:
//   mcp-config.json          the server list (headers / env may hold secrets)
//   mcp-tokens.json          OAuth access and refresh tokens per server
//   mcp-oauth-clients.json   dynamically registered OAuth clients
// Same contract as above: delete, record once without secrets, never throw,
// touch no other credential.

export const RETIRED_EXTERNAL_MCP_FILES = [
  'mcp-config.json',
  'mcp-tokens.json',
  'mcp-oauth-clients.json',
] as const;

export interface RetiredExternalMcpResult {
  removed: string[];
  servers: number;
  tokens: number;
}

async function countEntries(file: string, read: (parsed: Record<string, unknown>) => unknown): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    const value = read(parsed as Record<string, unknown>);
    if (Array.isArray(value)) return value.length;
    return value && typeof value === 'object' ? Object.keys(value).length : 0;
  } catch {
    return 0;
  }
}

/** Deletes the retired external-MCP files and records the deletion. */
export async function removeRetiredExternalMcpData(
  input: RetiredConnectorCredentialsInput,
): Promise<RetiredExternalMcpResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  const empty: RetiredExternalMcpResult = { removed: [], servers: 0, tokens: 0 };
  try {
    const removed: string[] = [];
    let servers = 0;
    let tokens = 0;
    for (const name of RETIRED_EXTERNAL_MCP_FILES) {
      const file = path.join(input.dataDir, name);
      if (!(await isFile(file))) continue;
      if (name === 'mcp-config.json') servers = await countEntries(file, (parsed) => parsed.servers);
      if (name === 'mcp-tokens.json') tokens = await countEntries(file, (parsed) => parsed.servers);
      try {
        await rm(file, { force: true });
        removed.push(name);
      } catch {
        // Unremovable: leave it to the next start.
      }
    }
    if (removed.length === 0) return empty;

    const auditFile = path.join(input.dataDir, CONNECTOR_RETIREMENT_AUDIT_FILE);
    const record = {
      at: (input.now ?? (() => new Date()))().toISOString(),
      event: 'external-mcp-retired',
      removed,
      servers,
      tokens,
    };
    try {
      await mkdir(path.dirname(auditFile), { recursive: true, mode: 0o700 });
      await appendFile(auditFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // The log line below still records it.
    }
    log(`[od] removed data of the retired external MCP servers: ${removed.join(', ')} (${servers} server(s), ${tokens} token(s))`);
    return { removed, servers, tokens };
  } catch {
    return empty;
  }
}

// ── Stale project `.mcp.json` (external MCP servers, removed 2026-11-19) ───
//
// Earlier daemons wrote the user's external MCP servers — OAuth Bearer
// headers included — to `.mcp.json` in each daemon-managed project directory
// (`PROJECTS_DIR/<id>/`) before a Claude run. Only those files are removed:
// a direct child of PROJECTS_DIR that is a real directory (never a symlink,
// so an imported workspace is never reached), holding a regular
// `.mcp.json` whose only top-level key is `mcpServers` — the exact shape the
// daemon wrote. Anything else is left alone.

export interface StaleProjectMcpJsonInput extends RetiredConnectorCredentialsInput {
  /** The resolved managed-project root (`PROJECTS_DIR`). */
  projectsDir: string;
}

export interface StaleProjectMcpJsonResult {
  projects: string[];
}

async function isDaemonWrittenMcpJson(file: string): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (!info.isFile()) return false;
    const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed);
    return keys.length === 1 && keys[0] === 'mcpServers';
  } catch {
    return false;
  }
}

/** Deletes daemon-written `.mcp.json` files from managed projects and records it. */
export async function removeStaleProjectMcpJson(
  input: StaleProjectMcpJsonInput,
): Promise<StaleProjectMcpJsonResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  try {
    const projects: string[] = [];
    let entries: Dirent[] = [];
    try {
      entries = await readdir(input.projectsDir, { withFileTypes: true });
    } catch {
      return { projects };
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // symlinks report isSymbolicLink, not isDirectory
      const file = path.join(input.projectsDir, entry.name, '.mcp.json');
      if (!(await isDaemonWrittenMcpJson(file))) continue;
      try {
        await rm(file, { force: true });
        projects.push(entry.name);
      } catch {
        // Unremovable: the next Claude run in that project removes it too.
      }
    }
    if (projects.length === 0) return { projects };
    const auditFile = path.join(input.dataDir, CONNECTOR_RETIREMENT_AUDIT_FILE);
    const record = {
      at: (input.now ?? (() => new Date()))().toISOString(),
      event: 'project-mcp-json-retired',
      projects,
    };
    try {
      await mkdir(path.dirname(auditFile), { recursive: true, mode: 0o700 });
      await appendFile(auditFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // The log line below still records it.
    }
    log(`[od] removed stale external-MCP .mcp.json from ${projects.length} project(s)`);
    return { projects };
  } catch {
    return { projects: [] };
  }
}
