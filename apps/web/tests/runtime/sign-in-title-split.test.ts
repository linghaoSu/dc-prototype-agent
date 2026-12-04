import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveRunFailureUi } from '../../src/runtime/run-failure-ui';

const LOCAL_AGENT = 'chat.runError.title.signInRequired.other';

describe('local agent sign-in title', () => {
  it.each([
    ['claude', 'AGENT_AUTH_REQUIRED'],
    ['claude', 'UNAUTHORIZED'],
    ['codex', 'AGENT_AUTH_REQUIRED'],
    ['antigravity', 'AGENT_AUTH_REQUIRED'],
  ])('%s 的 %s 使用本地 agent 登录标题', (agentId, code) => {
    expect(resolveRunFailureUi(code, null, agentId).titleKey).toBe(LOCAL_AGENT);
  });

  it('Antigravity 保留终端登录动作', () => {
    const ui = resolveRunFailureUi('AGENT_AUTH_REQUIRED', null, 'antigravity');
    expect(ui.primaryAction).toBe('launch-terminal-auth');
    expect(ui.secondaryRetry).toBe(true);
  });

  it('映射表不再保留历史合并键', () => {
    const src = readFileSync(
      resolve(__dirname, '../../src/runtime/run-failure-ui.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/'chat\.runError\.title\.signInRequired'/);
  });
});
