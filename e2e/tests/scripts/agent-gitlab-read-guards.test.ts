// #27 G1 guard rule "agent gitlab read seam": the agent read seam
// (`apps/daemon/src/services/gitlab/agent-read/`) leases only `operation:'read'`,
// talks to GitLab only through the GET-only `GitLabReadApi`, never names a
// write git verb or HTTP method, and never reaches the push-capable remote seam.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { agentGitLabReadSeamViolations } from "../../../scripts/guard.ts";

const SEAM = "apps/daemon/src/services/gitlab/agent-read/x.ts";
const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("agent gitlab read seam guard (#27)", () => {
  test.each([
    ["a non-read lease operation", "await lease.withGitLabToken(actor, { operation: 'push', verb: 'read' }, fn);"],
    ["an api lease operation", 'const op = { operation: "api" };'],
    ["the full GitLab client type", "import type { GitLabApi } from '../gitlab-api.js';"],
    ["the full GitLab client factory", "const api = createGitLabApi({ gitlabUrl });"],
    ["the repository client", "import type { GitLabRepositoryApi } from '../gitlab-api.js';"],
    ["the raw transport", "const t = createGitLabTransport(deps, { getOnly: false, defaultTimeoutMs: 1 });"],
    ["the remote git seam", "import { createGitRemote } from '../git-remote.js';"],
    ["an un-narrowed git tool", "const git = createGitTool({ config });"],
    ["a write git verb", "await git.run('push', ['origin'], opts);"],
    ["a tag git verb", 'await git.run("tag", ["-a", "v1"], opts);'],
    ["update-ref", "await git.run('update-ref', ['refs/heads/x', sha], opts);"],
    ["a write HTTP method", "await fetch(url, { method: 'POST' });"],
    ["a DELETE", "call(token, 'DELETE', path)"],
  ])("flags %s", (_label, line) => {
    const violations = agentGitLabReadSeamViolations(sources({ [SEAM]: `// header\n${line}\n` }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(`${SEAM}:2`);
  });

  test("accepts the seam's own shapes and ignores comments and other directories", () => {
    expect(agentGitLabReadSeamViolations(sources({
      [SEAM]: [
        "import type { GitLabReadApi } from '../gitlab-api.js';",
        "const op = { operation: 'read', verb: 'tree' };",
        "// never call git.run('push') here",
        " * operation: 'push' is impossible",
        "const git = createAgentReadGitTool({ config });",
        "await git.run('fetch', ['--depth', '1'], opts);",
      ].join("\n"),
      "apps/daemon/src/services/gitlab/git-remote.ts": "await git.run('push', args, opts); const op = { operation: 'push' };",
    }))).toEqual([]);
  });

  test("the git-tool module may name the narrowed factory but still no write verb call", () => {
    const file = "apps/daemon/src/services/gitlab/agent-read/git-tool.ts";
    expect(agentGitLabReadSeamViolations(sources({ [file]: "return createGitTool({ ...options, subcommands });" }))).toEqual([]);
    expect(agentGitLabReadSeamViolations(sources({ [file]: "return createGitTool({ ...options });" }))).toHaveLength(1);
  });

  test("the real seam passes", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const dir = path.join(root, "apps/daemon/src/services/gitlab/agent-read");
    const entries = await readdir(dir);
    const real = new Map<string, string>();
    for (const name of entries.filter((n) => n.endsWith(".ts"))) {
      real.set(`apps/daemon/src/services/gitlab/agent-read/${name}`, await readFile(path.join(dir, name), "utf8"));
    }
    expect(real.size).toBeGreaterThan(0);
    expect(agentGitLabReadSeamViolations(real)).toEqual([]);
  });
});
