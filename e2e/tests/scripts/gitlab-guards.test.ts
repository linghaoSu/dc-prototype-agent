// F14c guard rules — "project dir actor" (every project-dir resolution names
// its actor) and "gitlab credential env" (`OD_GIT_CREDENTIAL` stays inside the
// git seam; no `process.env.GITLAB_*` in daemon source). T6-f / T-guard.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { gitlabCredentialEnvViolations, projectDirActorViolations, projectHistoryGitSeamViolations } from "../../../scripts/guard.ts";

const sources = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("project dir actor guard (F14c)", () => {
  test("flags a resolveProjectDir / ensureProject / resolveProjectFilePath call without actor", () => {
    const violations = projectDirActorViolations(sources({
      "apps/daemon/src/routes/x.ts": [
        "const dir = resolveProjectDir(PROJECTS_DIR, id, project.metadata);",
        "await ensureProject(PROJECTS_DIR, id, meta);",
        "const meta = await resolveProjectFilePath(",
        "  PROJECTS_DIR,",
        "  id,",
        "  name,",
        "  project.metadata,",
        ");",
      ].join("\n"),
    }));
    expect(violations).toHaveLength(3);
    expect(violations[0]).toContain("apps/daemon/src/routes/x.ts:1");
    expect(violations[2]).toContain("apps/daemon/src/routes/x.ts:3");
  });

  test("M7: flags the projects.ts wrappers (listFiles, readProjectFile, writeProjectFile, reconcileHtmlArtifactManifest, ensureProjectSubdir, archive streams, searchProjectFiles) without actor", () => {
    const violations = projectDirActorViolations(sources({
      "apps/daemon/src/design/z.ts": [
        "const files = await listFiles(PROJECTS_DIR, id, { metadata });",
        "const f = await readProjectFile(PROJECTS_DIR, id, name, metadata);",
        "await writeProjectFile(PROJECTS_DIR, id, name, body, { overwrite: true }, metadata);",
        "await reconcileHtmlArtifactManifest(PROJECTS_DIR, id, name, metadata);",
        "const { absDir } = await ensureProjectSubdir(PROJECTS_DIR, id, sub, meta);",
        "const { stream } = await createProjectArchiveStream(PROJECTS_DIR, id, root, meta);",
        "const hits = await searchProjectFiles(PROJECTS_DIR, id, q, { metadata });",
        "// carrying an actor is fine:",
        "await listFiles(PROJECTS_DIR, id, { metadata, actor: run.actor ?? null });",
        "await writeProjectFile(PROJECTS_DIR, id, name, body, { overwrite: true, actor: null }, metadata);",
        "  listFiles: noop,",
        "const listFiles = options.listFiles ?? defaultListFiles;",
      ].join("\n"),
    }));
    expect(violations).toHaveLength(7);
    expect(violations.map((v) => v.split(" ")[1])).toEqual([
      "listFiles(", "readProjectFile(", "writeProjectFile(", "reconcileHtmlArtifactManifest(", "ensureProjectSubdir(", "createProjectArchiveStream(", "searchProjectFiles(",
    ]);
  });

  test("accepts calls that carry an actor (request, run, or explicit null), declarations, comments, and projects.ts", () => {
    expect(projectDirActorViolations(sources({
      "apps/daemon/src/routes/y.ts": [
        "const dir = resolveProjectDir(PROJECTS_DIR, id, project.metadata, { actor: runActorForRequest(req) });",
        "await ensureProject(PROJECTS_DIR, id, meta, { actor: run.actor ?? null });",
        "const meta = await resolveProjectFilePath(PROJECTS_DIR, id, name, project.metadata, {",
        "  actor: null,",
        "});",
        "// resolveProjectDir(PROJECTS_DIR, id) used to live here",
        " * ensureProject(root, id)",
        "  resolveProjectDir: (projectsRoot: string, projectId: string, metadata?: unknown) => string;",
        "export async function ensureReferencedProjectDir(root, project, ensureProject: (a: string, b: string) => Promise<string>) {}",
        "await options.resolveProjectDir(projectId);",
        "ctx.projectFiles.ensureProject(root, id, meta, { actor: a });",
      ].join("\n"),
      "apps/daemon/src/projects.ts": "const dir = resolveProjectDir(projectsRoot, projectId, metadata);\n",
      "apps/web/src/anything.ts": "resolveProjectDir(root, id)\n",
    }))).toEqual([]);
  });
});

describe("gitlab credential env guard (F14c)", () => {
  test("flags OD_GIT_CREDENTIAL outside the seam and process.env.GITLAB_* anywhere", () => {
    const violations = gitlabCredentialEnvViolations(sources({
      "apps/daemon/src/server.ts": "env.OD_GIT_CREDENTIAL = token;\nconst u = process.env.GITLAB_URL;\n",
      "apps/daemon/src/services/gitlab/clone.ts": "const t = process.env['GITLAB_TOKEN'];\n",
    }));
    expect(violations).toHaveLength(3);
  });

  test("accepts the seam, git-remote, runtimes/env, and comments", () => {
    expect(gitlabCredentialEnvViolations(sources({
      "apps/daemon/src/services/project-history/git.ts": "env.OD_GIT_CREDENTIAL = token;\n",
      "apps/daemon/src/services/gitlab/git-remote.ts": "// OD_GIT_CREDENTIAL is set by git.ts\nconst x = 1;\n",
      "apps/daemon/src/runtimes/env.ts": "'OD_GIT_CREDENTIAL',\n",
      "apps/daemon/src/services/gitlab/token-lease.ts": "// never process.env.GITLAB_ACCESS_TOKEN\n",
      "apps/daemon/src/other.ts": "const bundle = env.OD_GITLAB_CA_BUNDLE;\n",
    }))).toEqual([]);
  });
});

describe("F14c guards against the real daemon tree (T-guard)", () => {
  test("G1 stays green with git-remote.ts/clone.ts present; project dir actor + credential env are clean", async () => {
    const root = path.resolve(__dirname, "../../../apps/daemon/src");
    const map = new Map<string, string>();
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(p);
        else if (p.endsWith(".ts")) map.set(`apps/daemon/src/${path.relative(root, p).split(path.sep).join("/")}`, await readFile(p, "utf8"));
      }
    };
    await walk(root);
    expect(map.has("apps/daemon/src/services/gitlab/git-remote.ts")).toBe(true);
    expect(map.has("apps/daemon/src/services/gitlab/clone.ts")).toBe(true);
    expect(projectHistoryGitSeamViolations(map)).toEqual([]);
    expect(projectDirActorViolations(map)).toEqual([]);
    expect(gitlabCredentialEnvViolations(map)).toEqual([]);
  });
});
