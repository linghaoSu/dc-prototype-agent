// #24b step 5.0 — the pure request / failure / completeness helpers that
// `startChatRun` reads live in their own modules; `server.ts` only imports
// them. This pins the seam so step 5.1 (moving `startChatRun` itself) can
// import them instead of carrying them on its deps.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const serverSource = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');

describe('chat-run request helpers seam (#24b step 5.0)', () => {
  it('server.ts defines none of the moved helpers and imports them from their modules', () => {
    for (const name of [
      'composeChatUserRequestForAgent', 'renderResumeContinuationContext', 'formAnswerTransitionForCurrentPrompt',
      'telemetryPromptFromRunRequest', 'FORM_ANSWERS_HEADER_RE', 'FORM_ANSWERED_SYSTEM_OVERRIDE', 'FORM_ANSWERED_GENERIC_OVERRIDE',
      'createSseErrorPayload', 'rewriteKnownAgentStreamError', 'agentFailureIdentity',
      'captureRunWorkCompletenessSignals', 'filesystemWriteFileNamesFromRunEvents', 'filesystemEmptyAnswerFallbackText',
      'ASK_USER_SCAN_CAP', 'TERMINAL_RUN_STATUSES',
    ]) {
      expect(serverSource, `${name} is not declared in server.ts`).not.toMatch(new RegExp(`^(export )?(async )?(function|const) ${name}\\b`, 'm'));
    }
    expect(serverSource).toContain("from './runtimes/chat-run-request.js'");
    expect(serverSource).toContain("from './runtimes/run-failure-identity.js'");
    expect(serverSource).toContain("from './runtimes/run-artifacts.js'");
    expect(serverSource).toContain("from './run-result.js'");
  });

  it('the modules are type-checked and export the moved names', async () => {
    const request = await import('../../src/runtimes/chat-run-request.js');
    const failure = await import('../../src/runtimes/run-failure-identity.js');
    const artifacts = await import('../../src/runtimes/run-artifacts.js');
    const result = await import('../../src/run-result.js');
    expect(typeof request.composeChatUserRequestForAgent).toBe('function');
    expect(typeof request.formAnswerTransitionForCurrentPrompt).toBe('function');
    expect(request.FORM_ANSWERED_SYSTEM_OVERRIDE).toContain('OVERRIDE');
    expect(typeof failure.createSseErrorPayload).toBe('function');
    expect(failure.agentFailureIdentity({ name: 'Codex' })).toEqual({ agentName: 'Codex' });
    expect(typeof artifacts.captureRunWorkCompletenessSignals).toBe('function');
    expect(artifacts.filesystemEmptyAnswerFallbackText([])).toBe('Wrote project files.');
    expect(artifacts.ASK_USER_SCAN_CAP).toBe(256 * 1024);
    expect([...result.TERMINAL_RUN_STATUSES].sort()).toEqual(['canceled', 'failed', 'succeeded']);
    for (const source of ['runtimes/chat-run-request.ts', 'runtimes/run-failure-identity.ts']) {
      expect(fs.readFileSync(path.join(SRC, source), 'utf8').split('\n')[0]).not.toMatch(/@ts-nocheck/);
    }
  });
});
