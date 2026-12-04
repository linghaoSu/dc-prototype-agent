// F14 G8 guard rule — no hard-coded GitLab SaaS host in product source.

import { describe, expect, test } from "vitest";

import { gitlabHostLiteralViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("gitlab host literal guard (F14 G8)", () => {
  test("flags a literal under a guarded root, including a regex form", () => {
    const violations = gitlabHostLiteralViolations(sources({
      "apps/daemon/src/services/x.ts": "const u = 'https://gitlab.com/api/v4';\n",
      "apps/web/src/components/Y.tsx": "if (host.endsWith('.GitLab.com')) {}\n",
      "packages/contracts/src/z.ts": "const re = /gitlab\\.com$/;\n",
      "tools/od-hub/src/server/w.ts": "// see gitlab.com docs\n",
    }));
    expect(violations).toHaveLength(4);
    expect(violations[0]).toContain("apps/daemon/src/services/x.ts:1");
  });

  test("ignores tests, fixtures, docs, non-TS files and guard-allow lines", () => {
    expect(gitlabHostLiteralViolations(sources({
      "apps/daemon/tests/x.test.ts": "'https://gitlab.com'\n",
      "apps/daemon/src/x.test.ts": "'https://gitlab.com'\n",
      "tools/od-hub/tests/fixtures/a.ts": "'gitlab.com'\n",
      "docs/deployment/multi-user.md": "gitlab.com\n",
      "apps/daemon/src/readme.md": "gitlab.com\n",
      "apps/daemon/src/ok.ts": "const h = 'gitlab.com'; // guard-allow: gitlab-host\n",
      "apps/daemon/src/fine.ts": "const h = new URL(path, gitlabUrl); // gitlab.example.com\n",
      "e2e/lib/x.ts": "'gitlab.com'\n",
    }))).toEqual([]);
  });
});
