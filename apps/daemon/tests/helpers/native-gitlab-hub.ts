/** Test transport adapter. Load the real native Hub fixture at runtime so
 * daemon test compilation does not adopt another package's source root. */
export interface NativeGitLabHubFixture {
  hubUrl: string;
  gitlab: { url: string; groups: Map<number, { members: Record<number, number> }>; apiOutageStatus: number | null; approve(userCode: string, userId: number): void; addProject(project: { id: number; groupId: number; members?: Record<number, number> }): unknown };
  store: { revokeApiKey(key: string, now: Date): Promise<void> };
  clock: { now: Date };
  close(): Promise<void>;
}
export interface NativeGitLabLogin { controlKey: string; runtimeKey: string; user: { id: string } }
const moduleUrl = new URL('../../../../tools/od-hub/tests/helpers/gitlab-hub.ts', import.meta.url);
export const ALICE = { id: 101 };
export const BOB = { id: 202 };
export async function startGitLabHub(options: {
  now?: Date;
  /** Native fixture-owned storage implementation and blob root. */
  store?: 'memory' | 'sqlite';
  env?: NodeJS.ProcessEnv;
} = {}): Promise<NativeGitLabHubFixture> {
  const fixture = await import(moduleUrl.href);
  return fixture.startGitLabHub(options) as Promise<NativeGitLabHubFixture>;
}
export async function loginViaHttp(fixture: NativeGitLabHubFixture, userId: number): Promise<NativeGitLabLogin> {
  const module = await import(moduleUrl.href);
  return module.loginViaHttp(fixture, userId) as Promise<NativeGitLabLogin>;
}
