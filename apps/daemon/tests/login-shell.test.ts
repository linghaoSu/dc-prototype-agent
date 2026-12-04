// #58: on the Linux CI image `SHELL` is unset and there is no zsh, so the
// login-shell wrapper (`od plugin share`, the gh calls) spawned `/bin/zsh`
// and failed with ENOENT — a 500 on the share route. The shell is resolved
// once: `$SHELL` when set, else `/bin/zsh` when it exists, else `/bin/sh`.

import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';

import { execCommandViaLoginShell, resolveLoginShell } from '../src/services/login-shell.js';

const POSIX = process.platform !== 'win32';

describe('login shell resolution', () => {
  const previousShell = process.env.SHELL;
  afterEach(() => {
    if (previousShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = previousShell;
  });

  it('prefers $SHELL, then an existing /bin/zsh, then /bin/sh', () => {
    expect(resolveLoginShell({ SHELL: '/usr/local/bin/fish' }, () => true)).toBe('/usr/local/bin/fish');
    expect(resolveLoginShell({ SHELL: '  ' }, (candidate) => candidate === '/bin/zsh')).toBe('/bin/zsh');
    expect(resolveLoginShell({}, (candidate) => candidate === '/bin/zsh')).toBe('/bin/zsh');
    // No SHELL and no zsh (the CI image): the POSIX shell every image has.
    expect(resolveLoginShell({}, () => false)).toBe('/bin/sh');
  });

  it.skipIf(!POSIX)('runs a command with SHELL unset even where zsh is absent', async () => {
    delete process.env.SHELL;
    const result = await execCommandViaLoginShell('printf', ['%s', 'ok'], {}, { shellExists: (candidate) => candidate === '/bin/sh' && fs.existsSync(candidate) });
    expect(result.ok, result.stderr).toBe(true);
    expect(result.stdout).toBe('ok');
  });
});
