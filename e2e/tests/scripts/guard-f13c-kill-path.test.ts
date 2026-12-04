// F13c §6 guard rule "execution isolation kill path": `process.kill(-pgid)` may
// live only in `services/execution-isolation/process.ts`, and `server.ts`
// must not spawn an agent child from `node:child_process` directly (every agent
// child goes through `executionIsolation.spawn`).

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import { executionIsolationKillPathViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("execution isolation kill path (F13c)", () => {
  test("flags a synthetic process.kill(-x in server.ts and runs.ts; accepts it only in process.ts (the retired uid.ts is no longer allowlisted)", () => {
    const violations = executionIsolationKillPathViolations(sources({
      "apps/daemon/src/server.ts": "try { process.kill(-pgid, 'SIGTERM'); } catch {}\n",
      "apps/daemon/src/runtimes/runs.ts": "process.kill( -processGroupId, signal);\n",
      "apps/daemon/src/services/execution-isolation/process.ts": "process.kill(-pgid, signal);\n",
      "apps/daemon/src/services/execution-isolation/uid.ts": "process.kill(-pgid, 0);\n",
      "apps/daemon/src/routes/foo.ts": "// process.kill(-pgid) used to live here\n * process.kill(-1)\n",
      "apps/daemon/tests/foo.test.ts": "process.kill(-pid, 'SIGKILL');\n",
      "apps/web/src/x.ts": "process.kill(-1);\n",
    }));
    expect(violations).toHaveLength(3);
    expect(violations[0]).toContain("apps/daemon/src/server.ts:1");
    expect(violations[1]).toContain("apps/daemon/src/runtimes/runs.ts:1");
    expect(violations[2]).toContain("apps/daemon/src/services/execution-isolation/uid.ts:1");
  });

  test("flags the container impl too (container.ts must never signal a host pgid)", () => {
    expect(executionIsolationKillPathViolations(sources({
      "apps/daemon/src/services/execution-isolation/kubernetes.ts": "process.kill(-pgid, signal);\n",
    }))).toHaveLength(1);
  });

  test("accepts execFile and spawn in other modules; the process impl's aliased spawn is fine", () => {
    expect(executionIsolationKillPathViolations(sources({
      "apps/daemon/src/server.ts": [
        "import { execFile } from 'node:child_process';",
        "execFile('git', ['status']);",
        "const spawned = executionIsolation.spawn(handle, invocation, opts);",
      ].join("\n") + "\n",
      "apps/daemon/src/services/execution-isolation/process.ts": "import { spawn as nodeSpawn } from 'node:child_process';\nnodeSpawn(cmd, args, {});\n",
      "apps/daemon/src/terminals.ts": "import { spawn } from 'node:child_process';\nspawn('sh');\n",
      "packages/platform/src/process.ts": "process.kill(-pgid, 'SIGKILL');\n",
    }))).toEqual([]);
  });

  test("flags a child_process spawn( in server.ts; execFile stays allowed; other modules untouched", () => {
    expect(executionIsolationKillPathViolations(sources({
      "apps/daemon/src/server.ts": "import { execFile, spawn } from 'node:child_process';\nconst child = spawn(cmd, args, {});\n",
    }))).toHaveLength(1);
    expect(executionIsolationKillPathViolations(sources({
      "apps/daemon/src/server.ts": "import { execFile } from 'node:child_process';\nexecFile('git', ['status']);\nconst spawned = executionIsolation.spawn(handle, invocation, opts);\n",
      "apps/daemon/src/connectionTest.ts": "import { spawn } from 'node:child_process';\nspawn(a, b);\n",
    }))).toEqual([]);
  });

  test("the real daemon source has no kill-path violation", async () => {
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
    expect(executionIsolationKillPathViolations(collected)).toEqual([]);
  }, 60_000);
});
