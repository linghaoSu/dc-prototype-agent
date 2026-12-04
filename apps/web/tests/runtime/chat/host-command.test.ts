/**
 * 执行记录:宿主 `od` 命令行 → 摘要(纯函数,不启 jsdom)。
 *
 * agent 通过 `"$OD_NODE_BIN" "$OD_BIN" tools …` 调宿主工具。原来这些行按普通 shell 画:
 * 标题里是没展开的 `$OD_NODE_BIN` / `$OD_BIN`,展开后整份 tokens.css 倒在折叠区。
 * 三种调用形态(`$OD_BIN`、裸 `od` / `designloom`、`node …/cli.js`)都要认。
 */
import { describe, expect, it } from 'vitest';

import { commandFailureDetail, compactHostInvocation, hostCommandSummary, truncateLines } from '../../../src/runtime/chat/host-command';

describe('hostCommandSummary', () => {
  it('design-systems read in all three invocation shapes', () => {
    for (const command of [
      '"$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path tokens.css',
      'od tools design-systems read --path tokens.css',
      'designloom tools design-systems read --path=tokens.css',
      'node /Users/x/open-design/apps/daemon/dist/cli.js tools design-systems read --path tokens.css',
      "/bin/zsh -lc 'cd /tmp/p && \"$OD_NODE_BIN\" \"$OD_BIN\" tools design-systems read --path tokens.css'",
      '${OD_NODE_BIN} ${OD_BIN} tools design-systems read --path preview/app.html --design-system user:x | head -200',
    ]) {
      const s = hostCommandSummary(command);
      expect(s, command).not.toBeNull();
      expect(s!.action, command).toBe('ds-read');
    }
    expect(hostCommandSummary('"$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path preview/app.html')).toMatchObject({ target: 'app.html', detail: 'preview/app.html', command: 'od tools design-systems read' });
  });

  it('the families agents run, with their key argument', () => {
    const cases: Array<[string, Partial<ReturnType<typeof hostCommandSummary> & object>]> = [
      ['"$OD_NODE_BIN" "$OD_BIN" tools directions', { action: 'directions', target: null }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools directions --id editorial-mono --json', { action: 'direction', target: 'editorial-mono' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools live-artifacts create --input artifact.json', { action: 'live-create' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools live-artifacts update --artifact-id la_1 --input a.json', { action: 'live-update', target: 'la_1' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools live-artifacts refresh --artifact-id la_1', { action: 'live-refresh', target: 'la_1' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools live-artifacts list', { action: 'live-list' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools deliverable-syntax check --json', { action: 'deliverable-check' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools design-intake design-system-package-audit --path . --fail-on-warnings', { action: 'ds-audit' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools design-intake github-design-context --repo acme/ui', { action: 'github-context' }],
      // Pre-rename name, still accepted as a hidden alias.
      ['"$OD_NODE_BIN" "$OD_BIN" tools connectors design-system-package-audit --path .', { action: 'ds-audit' }],
      ['"$OD_NODE_BIN" "$OD_BIN" research search --query "dashboard patterns" --max-sources 5', { action: 'research', target: 'dashboard patterns' }],
      ['"$OD_NODE_BIN" "$OD_BIN" skill show od-next-media-inputs', { action: 'skill', target: 'od-next-media-inputs' }],
      ['"$OD_NODE_BIN" "$OD_BIN" media wait mt_1', { action: 'media-wait' }],
      ['od page components index.html', { action: 'other', command: 'od page components' }],
      ['"$OD_NODE_BIN" "$OD_BIN" tools design-systems --help', { action: 'help', command: 'od tools design-systems' }],
    ];
    for (const [command, expected] of cases) expect(hostCommandSummary(command), command).toMatchObject(expected);
  });

  it('is null for mixed commands, unix od, other tools, and gitlab (its own row)', () => {
    expect(hostCommandSummary('ls -a; command -v python3; "$OD_NODE_BIN" "$OD_BIN" tools design-systems --help')).toBeNull();
    expect(hostCommandSummary('od -c file.bin')).toBeNull();
    expect(hostCommandSummary('cat tokens.css')).toBeNull();
    expect(hostCommandSummary('"$OD_NODE_BIN" "$OD_BIN" gitlab read a/b x.ts')).toBeNull();
    expect(hostCommandSummary('"$OD_NODE_BIN" "$OD_BIN" tools design-systems read --path a.css > out.css')).toBeNull();
  });
});

describe('compactHostInvocation', () => {
  it('folds the interpreter + script into od, leaves everything else', () => {
    expect(compactHostInvocation('ls -a; command -v python3; "$OD_NODE_BIN" "$OD_BIN" tools design-systems --help')).toBe('ls -a; command -v python3; od tools design-systems --help');
    expect(compactHostInvocation('${OD_NODE_BIN} ${OD_BIN} media wait x')).toBe('od media wait x');
    expect(compactHostInvocation('"$OD_BIN" tools directions')).toBe('od tools directions');
    expect(compactHostInvocation('node /a/b/apps/daemon/dist/cli.js page list')).toBe('od page list');
    expect(compactHostInvocation('echo "$OD_BINARY"; node script.js')).toBe('echo "$OD_BINARY"; node script.js');
  });
});

describe('commandFailureDetail', () => {
  it('reads the exit code when the agent reported it and keeps the last lines', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const d = commandFailureDetail(`Exit code 127\n${lines.join('\n')}\nzsh: command not found: python3`);
    expect(d.exitCode).toBe(127);
    expect(d.tail.at(-1)).toBe('zsh: command not found: python3');
    expect(d.tail).toHaveLength(8);
    expect(d.omittedLines).toBe(23);
    expect(d.tail.join('\n')).not.toContain('Exit code');
  });

  it('no exit code in the output → null, never a guess; empty output → no tail', () => {
    expect(commandFailureDetail('error: unknown option --help')).toEqual({ exitCode: null, tail: ['error: unknown option --help'], omittedLines: 0 });
    expect(commandFailureDetail('Process exited with code 2')).toMatchObject({ exitCode: 2, tail: [] });
    expect(commandFailureDetail('')).toEqual({ exitCode: null, tail: [], omittedLines: 0 });
  });
});
describe('commandFailureDetail · 哪个文件不存在(#86)', () => {
  it('认工具自己报的几种固定句式,只留文件名并去重', () => {
    const d = commandFailureDetail([
      'Exit code 2',
      'ok line',
      'rg: /od/run-tmp/r/gitlab/x/src/components/CardGrid.vue: No such file or directory (os error 2)',
      'cat: docs/a.md: No such file or directory',
      "sed: can't read b.css: No such file or directory",
      "ls: cannot access 'c dir/d.ts': No such file or directory",
      "head: cannot open 'e.html' for reading: No such file or directory",
      'zsh:1: no such file or directory: ./f.sh',
      'cat: docs/a.md: No such file or directory',
    ].join('\n'));
    expect(d.exitCode).toBe(2);
    expect(d.missingFiles).toEqual(['CardGrid.vue', 'a.md', 'b.css', 'd.ts', 'e.html', 'f.sh']);
  });

  it('输出没明说就不带这个字段', () => {
    expect(commandFailureDetail('boom')).not.toHaveProperty('missingFiles');
  });

  it('tailLines 可以放开,一行都不省略', () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const d = commandFailureDetail(body, { tailLines: Number.POSITIVE_INFINITY });
    expect(d.tail).toHaveLength(30);
    expect(d.omittedLines).toBe(0);
  });
});


describe('truncateLines', () => {
  it('keeps the first N lines and counts the rest', () => {
    expect(truncateLines('a\nb\nc\nd', 2)).toEqual({ text: 'a\nb', omitted: 2 });
    expect(truncateLines('a\nb', 5)).toEqual({ text: 'a\nb', omitted: 0 });
  });
});
