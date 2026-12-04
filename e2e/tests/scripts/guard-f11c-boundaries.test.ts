// F11c §11 guard boundaries: the `credential env readers` rule (invariant C1 —
// every `agentCliEnvForAgent(` outside the seam is wrapped by
// `stripCredentialEnv(` on the same line) and the `run start choke point`
// rule still flagging `.runs.start(`.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import { credentialEnvReaderViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("credential env readers (F11c C1)", () => {
  test("flags a synthetic unwrapped agentCliEnvForAgent( outside the allowlist", () => {
    const violations = credentialEnvReaderViolations(sources({
      "apps/daemon/src/routes/foo.ts": "const env = agentCliEnvForAgent(appConfig.agentCliEnv, 'claude');\n",
    }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("apps/daemon/src/routes/foo.ts:1");
    expect(violations[0]).toContain("stripCredentialEnv(");
  });

  test("accepts the same-line stripCredentialEnv( wrap, the seam, app-config, the CLI, comments and tests", () => {
    expect(credentialEnvReaderViolations(sources({
      "apps/daemon/src/routes/foo.ts": "const env = stripCredentialEnv(agentCliEnvForAgent(appConfig.agentCliEnv, 'claude'));\n",
      "apps/daemon/src/services/run-credentials.ts": "const env = agentCliEnvForAgent(appConfig.agentCliEnv, agentId);\n",
      "apps/daemon/src/app-config.ts": "export function agentCliEnvForAgent(prefs, agentId) {}\n",
      "apps/daemon/src/cli.ts": "agentCliEnvForAgent(cfg.agentCliEnv, 'claude');\n",
      "apps/daemon/src/routes/bar.ts": "// agentCliEnvForAgent( used to live here\n * agentCliEnvForAgent(x)\n",
      "apps/daemon/tests/foo.test.ts": "agentCliEnvForAgent(prefs, 'claude');\n",
      "apps/web/src/x.ts": "agentCliEnvForAgent(prefs, 'claude');\n",
    }))).toEqual([]);
  });

  test("a wrap on a different line does not count", () => {
    expect(credentialEnvReaderViolations(sources({
      "apps/daemon/src/routes/foo.ts": "const raw = agentCliEnvForAgent(prefs, 'claude');\nconst env = stripCredentialEnv(raw);\n",
    }))).toHaveLength(1);
  });

  test("the real daemon source has no unwrapped reader", async () => {
    const root = path.join(repoRoot, "apps", "daemon", "src");
    const collected = new Map<string, string>();
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".ts")) {
          collected.set(path.relative(repoRoot, full).split(path.sep).join("/"), await readFile(full, "utf8"));
        }
      }
    };
    await walk(root);
    expect(collected.size).toBeGreaterThan(100);
    expect(credentialEnvReaderViolations(collected)).toEqual([]);
  }, 60_000);
});

describe("run start choke point", () => {
  test("the guard source still names `.runs.start(` as the bypass and the 4-arg form as the entry", async () => {
    const guard = await readFile(path.join(repoRoot, "scripts", "guard.ts"), "utf8");
    expect(guard).toContain("/\\.runs\\.start\\s*\\(/");
    expect(guard).toContain("internalRunCreation.start(run, analytics, starter, actor)");
  });
});
