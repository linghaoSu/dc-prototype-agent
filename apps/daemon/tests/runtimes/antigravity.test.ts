import { describe, expect, it } from 'vitest';

import { antigravityAgentDef, parseAntigravityModels } from '../../src/runtimes/defs/antigravity.js';
import { classifyAgentAuthFailure } from '../../src/runtimes/auth.js';
import { createJsonEventStreamHandler } from '../../src/runtimes/json-event-stream.js';
import { agentLoginCommand } from '../../src/services/agent-login.js';
import { isRotatingLogin, loginFileSpec } from '../../src/services/login-files.js';

describe('antigravity runtime def and login', () => {
  it('parses `agy models` tab-separated output and skips header lines', () => {
    const stdout = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
    ].join('\n');
    const parsed = parseAntigravityModels(stdout);
    expect(parsed).toEqual([
      { id: 'default', label: 'Default (CLI config)' },
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    ]);
  });

  it('builds headless stream-json args with optional resume, log-file, add-dir, and model', () => {
    const args = antigravityAgentDef.buildArgs(
      'hello',
      [],
      ['/tmp/extra'],
      { model: 'gemini-4-neon-high' },
      { resumeSessionId: 'conv-123', agentLogFilePath: '/tmp/agy.log' },
    );
    expect(args).toEqual([
      '--no-server',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--conversation',
      'conv-123',
      '--log-file',
      '/tmp/agy.log',
      '--add-dir',
      '/tmp/extra',
      '--model',
      'gemini-4-neon-high',
    ]);
  });

  it('parses agy stream-json init, step_update, tool_info, usage, and result frames', () => {
    const events: Array<Record<string, unknown>> = [];
    const handler = createJsonEventStreamHandler('antigravity', (ev) => events.push(ev));
    handler.feed(
      [
        JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { cwd: '/work' } }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-1',
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'agent_response',
            text_delta: 'Hello ',
          },
        }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-1',
            step_index: 2,
            state: 'DONE',
            step_type: 'tool_call',
            tool_info: { call_id: 't1', name: 'read_file', arguments: { path: 'a.txt' }, result: 'ok' },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-1',
            status: 'SUCCESS',
            response: 'Hello world',
            usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50 },
          },
        }),
      ].join('\n') + '\n',
    );
    handler.flush();

    expect(events.find((e) => e.type === 'session_id')).toEqual({ type: 'session_id', sessionId: 'conv-1' });
    expect(events.find((e) => e.type === 'text_delta')).toEqual({ type: 'text_delta', text: 'Hello ' });
    expect(events.find((e) => e.type === 'tool_use')).toEqual({
      type: 'tool_use',
      id: 't1',
      name: 'read_file',
      input: { path: 'a.txt' },
    });
    expect(events.find((e) => e.type === 'tool_result')).toEqual({
      type: 'tool_result',
      tool_use_id: 't1',
      content: 'ok',
      is_error: false,
    });
    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { input_tokens: 100, output_tokens: 20, thought_tokens: 5, cached_read_tokens: 50 },
    });
    expect(events.find((e) => e.type === 'result')).toEqual({ type: 'result', subtype: 'success', is_error: false });
  });

  it('classifies agy login --status auth failures vs signed-in output', () => {
    expect(classifyAgentAuthFailure('antigravity', "Error: not signed in; run 'agy login' to sign in")).toMatchObject({
      status: 'missing',
    });
    expect(classifyAgentAuthFailure('antigravity', 'Signed in as user@example.com (Google OAuth).')).toBeNull();
  });

  it('registers login file spec and interactive login command for antigravity', () => {
    const spec = loginFileSpec('antigravity', 'antigravity-oauth-token');
    expect(spec).not.toBeNull();
    expect(isRotatingLogin(spec!)).toBe(true);
    expect(agentLoginCommand('antigravity', { cols: 100, rows: 24 })).toEqual([
      'script',
      '-qfec',
      'stty cols 100 rows 24; exec agy login --no-browser',
      '/dev/null',
    ]);
  });
});
