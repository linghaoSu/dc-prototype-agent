export function resolveProjectShareDir(
  projectsRoot: string,
  projectId: string,
  project: { id: string; metadata?: unknown } | null | undefined,
  resolveProjectDir: (projectsRoot: string, projectId: string, metadata?: unknown, opts?: { actor?: unknown }) => string,
): string {
  if (!project) throw new Error(`Project ${projectId} not found`);
  // F14c #41 (B): CAS share dirs are never GitLab clones (should-publish is false for them).
  if ((project.metadata as { gitlab?: unknown } | undefined)?.gitlab) throw new Error('GitLab-backed projects do not publish through the CAS hub');
  return resolveProjectDir(projectsRoot, projectId, project.metadata, { actor: null });
}
