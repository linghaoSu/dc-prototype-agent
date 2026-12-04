import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CONNECTOR_RETIREMENT_AUDIT_FILE,
  removeRetiredConnectorCredentials,
  removeRetiredExternalMcpData,
  removeStaleProjectMcpJson,
} from '../../src/migration/retired-connector-credentials.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function dataRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'od-retired-connectors-'));
  dirs.push(dir);
  return dir;
}

describe('removeRetiredConnectorCredentials', () => {
  it('deletes connector secrets and Orbit state, writes one audit record without secrets', async () => {
    const dataDir = await dataRoot();
    await mkdir(path.join(dataDir, 'connectors'));
    await writeFile(
      path.join(dataDir, 'connectors', 'credentials.json'),
      JSON.stringify({ github: { credentials: { provider: 'composio', token: 'gh-secret' } }, notion: { credentials: { provider: 'composio' } } }),
    );
    await writeFile(path.join(dataDir, 'connectors', 'composio-config.json'), '{"apiKey":"composio-secret"}');
    await writeFile(path.join(dataDir, 'connectors', 'composio-catalog-cache.json'), '{}');
    await mkdir(path.join(dataDir, 'orbit'));
    await writeFile(path.join(dataDir, 'orbit', 'summary.json'), '{}');
    await writeFile(path.join(dataDir, 'app-config.json'), '{}');
    const log = vi.fn();

    const result = await removeRetiredConnectorCredentials({ dataDir, log, now: () => new Date('2026-11-19T00:00:00Z') });

    expect(result).toEqual({
      removed: ['connectors/credentials.json', 'connectors/composio-config.json', 'connectors/composio-catalog-cache.json', 'orbit/'],
      connectorAccounts: 2,
    });
    expect((await readdir(dataDir)).sort()).toEqual(['app-config.json', 'retirements']);
    const audit = await readFile(path.join(dataDir, CONNECTOR_RETIREMENT_AUDIT_FILE), 'utf8');
    expect(JSON.parse(audit.trim())).toEqual({
      at: '2026-11-19T00:00:00.000Z',
      event: 'connector-stack-retired',
      removed: result.removed,
      connectorAccounts: 2,
    });
    expect(audit).not.toContain('secret');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('is idempotent and silent when nothing is left', async () => {
    const dataDir = await dataRoot();
    const log = vi.fn();
    await expect(removeRetiredConnectorCredentials({ dataDir, log })).resolves.toEqual({ removed: [], connectorAccounts: 0 });
    expect(await readdir(dataDir)).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps an unexpected file in connectors/ and never throws', async () => {
    const dataDir = await dataRoot();
    await mkdir(path.join(dataDir, 'connectors'));
    await writeFile(path.join(dataDir, 'connectors', 'credentials.json'), 'not json');
    await writeFile(path.join(dataDir, 'connectors', 'notes.txt'), 'keep');

    const result = await removeRetiredConnectorCredentials({ dataDir, log: () => undefined });

    expect(result).toEqual({ removed: ['connectors/credentials.json'], connectorAccounts: 0 });
    expect(await readdir(path.join(dataDir, 'connectors'))).toEqual(['notes.txt']);
    await expect(removeRetiredConnectorCredentials({ dataDir: path.join(dataDir, 'missing') })).resolves.toEqual({ removed: [], connectorAccounts: 0 });
  });

  it('deletes external MCP config, tokens and OAuth clients, keeps other credentials, audits once', async () => {
    const dataDir = await dataRoot();
    await writeFile(path.join(dataDir, 'mcp-config.json'), JSON.stringify({ servers: [{ id: 'gh', headers: { Authorization: 'Bearer cfg-secret' } }, { id: 'fs' }] }));
    await writeFile(path.join(dataDir, 'mcp-tokens.json'), JSON.stringify({ servers: { gh: { accessToken: 'tok-secret', refreshToken: 'ref-secret' } } }));
    await writeFile(path.join(dataDir, 'mcp-oauth-clients.json'), JSON.stringify({ clients: [{ clientId: 'c', clientSecret: 'client-secret' }] }));
    await writeFile(path.join(dataDir, 'media-config.json'), '{"providers":{}}');
    const log = vi.fn();

    const result = await removeRetiredExternalMcpData({ dataDir, log, now: () => new Date('2026-11-19T00:00:00Z') });

    expect(result).toEqual({ removed: ['mcp-config.json', 'mcp-tokens.json', 'mcp-oauth-clients.json'], servers: 2, tokens: 1 });
    expect((await readdir(dataDir)).sort()).toEqual(['media-config.json', 'retirements']);
    const audit = await readFile(path.join(dataDir, CONNECTOR_RETIREMENT_AUDIT_FILE), 'utf8');
    expect(JSON.parse(audit.trim())).toEqual({
      at: '2026-11-19T00:00:00.000Z',
      event: 'external-mcp-retired',
      removed: result.removed,
      servers: 2,
      tokens: 1,
    });
    expect(audit).not.toContain('secret');
    expect(log).toHaveBeenCalledTimes(1);

    await expect(removeRetiredExternalMcpData({ dataDir, log })).resolves.toEqual({ removed: [], servers: 0, tokens: 0 });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('removes only daemon-written .mcp.json files from managed project dirs', async () => {
    const dataDir = await dataRoot();
    const projectsDir = path.join(dataDir, 'projects');
    const external = await dataRoot();
    await mkdir(path.join(projectsDir, 'p-daemon'), { recursive: true });
    await mkdir(path.join(projectsDir, 'p-user'), { recursive: true });
    await writeFile(path.join(projectsDir, 'p-daemon', '.mcp.json'), JSON.stringify({ mcpServers: { gh: { headers: { Authorization: 'Bearer secret' } } } }));
    await writeFile(path.join(projectsDir, 'p-user', '.mcp.json'), JSON.stringify({ mcpServers: {}, note: 'hand-written' }));
    // An imported workspace reached through a symlink is never touched.
    await writeFile(path.join(external, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    await symlink(external, path.join(projectsDir, 'p-linked'));
    const log = vi.fn();

    const result = await removeStaleProjectMcpJson({ dataDir, projectsDir, log, now: () => new Date('2026-11-20T00:00:00Z') });

    expect(result).toEqual({ projects: ['p-daemon'] });
    expect(existsSync(path.join(projectsDir, 'p-daemon', '.mcp.json'))).toBe(false);
    expect(existsSync(path.join(projectsDir, 'p-user', '.mcp.json'))).toBe(true);
    expect(existsSync(path.join(external, '.mcp.json'))).toBe(true);
    const audit = await readFile(path.join(dataDir, CONNECTOR_RETIREMENT_AUDIT_FILE), 'utf8');
    expect(JSON.parse(audit.trim())).toEqual({ at: '2026-11-20T00:00:00.000Z', event: 'project-mcp-json-retired', projects: ['p-daemon'] });
    expect(audit).not.toContain('secret');
    expect(log).toHaveBeenCalledTimes(1);
    await expect(removeStaleProjectMcpJson({ dataDir, projectsDir: path.join(dataDir, 'missing') })).resolves.toEqual({ projects: [] });
  });
});
