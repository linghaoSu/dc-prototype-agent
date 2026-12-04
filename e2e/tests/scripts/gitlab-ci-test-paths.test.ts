// #30 guard rule "gitlab ci test paths": every test file `.gitlab-ci.yml`
// lists explicitly must exist, resolved against the `pnpm --filter` package of
// its step. The negative case is the real one: H4-B retired
// `apps/daemon/tests/services/project-document-delivery.test.ts` while the
// daemon lane still named it, and the Runner found out twenty minutes later.

import { describe, expect, test } from "vitest";

import { gitlabCiTestPathReferences, gitlabCiTestPathViolations } from "../../../scripts/guard.ts";

const PACKAGES = new Map([
  ["@open-design/daemon", "apps/daemon"],
  ["@open-design/web", "apps/web"],
  ["@open-design/contracts", "packages/contracts"],
]);

const CI = `
validate:static:
  script:
    - node deploy/ci/transient.ts run -- pnpm guard
    - >-
      node --test deploy/tests/transient.test.ts deploy/tests/k8s-runtime.test.ts
    - >-
      node deploy/ci/transient.ts run --
      pnpm --filter @open-design/contracts exec vitest run
      tests/project-flow-semantics.test.ts

validate:daemon-tests:
  script:
    # Same grouping as before the split (tests/legacy/never-ran.test.ts is prose).
    - >-
      node deploy/ci/transient.ts run --
      pnpm --filter @open-design/daemon exec vitest run -c vitest.config.ts
      tests/services/project-flow.test.ts tests/project-document-delivery-server.test.ts
      tests/services/project-document-delivery.test.ts
      --testTimeout=60000
    - >-
      node deploy/ci/transient.ts run --
      pnpm --filter @open-design/web exec vitest run -c vitest.config.ts
      tests/components/App.test.tsx
      -t 'something tests/not-a-path.test.ts'
`;

describe("gitlab ci test paths guard (#30)", () => {
  test("resolves each reference through its step's --filter package, root for bare node --test, and ignores comments", () => {
    const references = gitlabCiTestPathReferences(CI, PACKAGES);
    expect(references.map((r) => [r.job, r.packageName, r.repositoryPath])).toEqual([
      ["validate:static", null, "deploy/tests/transient.test.ts"],
      ["validate:static", null, "deploy/tests/k8s-runtime.test.ts"],
      ["validate:static", "@open-design/contracts", "packages/contracts/tests/project-flow-semantics.test.ts"],
      ["validate:daemon-tests", "@open-design/daemon", "apps/daemon/tests/services/project-flow.test.ts"],
      ["validate:daemon-tests", "@open-design/daemon", "apps/daemon/tests/project-document-delivery-server.test.ts"],
      ["validate:daemon-tests", "@open-design/daemon", "apps/daemon/tests/services/project-document-delivery.test.ts"],
      ["validate:daemon-tests", "@open-design/web", "apps/web/tests/components/App.test.tsx"],
      ["validate:daemon-tests", "@open-design/web", "apps/web/tests/not-a-path.test.ts"],
    ]);
  });

  test("names the job and the resolved path of a listed file that no longer exists (H4-B retired delivery test)", () => {
    const present = new Set([
      "deploy/tests/transient.test.ts", "deploy/tests/k8s-runtime.test.ts",
      "packages/contracts/tests/project-flow-semantics.test.ts",
      "apps/daemon/tests/services/project-flow.test.ts", "apps/daemon/tests/project-document-delivery-server.test.ts",
      "apps/web/tests/components/App.test.tsx", "apps/web/tests/not-a-path.test.ts",
    ]);
    const violations = gitlabCiTestPathViolations(CI, PACKAGES, (p) => present.has(p));
    expect(violations).toEqual([
      ".gitlab-ci.yml:19 job validate:daemon-tests (pnpm --filter @open-design/daemon) lists apps/daemon/tests/services/project-document-delivery.test.ts, which does not exist",
    ]);
    expect(gitlabCiTestPathViolations(CI, PACKAGES, () => true)).toEqual([]);
  });
});
