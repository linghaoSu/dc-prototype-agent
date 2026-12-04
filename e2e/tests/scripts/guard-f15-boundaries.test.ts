// F15 §9 step 2 / G9 — the `login file path seam` guard rule: only
// `services/login-files.ts` spells a per-user login file location, and that
// module never logs or imports the hub client.

import { describe, expect, test } from "vitest";

import { loginFilePathLiteralViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("login file path seam (F15 G9)", () => {
  test("flags a daemon module spelling .credentials.json", () => {
    const violations = loginFilePathLiteralViolations(sources({
      "apps/daemon/src/server.ts": "const p = path.join(homes.CLAUDE_CONFIG_DIR, '.credentials.json');\n",
    }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("apps/daemon/src/server.ts:1");
  });

  test("flags an auth.json join under CODEX_HOME and the Cursor config chain", () => {
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/services/run-credentials.ts": "const p = path.join(homes.CODEX_HOME, 'auth.json');\n",
    }))).toHaveLength(1);
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/routes/x.ts": "path.join(h.HOME, '.config', 'cursor', 'auth.json')\n",
    }))).toHaveLength(1);
  });

  test("flags console.* and the hub client inside the seam; allows the seam's own literals", () => {
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/services/login-files.ts": "path.join(h.CODEX_HOME, 'auth.json');\nconsole.log('x');\n",
    }))).toHaveLength(1);
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/services/login-files.ts": "import { HubClient } from '../auth/hub-client.js';\n",
    }))).toHaveLength(1);
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/services/login-files.ts": "path.join(h.CLAUDE_CONFIG_DIR, '.credentials.json');\n",
    }))).toEqual([]);
  });

  test("skips comments, tests and the allowlisted laptop-side readers; cli.ts is NOT allowlisted", () => {
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/server.ts": "// path.join(homes.CODEX_HOME, 'auth.json')\n",
      "apps/daemon/tests/foo.test.ts": "path.join(homes.CODEX_HOME, 'auth.json')\n",
      "apps/daemon/src/cli/auth-push-sources.ts": "path.join(codexHome, 'auth.json')\n",
      "apps/daemon/src/media/config.ts": "path.join(os.homedir(), '.codex', 'auth.json')\n",
    }))).toEqual([]);
    expect(loginFilePathLiteralViolations(sources({
      "apps/daemon/src/cli.ts": "path.join(codexHome, 'auth.json')\n",
    }))).toHaveLength(1);
  });
});
