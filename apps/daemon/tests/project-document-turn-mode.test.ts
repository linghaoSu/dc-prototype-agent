import type http from 'node:http';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startServer } from '../src/server.js';

let server: http.Server, baseUrl: string, fixtureDir: string;
let shutdown: (() => Promise<void> | void) | undefined;
beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'document-mode-cli-'));
  const bin = path.join(fixtureDir, 'codex-fixture');
  await writeFile(bin, '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("codex-cli 0.147.0"); process.exit(0); }\nif (process.argv.includes("--help")) { console.log("Usage: codex exec"); process.exit(0); }\nif (process.argv.includes("login")) { console.log("Logged in"); process.exit(0); }\nprocess.stdin.resume(); setTimeout(() => process.exit(0), 2000);\n');
  await chmod(bin, 0o755);
  const started = await startServer({ port: 0, returnServer: true }) as { url: string; server: http.Server; shutdown?: () => Promise<void> | void };
  server = started.server; baseUrl = started.url; shutdown = started.shutdown;
  const configured = await fetch(`${baseUrl}/api/app-config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: 'codex', agentCliEnv: { codex: { CODEX_BIN: bin, CODEX_HOME: fixtureDir } }, telemetry: { metrics: false, content: false, artifactManifest: false }, privacyDecisionAt: Date.now() }) });
  expect(configured.status).toBe(200);
});
afterAll(async () => { await shutdown?.(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(fixtureDir, { recursive: true, force: true }); });

it.each(['plan', 'chat'] as const)('a document design turn on stored %s remains per-turn after the real POST and GET', async sessionMode => {
  const projectId = `document-mode-${sessionMode}-${Date.now()}`;
  const created = await fetch(`${baseUrl}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: projectId, name: 'Document turn mode fixture', sessionMode }) });
  expect(created.status).toBe(200);
  const { conversationId } = await created.json() as { conversationId: string };
  const assistantMessageId = `${projectId}-assistant`;
  const request = { projectId, conversationId, assistantMessageId, agentId: 'codex',
    message: 'Generate the project business document.', currentPrompt: 'Generate the project business document.',
    sessionMode: 'design', skillIds: ['prototype-spec-doc'] };
  const response = await fetch(`${baseUrl}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  expect(response.status).toBe(202);
  const accepted = await response.json() as { runId: string };
  const messagesResponse = await fetch(`${baseUrl}/api/projects/${projectId}/conversations/${conversationId}/messages`);
  expect(messagesResponse.status).toBe(200);
  const messages = await messagesResponse.json() as { messages: Array<{ id: string; sessionMode?: string; runId?: string }> };
  expect(messages.messages.find(message => message.id === assistantMessageId)).toMatchObject({ sessionMode: 'design', runId: accepted.runId });
  const storedResponse = await fetch(`${baseUrl}/api/projects/${projectId}/conversations`);
  expect(storedResponse.status).toBe(200);
  const stored = await storedResponse.json() as { conversations: Array<{ id: string; sessionMode: string }> };
  expect(stored.conversations.find(conversation => conversation.id === conversationId)?.sessionMode).toBe(sessionMode);
  // Cancel this finite transport fixture before a real model could run.
  const cancel = await fetch(`${baseUrl}/api/runs/${accepted.runId}/cancel`, { method: 'POST' });
  expect([200, 202, 409]).toContain(cancel.status);
});
