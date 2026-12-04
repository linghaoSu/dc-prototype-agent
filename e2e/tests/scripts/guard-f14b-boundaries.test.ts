// F14b L4 guard boundary: the `gitlab token never in agent env` rule. The
// literal `GITLAB_ACCESS_TOKEN` (a hub-only reveal name) may not appear in any
// daemon module that also touches the agent-env seam (`agentCliEnvForAgent(` /
// `stripCredentialEnv(`) or the run-credentials service — that is exactly the
// path through which a name would leak into a child process.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import { gitlabTokenAgentEnvViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("gitlab token never in agent env (F14b L4)", () => {
  test("flags the literal in a file that imports the agent-env seam", () => {
    const violations = gitlabTokenAgentEnvViolations(sources({
      "apps/daemon/src/services/foo.ts": "import { stripCredentialEnv } from '../app-config.js';\nconst names = ['GITLAB_ACCESS_TOKEN'];\n",
      "apps/daemon/src/services/bar.ts": "const env = agentCliEnvForAgent(cfg, 'claude');\nenv.GITLAB_ACCESS_TOKEN = token;\n",
      "apps/daemon/src/services/run-credentials.ts": "const localSecrets = ['GITLAB_ACCESS_TOKEN'];\n",
    }));
    expect(violations).toHaveLength(3);
    expect(violations[0]).toContain("apps/daemon/src/services/foo.ts:2");
    expect(violations[1]).toContain("apps/daemon/src/services/bar.ts:2");
    expect(violations[2]).toContain("apps/daemon/src/services/run-credentials.ts:1");
    expect(violations.join("\n")).toContain("HUB_ONLY_REVEAL_NAMES");
  });

  test("accepts the literal in modules that never touch the seam, in comments, and in tests", () => {
    expect(gitlabTokenAgentEnvViolations(sources({
      "apps/daemon/src/services/gitlab/token-lease.ts": "const NAME = 'GITLAB_ACCESS_TOKEN';\nexport async function withGitLabToken() {}\n",
      "apps/daemon/src/routes/x.ts": "import { agentCliEnvForAgent } from '../app-config.js';\n// GITLAB_ACCESS_TOKEN is never here\n",
      "apps/daemon/tests/foo.test.ts": "import { stripCredentialEnv } from '../src/app-config.js'; const n = 'GITLAB_ACCESS_TOKEN';\n",
      "packages/contracts/src/api/user-settings.ts": "export const HUB_ONLY_REVEAL_NAMES = ['GITLAB_ACCESS_TOKEN'];\n",
    }))).toEqual([]);
  });

  test("the real daemon source has no violation", async () => {
    const collected = new Map<string, string>();
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".ts")) collected.set(path.relative(repoRoot, full).split(path.sep).join("/"), await readFile(full, "utf8"));
      }
    };
    await walk(path.join(repoRoot, "apps", "daemon", "src"));
    expect(collected.size).toBeGreaterThan(100);
    expect(gitlabTokenAgentEnvViolations(collected)).toEqual([]);
  }, 60_000);
});
