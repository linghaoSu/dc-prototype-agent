// #24b step 5.1 — run START lives in `runtimes/chat-run-start.ts`:
// `createChatRunStarter(deps)` returns the `(chatBody, run) => Promise<void>`
// `startServer` used to define inline, and `startServer` keeps the value under
// its original name. This pins the seam; the behavior is covered by chat-route,
// tests/runtimes, the OD Next server suites and the run-end hook runs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const serverSource = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
const starterSource = fs.readFileSync(path.join(SRC, 'runtimes', 'chat-run-start.ts'), 'utf8');

describe('chat run start seam (#24b step 5.1)', () => {
  it('startServer takes startChatRun from createChatRunStarter and defines no run start of its own', () => {
    expect(serverSource).toContain('const startChatRun = createChatRunStarter({');
    expect(serverSource).not.toContain('const startChatRun = async (chatBody, run) => {');
    for (const name of ['createRunTermination(', 'createRunEndHooks(', 'spawnAgentChild(', 'createRunLifecycleTracer(', 'preparePromptFileForAgent(', 'resolveAgentLaunch(']) {
      expect(serverSource, `${name} belongs to the starter now`).not.toContain(name);
    }
    expect(starterSource).toContain('export function createChatRunStarter(deps: ChatRunStartDeps) {');
    // Step 5.2 typed the closure's parameters; `chatBody` stays the open record the route hands over.
    expect(starterSource).toContain('const startChatRun = async (chatBody: Record<string, any>, run: ChatRun) => {');
    expect(starterSource).toContain('return startChatRun;');
    expect(starterSource.split('\n')[0]).not.toMatch(/@ts-nocheck/);
  });

  it('the host parameter is `deps` and no callback parameter in the body shadows it', () => {
    const code = starterSource.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    expect(code).not.toMatch(/\(\s*deps\s*[,)]|,\s*deps\s*[,:)]/);
    // The body has a callback parameter literally named `host` (the linked-dir
    // mounts); the host name was chosen so that one keeps resolving locally.
    expect(starterSource).toContain('linkedDirs.map((host) => ({ host, mode:');
  });

  it('every `deps.<name>` the module reads is declared on ChatRunStartDeps, and the getters are the late-assigned roots', () => {
    const iface = /export interface ChatRunStartDeps \{([\s\S]*?)\n\}/.exec(starterSource)![1]!;
    const declared = new Set([...iface.matchAll(/^\s+(?:readonly )?(\w+)[?]?:/gm)].map((m) => m[1]!));
    const read = new Set([...starterSource.matchAll(/\bdeps\.(\w+)/g)].map((m) => m[1]!));
    for (const name of read) expect(declared, `deps.${name} is declared`).toContain(name);
    for (const name of declared) expect(read, `${name} is read somewhere`).toContain(name);
    const getters = new Set([...iface.matchAll(/^\s+readonly (\w+):/gm)].map((m) => m[1]!));
    expect([...getters].sort()).toEqual([
      'daemonUrl', 'desktopArtifactExporter', 'executionIsolation', 'inheritedEnvironment',
      'loginFileWriteBacks', 'odNextComplexProductionResolver', 'odNextExecutionPreflightResolver',
    ]);
    const call = serverSource.slice(serverSource.indexOf('const startChatRun = createChatRunStarter({'));
    for (const name of getters) expect(call).toContain(`get ${name}() { return ${name}; }`);
  });
});
