// Minimal Harbor API v2 client for CI-owned repositories in the shared
// frontend-ci project. Credentials travel only in the Authorization header;
// errors carry the HTTP status, never a response body or the header.

export type HarborTag = { name: string; push_time?: string };
export type HarborArtifact = {
  digest: string;
  type?: string;
  push_time: string;
  size?: number;
  tags?: HarborTag[] | null;
};
export type HarborQuota = { used: number; hard: number };
type Fetch = typeof fetch;

export class HarborError extends Error {
  readonly status: number;
  constructor(status: number, operation: string) {
    super(`Harbor ${operation} failed: ${status ? `HTTP ${status}` : 'network error'}`);
    this.status = status;
  }
}

export function harborClient(options: { url: string; project: string; user: string; password: string; fetch?: Fetch }) {
  if (!options.user || !options.password) throw new Error('Missing Harbor registry credentials');
  const doFetch = options.fetch ?? fetch;
  const base = new URL(options.url);
  const authorization = `Basic ${Buffer.from(`${options.user}:${options.password}`).toString('base64')}`;
  // Harbor requires repository names to be URL-encoded twice.
  const repoPath = (repository: string) =>
    `/api/v2.0/projects/${encodeURIComponent(options.project)}/repositories/${encodeURIComponent(encodeURIComponent(repository))}`;

  async function request(method: string, path: string, operation: string): Promise<Response> {
    let response: Response;
    try {
      response = await doFetch(new URL(path, base), {
        method,
        headers: { Authorization: authorization, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new HarborError(0, operation);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new HarborError(response.status, operation);
    }
    return response;
  }

  return {
    async artifact(repository: string, reference: string): Promise<HarborArtifact | null> {
      try {
        const response = await request('GET', `${repoPath(repository)}/artifacts/${encodeURIComponent(reference)}?with_tag=true`, `read ${repository}:${reference}`);
        return await response.json() as HarborArtifact;
      } catch (error) {
        if (error instanceof HarborError && error.status === 404) return null;
        throw error;
      }
    },
    async artifacts(repository: string): Promise<HarborArtifact[]> {
      const all: HarborArtifact[] = [];
      for (let page = 1; ; page++) {
        const response = await request('GET', `${repoPath(repository)}/artifacts?page=${page}&page_size=100&with_tag=true&with_label=false&with_scan_overview=false`, `list ${repository}`);
        const batch = await response.json() as HarborArtifact[];
        all.push(...batch);
        if (batch.length < 100) return all;
      }
    },
    /** Returns false when the artifact was already gone. */
    async deleteArtifact(repository: string, digest: string): Promise<boolean> {
      if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`Refusing to delete a non-digest reference: ${digest}`);
      try {
        const response = await request('DELETE', `${repoPath(repository)}/artifacts/${digest}`, `delete ${repository}@${digest}`);
        await response.body?.cancel();
        return true;
      } catch (error) {
        if (error instanceof HarborError && error.status === 404) return false;
        throw error;
      }
    },
    /** Returns false when the tag was already gone. */
    async deleteTag(repository: string, digest: string, tag: string): Promise<boolean> {
      try {
        const response = await request('DELETE', `${repoPath(repository)}/artifacts/${digest}/tags/${encodeURIComponent(tag)}`, `untag ${repository}:${tag}`);
        await response.body?.cancel();
        return true;
      } catch (error) {
        if (error instanceof HarborError && error.status === 404) return false;
        throw error;
      }
    },
    async quota(): Promise<HarborQuota> {
      const response = await request('GET', `/api/v2.0/projects/${encodeURIComponent(options.project)}/summary`, 'read project quota');
      const summary = await response.json() as { quota?: { used?: { storage?: number }; hard?: { storage?: number } } };
      return { used: summary.quota?.used?.storage ?? -1, hard: summary.quota?.hard?.storage ?? -1 };
    },
  };
}

export type HarborClient = ReturnType<typeof harborClient>;

export function harborFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch): HarborClient {
  return harborClient({
    url: env.HARBOR_URL || 'https://registry.example.test',
    project: env.HARBOR_PROJECT || 'frontend-ci',
    user: env.RELEASE_CI_REGISTRY_USER ?? '',
    password: env.RELEASE_CI_REGISTRY_PASSWORD ?? '',
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

export function formatGiB(bytes: number): string {
  return bytes < 0 ? 'unknown' : `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
