import type {
  NativeHubComment,
  NativeHubMemberDirectoryEntry,
  CollabMemberRole,
  CollabPresenceMember,
} from '@open-design/contracts';
import { runNativeHubCommand } from '../integrations/native-hub-command.js';
import { workspaceContextSourceIsHub } from './workspace-context-source.js';

/** Execute one collaboration command through the native Hub command grammar. */
export type RunNativeHubCollab = (
  args: string[],
  workspaceId?: string,
) => Promise<string>;

export interface NativeHubCollabClientOptions {
  run?: RunNativeHubCollab;
}

type MemberWire = {
  memberId?: unknown;
  displayName?: unknown;
  role?: unknown;
  avatarUrl?: unknown;
};

type PresenceWire = MemberWire & {
  filePath?: unknown;
  activity?: unknown;
  heartbeatAt?: unknown;
  ref?: unknown;
  mode?: unknown;
};

type PullCommentsWire = {
  comments?: unknown;
  latestSeq?: unknown;
};

export interface NativeHubPresenceHeartbeatInput {
  member: CollabPresenceMember;
  clientId?: string;
  filePath?: string | null;
  activity?: CollabPresenceMember['activity'];
  /** F14e: `null` is sent as `--ref ""` (unknown line); undefined omits the flag. */
  ref?: string | null;
  mode?: CollabPresenceMember['mode'];
}

export interface NativeHubPresenceLeaveInput {
  memberId: string;
  clientId?: string;
}

type PresenceActivity = Exclude<CollabPresenceMember['activity'], undefined>;

export function createNativeHubCollabClient(options: NativeHubCollabClientOptions = {}) {
  const run = options.run ?? defaultRunNativeHubCollab;

  async function runJson<T>(args: string[], workspaceId: string): Promise<T> {
    const requestedWorkspaceId = workspaceId.trim();
    if (!requestedWorkspaceId) {
      throw new Error('explicit workspace scope is required');
    }
    const stdout = await run(args, requestedWorkspaceId);
    const trimmed = stdout.trim();
    if (!trimmed) return {} as T;
    return JSON.parse(trimmed) as T;
  }

  return {
    isConfigured(): boolean {
      return true;
    },

    async registerMember(
      _teamId: string,
      _memberId: string,
      input: { displayName: string; role: CollabMemberRole },
    ): Promise<NativeHubMemberDirectoryEntry> {
      const args = ['member', 'register', '--display-name', input.displayName, '--role', input.role];
      const payload = await runJson<{ member?: MemberWire }>(args, _teamId);
      return toDirectoryEntry(payload.member);
    },

    async listMembers(_teamId: string): Promise<NativeHubMemberDirectoryEntry[]> {
      const payload = await runJson<{ members?: MemberWire[] }>(
        ['member', 'list'],
        _teamId,
      );
      return Array.isArray(payload.members) ? payload.members.map(toDirectoryEntry) : [];
    },

    async pushComment(
      _teamId: string,
      projectId: string,
      comment: NativeHubComment,
    ): Promise<{ seq: number }> {
      const payload = await runJson<{ seq?: unknown }>([
        'comment',
        'push',
        projectId,
        '--comment-json',
        JSON.stringify(comment),
      ], _teamId);
      return { seq: typeof payload.seq === 'number' ? payload.seq : 0 };
    },

    async pullComments(
      _teamId: string,
      projectId: string,
      sinceSeq: number,
      _etag?: string | null,
    ): Promise<{
      comments: NativeHubComment[];
      latestSeq: number;
      notModified: boolean;
      etag: string | null;
    }> {
      const payload = await runJson<PullCommentsWire>([
        'comment',
        'pull',
        projectId,
        '--since-seq',
        String(sinceSeq),
      ], _teamId);
      const comments = Array.isArray(payload.comments)
        ? (payload.comments as NativeHubComment[])
        : [];
      return {
        comments,
        latestSeq: typeof payload.latestSeq === 'number' ? payload.latestSeq : sinceSeq,
        notModified: comments.length === 0,
        etag: null,
      };
    },

    async heartbeatPresence(
      projectId: string,
      input: NativeHubPresenceHeartbeatInput,
      workspaceId: string,
    ): Promise<CollabPresenceMember[]> {
      const args = [
        'presence',
        'heartbeat',
        projectId,
        '--client-id',
        input.clientId ?? input.member.memberId,
      ];
      const displayName = input.member.name?.trim();
      if (displayName) args.push('--display-name', displayName);
      if (input.filePath) args.push('--file-path', input.filePath);
      if (input.activity !== undefined && input.activity !== null) {
        args.push('--activity-json', JSON.stringify(input.activity));
      }
      // F14e §3.1: verbatim passthrough; the hub owns the grammar.
      if (input.ref !== undefined) args.push('--ref', input.ref ?? '');
      if (input.mode !== undefined) args.push('--mode', input.mode);
      const payload = await runJson<{ viewers?: PresenceWire[] }>(args, workspaceId);
      return Array.isArray(payload.viewers) ? payload.viewers.map(toPresenceMember) : [];
    },

    async listPresence(projectId: string, workspaceId: string): Promise<CollabPresenceMember[]> {
      const payload = await runJson<{ viewers?: PresenceWire[] }>([
        'presence',
        'list',
        projectId,
      ], workspaceId);
      return Array.isArray(payload.viewers) ? payload.viewers.map(toPresenceMember) : [];
    },

    async leavePresence(
      projectId: string,
      input: NativeHubPresenceLeaveInput,
      workspaceId: string,
    ): Promise<CollabPresenceMember[]> {
      const payload = await runJson<{ viewers?: PresenceWire[] }>([
        'presence',
        'leave',
        projectId,
        '--client-id',
        input.clientId ?? input.memberId,
      ], workspaceId);
      return Array.isArray(payload.viewers) ? payload.viewers.map(toPresenceMember) : [];
    },
  };
}

export type NativeHubCollabClient = ReturnType<typeof createNativeHubCollabClient>;

function toDirectoryEntry(input: MemberWire | undefined): NativeHubMemberDirectoryEntry {
  const memberId = typeof input?.memberId === 'string' ? input.memberId : '';
  const displayName =
    typeof input?.displayName === 'string' && input.displayName.trim()
      ? input.displayName
      : memberId;
  const role = isRole(input?.role) ? input.role : 'member';
  return { memberId, displayName, role };
}

function toPresenceMember(input: PresenceWire): CollabPresenceMember {
  const memberId = typeof input.memberId === 'string' ? input.memberId : '';
  const member: CollabPresenceMember = {
    memberId,
  };
  const displayName = typeof input.displayName === 'string'
    ? input.displayName.trim()
    : '';
  if (displayName && displayName !== memberId) {
    member.name = displayName;
  }
  if (isRole(input.role)) member.role = input.role;
  if (typeof input.avatarUrl === 'string' || input.avatarUrl === null) {
    member.avatarUrl = input.avatarUrl;
  }
  if (typeof input.filePath === 'string' || input.filePath === null) {
    member.filePath = input.filePath;
  }
  if (input.activity !== undefined) {
    member.activity = input.activity as PresenceActivity;
  }
  if (typeof input.heartbeatAt === 'string') {
    member.heartbeatAt = input.heartbeatAt;
  }
  if (typeof input.ref === 'string' || input.ref === null) member.ref = input.ref;
  if (input.mode === 'viewing' || input.mode === 'editing' || input.mode === 'running') member.mode = input.mode;
  return member;
}

function isRole(value: unknown): value is CollabMemberRole {
  return value === 'owner' || value === 'admin' || value === 'member';
}

/** Presence leases use a bounded native request deadline. */
const PRESENCE_COMMAND_TIMEOUT_MS = 10_000;

const defaultRunNativeHubCollab: RunNativeHubCollab = (args, workspaceId) =>
  runNativeHubCommand('collab', args, workspaceId, undefined, args[0] === 'presence' ? { timeoutMs: PRESENCE_COMMAND_TIMEOUT_MS } : {});

export function shouldUseNativeHubCollabTransport(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (workspaceContextSourceIsHub(env)) return true;
  const explicitTransport = env.OD_COLLAB_TRANSPORT?.trim();
  if (explicitTransport) return explicitTransport === 'hub';
  return env.OD_TEAM_PROJECTS_TRANSPORT?.trim() === 'hub' ||
    env.OD_RESOURCE_TRANSPORT?.trim() === 'hub';
}

export function createNativeHubCollabClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<NativeHubCollabClientOptions, 'run'> = {},
): NativeHubCollabClient | null {
  return shouldUseNativeHubCollabTransport(env)
    ? createNativeHubCollabClient(options)
    : null;
}
