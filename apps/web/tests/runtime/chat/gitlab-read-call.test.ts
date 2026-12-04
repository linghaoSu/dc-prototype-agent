/**
 * #27 G3 — 执行记录里的 GitLab 读取行:从一次工具调用认出「读了哪个仓库、什么动作、
 * 几个文件」,以及失败时「为什么」。只取元数据(入参、响应里的 ref / sha / 仓库路径、
 * 错误码),**从不**取文件内容。纯函数,不启 jsdom。
 */
import { describe, expect, it } from 'vitest';

import { gitLabReadSummary } from '../../../src/runtime/chat/gitlab-read';

const bash = (command: string) => ['Bash', { command }] as const;

describe('gitLabReadSummary — recognising the call', () => {
  it('od / designloom / "$OD_BIN" invocations, inside shell wrappers and && chains', () => {
    expect(gitLabReadSummary(...bash('od gitlab read ai-engineering/infery-ui src/App.tsx src/theme.css --ref main'))).toMatchObject({ action: 'read', repo: 'ai-engineering/infery-ui', ref: 'main', files: 2, failure: null });
    expect(gitLabReadSummary(...bash('"$OD_NODE_BIN" "$OD_BIN" gitlab tree https://gitlab.example.test/ai-engineering/infery-ui/-/tree/main --recursive --json'))).toMatchObject({ action: 'tree', repo: 'ai-engineering/infery-ui' });
    expect(gitLabReadSummary(...bash("/bin/zsh -lc 'cd /tmp && designloom gitlab clone-ro git@gitlab.example.test:ai-engineering/infery-ui.git --ref v1.0.0'"))).toMatchObject({ action: 'clone', repo: 'ai-engineering/infery-ui', ref: 'v1.0.0' });
    expect(gitLabReadSummary(...bash('od gitlab issue ai-engineering/infery-ui 12 --notes'))).toMatchObject({ action: 'issue', repo: 'ai-engineering/infery-ui', iid: 12 });
    expect(gitLabReadSummary(...bash('od gitlab mr list ai-engineering/infery-ui --state opened'))).toMatchObject({ action: 'mrs', repo: 'ai-engineering/infery-ui' });
    expect(gitLabReadSummary(...bash('od gitlab repos --search infery'))).toMatchObject({ action: 'search', repo: null, query: 'infery' });
    expect(gitLabReadSummary(...bash('od gitlab resolve …-engineering/infery-ui'))).toMatchObject({ action: 'resolve', repo: '…-engineering/infery-ui' });
    expect(gitLabReadSummary(...bash('od gitlab read ai-engineering/infery-ui a.ts@feature/x b.ts@feature/x'))).toMatchObject({ files: 2, ref: 'feature/x' });
  });

  it('the MCP gitlab_* tools, bare or namespaced', () => {
    expect(gitLabReadSummary('mcp__open-design__gitlab_read_files', { repo: 'ai-engineering/infery-ui', paths: ['a', 'b', 'c'], ref: 'main' })).toMatchObject({ action: 'read', repo: 'ai-engineering/infery-ui', files: 3, ref: 'main' });
    expect(gitLabReadSummary('gitlab_get_merge_request', { repo: 'x/y', iid: 34 })).toMatchObject({ action: 'mr', iid: 34 });
    expect(gitLabReadSummary('gitlab_search_repos', { search: 'ui' })).toMatchObject({ action: 'search', query: 'ui' });
  });

  it('is null for everything else (other od verbs, plain git, a grep for "gitlab")', () => {
    expect(gitLabReadSummary(...bash('od tools directions --id x'))).toBeNull();
    expect(gitLabReadSummary(...bash('git clone https://gitlab.example.test/x/y.git'))).toBeNull();
    expect(gitLabReadSummary(...bash('grep -r gitlab src'))).toBeNull();
    expect(gitLabReadSummary('Read', { file_path: 'gitlab/read.ts' })).toBeNull();
    expect(gitLabReadSummary('mcp__other__gitlab_create_branch', { repo: 'x/y' })).toBeNull();
    // S6: only Design Loom's own MCP server (`open-design`, or the bare tool name).
    // A third-party GitLab MCP with the same tool names keeps its normal row and output.
    expect(gitLabReadSummary('mcp__gitlab__gitlab_read_files', { repo: 'x/y', paths: ['a'] })).toBeNull();
    expect(gitLabReadSummary('mcp__other-server__gitlab_list_tree', { repo: 'x/y' })).toBeNull();
  });
});

describe('gitLabReadSummary — results: metadata only, failures by code', () => {
  it('a JSON response pins the canonical repository path, ref and short sha', () => {
    const content = JSON.stringify({ repository: { repositoryId: 1, pathWithNamespace: 'ai-engineering/infery-ui' }, ref: 'main', sha: '1a2b3c4d5e6f'.padEnd(40, '0'), files: [{ path: 'a', status: 'ok', content: 'SECRET CODE' }] });
    const s = gitLabReadSummary('gitlab_read_files', { repo: '…-engineering/infery-ui', paths: ['a'] }, { content, isError: false });
    expect(s).toMatchObject({ repo: 'ai-engineering/infery-ui', ref: 'main', sha: '1a2b3c4', files: 1, failure: null });
    expect(JSON.stringify(s)).not.toContain('SECRET');
  });

  it('error codes map to the reason shown to the user', () => {
    const cases: Array<[string, string]> = [
      ['designloom gitlab: the repository does not exist or your GitLab account cannot read it (GITLAB_REPO_UNAVAILABLE)', 'unavailable'],
      ['{"error":{"code":"GITLAB_REF_NOT_FOUND","message":"x"}}', 'not-found'],
      ['od gitlab: m (GITLAB_REF_AMBIGUOUS)\nCandidates:\n  a/infery-ui', 'ambiguous'],
      ['od gitlab: too many (GITLAB_READ_RATE_LIMITED); retry in 7s', 'rate-limited'],
      ['od gitlab: not set up (GITLAB_READ_NOT_CONFIGURED)', 'not-configured'],
      ['od gitlab: off (GITLAB_READ_DISABLED)', 'disabled'],
      ['Error: spawn ENOENT', 'other'],
    ];
    for (const [content, failure] of cases) {
      expect(gitLabReadSummary(...bash('od gitlab read a/b x.ts'), { content, isError: true })?.failure, content).toBe(failure);
    }
  });

  it('a CLI error line counts even when the shell swallowed the exit code', () => {
    expect(gitLabReadSummary(...bash('od gitlab tree a/b || true'), { content: 'od gitlab: m (GITLAB_REPO_UNAVAILABLE)', isError: false })?.failure).toBe('unavailable');
    expect(gitLabReadSummary(...bash('od gitlab read a/b x.md'), { content: '==> x.md <==\nwe saw (GITLAB_REPO_UNAVAILABLE) in a doc\n', isError: false })?.failure).toBeNull();
  });
});
