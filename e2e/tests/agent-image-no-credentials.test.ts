// F14c T7-c (static half) — the agent image ships `/od/bin/no-credentials`,
// an exit-1 stub, 0755, which the container isolation impl points
// `GIT_ASKPASS` at (§6.3). The runtime half (`exec … /od/bin/no-credentials;
// echo $?` → 1) rides the docker-gated isolation lane.

import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

const dockerfile = new URL('../../deploy/agent-image/Dockerfile', import.meta.url);

describe('deploy/agent-image/Dockerfile no-credentials askpass (F14c T7-c)', () => {
  it('writes /od/bin/no-credentials as an exit-1 shell stub and marks it 0755', async () => {
    const content = await readFile(dockerfile, 'utf8');
    expect(content).toMatch(/printf '#!\/bin\/sh\\nexit 1\\n' > \/od\/bin\/no-credentials/u);
    const chmod = /chmod 0755 ([^\\\n]+)/u.exec(content);
    expect(chmod?.[1]?.split(/\s+/u)).toContain('/od/bin/no-credentials');
  });
});
