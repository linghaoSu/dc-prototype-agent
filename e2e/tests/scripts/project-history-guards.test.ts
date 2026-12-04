// F13e G1/G2 guard rules — the project-history git seam and the no-git
// vocabulary rule over `projectHistory.*` locale values.

import { describe, expect, test } from "vitest";

import { projectHistoryGitSeamViolations, projectHistoryVocabularyViolations, reviewMergeChokePointViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("project history git seam guard (G1)", () => {
  test("flags a git spawn outside services/project-history/git.ts", () => {
    const violations = projectHistoryGitSeamViolations(sources({
      "apps/daemon/src/routes/project/history.ts": "const r = execFile('git', ['log'], {}, cb);\n",
      "apps/daemon/src/server.ts": "await execFileAsync(\"git\", ['status']);\n",
    }));
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("apps/daemon/src/routes/project/history.ts:1");
  });

  test("accepts the seam, the pre-existing allowlist, and comments", () => {
    expect(projectHistoryGitSeamViolations(sources({
      "apps/daemon/src/services/project-history/git.ts": "exec(config.gitBin, argv, opts, cb); execFile('git', ['--version']);\n",
      "apps/daemon/src/library-install.ts": "const cp = execFile('git', ['clone', url]);\n",
      "apps/daemon/src/design-systems/github-import.ts": "execFileAsync(gitBin, args)\n",
      "apps/daemon/src/live-artifacts/refresh.ts": "await execFileAsync('git', args);\n",
      "apps/daemon/src/cli.ts": "await run('git add', 'git', ['add']);\n",
      "apps/daemon/src/routes/other.ts": "// execFile('git', ['log']) used to live here\n * spawn('git')\n",
      "apps/web/src/anything.ts": "execFile('git', [])\n",
    }))).toEqual([]);
  });
});

describe("project history vocabulary guard (G2)", () => {
  test("flags git words in projectHistory.* locale values", () => {
    const violations = projectHistoryVocabularyViolations(sources({
      "apps/web/src/i18n/locales/en.ts": [
        "  'projectHistory.title': 'History',",
        "  'projectHistory.restoreCta': 'Revert this commit',",
        "  'projectHistory.current': 'HEAD',",
        "  'workspace.other': 'checkout the branch',",
      ].join("\n"),
    }));
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("projectHistory.restoreCta");
    expect(violations[1]).toContain("projectHistory.current");
  });

  test("F14h H7: flags git words in dsPublish.* / dsUpgrade.* values, accepts the product copy", () => {
    const violations = projectHistoryVocabularyViolations(sources({
      "apps/web/src/i18n/locales/en.ts": [
        "  'dsPublish.cta': 'Propose version',",
        "  'dsPublish.tagged': 'Pushed tag to the repo',",
        "  'dsUpgrade.apply': 'Apply',",
        "  'dsUpgrade.status': 'MR merged',",
        "  'dsUpgrade.needsLook': 'Needs a look',",
      ].join("\n"),
    }));
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("dsPublish.tagged");
    expect(violations[0]).toContain("F14h H7");
    expect(violations[1]).toContain("dsUpgrade.status");
  });

  test("accepts product vocabulary and ignores non-locale files", () => {
    expect(projectHistoryVocabularyViolations(sources({
      "apps/web/src/i18n/locales/zh-CN.ts": "  'projectHistory.restoreCta': '恢复此版本',\n  'projectHistory.compareTitle': 'Compare versions',",
      "apps/web/src/i18n/types.ts": "  'projectHistory.x': string; // commit sha",
    }))).toEqual([]);
  });
});

describe("review merge choke point guard (F14f G-rv)", () => {
  test("accepts the single call inside publish.ts and the client definition", () => {
    expect(reviewMergeChokePointViolations(sources({
      "apps/daemon/src/services/gitlab/publish.ts": "const merged = await deps.api.merge(token, g.projectId, iid, ownHead, retry);\n// deps.api.merge( in a comment\n",
      "apps/daemon/src/services/gitlab/gitlab-api.ts": "async merge(token, projectId, iid, sha, retry) { return call(...) }\n",
      "apps/daemon/src/services/gitlab/review.ts": "const merged = await deps.publish.mergeWithPrecondition(lease.token, null, project, iid, f.policy, head);\n",
    }))).toEqual([]);
  });

  test("flags a second api.merge( call site in review.ts or a second one in publish.ts", () => {
    const violations = reviewMergeChokePointViolations(sources({
      "apps/daemon/src/services/gitlab/publish.ts": "await deps.api.merge(a);\nawait deps.api.merge(b);\n",
      "apps/daemon/src/services/gitlab/review.ts": "const r = await deps.api.merge(token, g.projectId, iid, sha, null);\n",
      "apps/daemon/src/routes/project/gitlab-review.ts": "await api.merge(t, 1, 2, s);\n",
    }));
    expect(violations).toHaveLength(3);
    expect(violations.some((v) => v.includes("review.ts:1"))).toBe(true);
    expect(violations.some((v) => v.includes("publish.ts:2"))).toBe(true);
  });

  test("review.* locale values are under the team-work vocabulary rule (W-vocab)", () => {
    const violations = projectHistoryVocabularyViolations(sources({
      "apps/web/src/i18n/locales/en.ts": "  'review.publishNow': 'Do the merge now',\n  'review.openInGitLab': 'Open in GitLab',\n  'review.approve': 'Approve',",
    }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("review.publishNow");
  });
});
