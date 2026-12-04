import path from 'node:path';

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type {
  GitLabProjectMetadata,
  PreviewCommentAttachment,
  PreviewCommentKind,
  PreviewCommentMember,
  PreviewCommentTarget,
  PublicGitLabComment,
  PublicGitLabCommentWriteRequest,
  PublicGitLabProjectResponse,
  PublicGitLabRepositoryEntry,
} from '@open-design/contracts';
import { isProjectOutlinePath } from '@open-design/contracts';

import { isSafeId } from '../projects.js';
import { GitLabApiError, type GitLabApi, type GitLabProject } from '../services/gitlab/gitlab-api.js';
import { gitLabProviderMetadataChanged, refreshGitLabProviderMetadata } from '../services/gitlab/project-metadata.js';

const MAX_ENTRIES = 1_000;
/** A full commit id; branch and tag names are never accepted as a public ref. */
const PUBLIC_VERSION_RE = /^[0-9a-f]{40}$/u;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_COMMENT_NOTE_LENGTH = 20_000;
const MAX_COMMENT_ATTACHMENTS = 8;
const MAX_COMMENT_POD_MEMBERS = 100;
export const PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES = 64 * 1024;
export const PUBLIC_GITLAB_COMMENT_WRITE_PATH_RE =
  /^\/api\/public\/gitlab\/projects\/[^/]+\/comments(?:\/[^/]+)?\/?$/u;
const parsePublicGitLabCommentBody = express.json({ limit: PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES });

/** Claims small public-comment writes before the daemon's generic 4 MiB parser. */
export function publicGitLabCommentBodyParser(req: Request, res: Response, next: NextFunction): void {
  if ((req.method !== 'POST' && req.method !== 'PATCH')
    || !PUBLIC_GITLAB_COMMENT_WRITE_PATH_RE.test(req.path)) {
    next();
    return;
  }
  parsePublicGitLabCommentBody(req, res, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    if ((error as { type?: unknown } | null)?.type === 'entity.too.large') {
      res.status(413).json({
        error: {
          code: 'PUBLIC_COMMENT_TOO_LARGE',
          message: 'public comment request is too large',
        },
      });
      return;
    }
    next(error);
  });
}
/**
 * B10: one signed-in user may hold at most `PER_AUTHOR` comments on a public
 * repository, so no single account can exhaust the repository-wide `TOTAL`
 * for everyone else. Lists are bounded by the same total.
 */
export const PUBLIC_COMMENT_LIMITS = Object.freeze({ perAuthor: 20, total: 500 });
export type PublicGitLabCommentLimits = { perAuthor: number; total: number };
const VISIBILITIES = new Set(['private', 'internal', 'public']);
const PROJECT_KINDS = new Set(['prototype', 'deck', 'template', 'other', 'brand', 'image', 'video', 'audio']);
const COMMENT_KINDS = new Set<PreviewCommentKind>(['question', 'change', 'delete', 'replace']);

interface RateWindow { startedAt: number; count: number }

export interface PublicGitLabReadBudget {
  acquire(clientKey: string, projectKey: string): (() => void) | null;
}

export function createPublicGitLabReadBudget(options: {
  globalConcurrency?: number;
  clientConcurrency?: number;
  projectConcurrency?: number;
  clientRequestsPerMinute?: number;
  projectRequestsPerMinute?: number;
  maxTrackedClients?: number;
  maxTrackedProjects?: number;
  now?: () => number;
} = {}): PublicGitLabReadBudget {
  const globalLimit = options.globalConcurrency ?? 8;
  const clientLimit = options.clientConcurrency ?? 4;
  const projectLimit = options.projectConcurrency ?? 6;
  const clientRate = options.clientRequestsPerMinute ?? 300;
  const projectRate = options.projectRequestsPerMinute ?? 1_000;
  const maxTrackedClients = options.maxTrackedClients ?? 4_096;
  const maxTrackedProjects = options.maxTrackedProjects ?? 4_096;
  const now = options.now ?? Date.now;
  let globalActive = 0;
  const clientActive = new Map<string, number>();
  const projectActive = new Map<string, number>();
  const clientWindows = new Map<string, RateWindow>();
  const projectWindows = new Map<string, RateWindow>();

  const admitRate = (
    windows: Map<string, RateWindow>,
    key: string,
    limit: number,
    maxTracked: number,
    at: number,
  ): boolean => {
    const current = windows.get(key);
    if (!current && windows.size >= maxTracked) {
      for (const [trackedKey, window] of windows) {
        if (at - window.startedAt >= 60_000) windows.delete(trackedKey);
      }
      if (windows.size >= maxTracked) return false;
    }
    const window = !current || at - current.startedAt >= 60_000
      ? { startedAt: at, count: 0 }
      : current;
    if (window.count >= limit) return false;
    window.count += 1;
    windows.set(key, window);
    return true;
  };

  return {
    acquire(clientKey, projectKey) {
      const clientCount = clientActive.get(clientKey) ?? 0;
      const projectCount = projectActive.get(projectKey) ?? 0;
      if (globalActive >= globalLimit || clientCount >= clientLimit || projectCount >= projectLimit) return null;
      const at = now();
      if (!admitRate(clientWindows, clientKey, clientRate, maxTrackedClients, at)) return null;
      if (!admitRate(projectWindows, projectKey, projectRate, maxTrackedProjects, at)) return null;
      globalActive += 1;
      clientActive.set(clientKey, clientCount + 1);
      projectActive.set(projectKey, projectCount + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        globalActive -= 1;
        const nextClient = (clientActive.get(clientKey) ?? 1) - 1;
        const nextProject = (projectActive.get(projectKey) ?? 1) - 1;
        if (nextClient === 0) clientActive.delete(clientKey);
        else clientActive.set(clientKey, nextClient);
        if (nextProject === 0) projectActive.delete(projectKey);
        else projectActive.set(projectKey, nextProject);
      };
    },
  };
}

type LocalProject = {
  id: string;
  name: string;
  skillId?: string | null;
  designSystemId?: string | null;
  createdAt: number;
  updatedAt: number;
  metadata?: Record<string, unknown> | null;
};

export interface PublicGitLabProjectRouteDeps {
  api: Pick<GitLabApi, 'publicProject' | 'publicRepositoryTree' | 'publicRawFile'>;
  getProject: (id: string) => LocalProject | null | undefined;
  /** Persist freshly proven provider metadata; never called on denial. */
  updateMetadata?: (projectId: string, metadata: GitLabProjectMetadata & { visibility: 'public' }) => void;
  /** Shared admission control for anonymous GitLab reads. */
  readBudget?: PublicGitLabReadBudget;
  /** Native Hub users are the only principals allowed to read or mutate public comments. */
  currentUser: (req: Request) => { hubUserId: string } | null;
  comments: {
    list: (
      projectId: string,
      binding: PublicGitLabCommentBinding,
      limit: number,
    ) => PublicGitLabCommentRecord[] | Promise<PublicGitLabCommentRecord[]>;
    create: (
      projectId: string,
      binding: PublicGitLabCommentBinding,
      authorUserId: string,
      input: PublicGitLabCommentWriteRequest,
      limits: PublicGitLabCommentLimits,
    ) => PublicGitLabCommentCreateResult | Promise<PublicGitLabCommentCreateResult>;
    update: (
      projectId: string,
      commentId: string,
      binding: PublicGitLabCommentBinding,
      authorUserId: string,
      input: PublicGitLabCommentWriteRequest,
    ) => PublicGitLabCommentMutationResult | Promise<PublicGitLabCommentMutationResult>;
    remove: (
      projectId: string,
      commentId: string,
      binding: PublicGitLabCommentBinding,
      authorUserId: string,
      options: { moderator: boolean },
    ) => PublicGitLabCommentDeleteResult | Promise<PublicGitLabCommentDeleteResult>;
  };
  /**
   * B10: true when the requester is an active owner/admin of the Workspace the
   * repository is bound to, proven by explicit workspace request headers. Such
   * a moderator may delete any comment (never edit one). Absent or failing →
   * author-only, exactly as before.
   */
  canModerateComments?: (req: Request, projectId: string) => Promise<boolean>;
  log?: (message: string) => void;
}

/** Public comments follow the immutable repository through a controlled namespace move. */
export interface PublicGitLabCommentBinding {
  providerUrl: string;
  gitlabProjectId: number;
}

export type PublicGitLabCommentCreateResult =
  | { status: 'ok'; comment: PublicGitLabCommentRecord }
  | { status: 'limit'; scope: 'author' | 'project' }
  | { status: 'not-found' };

export type PublicGitLabCommentMutationResult =
  | { status: 'ok'; comment: PublicGitLabCommentRecord }
  | { status: 'not-found' | 'forbidden' };

export type PublicGitLabCommentDeleteResult =
  | { status: 'ok' }
  | { status: 'not-found' | 'forbidden' };

export interface PublicGitLabCommentRecord {
  id: string;
  projectId: string;
  authorUserId: string;
  input: PublicGitLabCommentWriteRequest;
  createdAt: number;
  updatedAt: number;
}

function notFound(res: Response): void {
  res.status(404).json({ error: { code: 'PUBLIC_PROJECT_NOT_FOUND', message: 'public project not found' } });
}

function commentPrincipalRequired(res: Response): void {
  res.status(401).json({
    error: {
      code: 'PRINCIPAL_REQUIRED',
      message: 'sign in at /api/auth/login to use comments',
      details: { loginPath: '/api/auth/login' },
    },
  });
}

function publicCommentView(comment: PublicGitLabCommentRecord, currentUserId: string, moderator = false): PublicGitLabComment {
  const isCurrentUser = comment.authorUserId === currentUserId;
  return {
    id: comment.id,
    projectId: comment.projectId,
    target: comment.input.target,
    note: comment.input.note,
    ...(comment.input.kind === undefined ? {} : { kind: comment.input.kind }),
    ...(comment.input.suggestion === undefined ? {} : { suggestion: comment.input.suggestion }),
    ...(comment.input.attachments === undefined ? {} : { attachments: comment.input.attachments }),
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    canEdit: isCurrentUser,
    canDelete: isCurrentUser || moderator,
    author: {
      role: isCurrentUser ? 'current-user' : 'signed-in-user',
      isCurrentUser,
    },
  };
}

function finitePosition(value: unknown): value is { x: number; y: number; width: number; height: number } {
  if (!value || typeof value !== 'object') return false;
  const position = value as Record<string, unknown>;
  if (!['x', 'y', 'width', 'height'].every((key) => Number.isFinite(position[key]))) return false;
  const { x, y, width, height } = position as Record<'x' | 'y' | 'width' | 'height', number>;
  return Math.abs(x) <= 10_000_000 && Math.abs(y) <= 10_000_000
    && width >= 0 && width <= 10_000_000 && height >= 0 && height <= 10_000_000;
}

function boundedInteger(value: unknown, max: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= max;
}

function cleanCommentAttachments(value: unknown): PreviewCommentAttachment[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_COMMENT_ATTACHMENTS) return null;
  const attachments: PreviewCommentAttachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const attachment = item as Record<string, unknown>;
    if (typeof attachment.path !== 'string' || !safeRepositoryPath(attachment.path)
      || typeof attachment.name !== 'string' || !attachment.name.trim() || attachment.name.length > 512) return null;
    attachments.push({ path: attachment.path, name: attachment.name.trim() });
  }
  return attachments;
}

function cleanCommentStyle(value: unknown): PreviewCommentTarget['style'] | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const output: NonNullable<PreviewCommentTarget['style']> = {};
  const keys = [
    'color', 'backgroundColor', 'fontSize', 'fontWeight', 'lineHeight', 'textAlign',
    'fontFamily', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderRadius',
  ] as const;
  for (const key of keys) {
    const item = input[key];
    if (item === undefined) continue;
    if (typeof item !== 'string' || item.length > 256) return null;
    output[key] = item;
  }
  return output;
}

function cleanPodMembers(value: unknown): PreviewCommentMember[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_COMMENT_POD_MEMBERS) return null;
  const members: PreviewCommentMember[] = [];
  for (const valueItem of value) {
    if (!valueItem || typeof valueItem !== 'object') return null;
    const item = valueItem as Record<string, unknown>;
    if (['elementId', 'selector', 'label', 'text', 'htmlHint'].some((key) => typeof item[key] !== 'string' || String(item[key]).length > 4_096)
      || !finitePosition(item.position)) return null;
    const style = cleanCommentStyle(item.style);
    if (style === null) return null;
    members.push({
      elementId: String(item.elementId),
      selector: String(item.selector),
      label: String(item.label),
      text: String(item.text),
      position: item.position,
      htmlHint: String(item.htmlHint),
      ...(style === undefined ? {} : { style }),
    });
  }
  return members;
}

/** Parse only the fields the public comment API owns; client author/id/ref are ignored. */
function parseCommentInput(value: unknown): PublicGitLabCommentWriteRequest | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>;
  if (!body.target || typeof body.target !== 'object') return null;
  const rawTarget = body.target as Record<string, unknown>;
  const requiredStrings = ['filePath', 'elementId', 'selector', 'label', 'text', 'htmlHint'] as const;
  if (requiredStrings.some((key) => typeof rawTarget[key] !== 'string' || String(rawTarget[key]).length > 4_096)) return null;
  if (!safeRepositoryPath(String(rawTarget.filePath)) || !finitePosition(rawTarget.position)) return null;
  if (typeof body.note !== 'string' || body.note.length > MAX_COMMENT_NOTE_LENGTH) return null;
  const attachments = cleanCommentAttachments(body.attachments);
  if (attachments === null || (!body.note.trim() && attachments.length === 0)) return null;
  if (body.kind !== undefined && (typeof body.kind !== 'string' || !COMMENT_KINDS.has(body.kind as PreviewCommentKind))) return null;
  if (body.suggestion !== undefined && (typeof body.suggestion !== 'string' || body.suggestion.length > 4_000)) return null;

  const position = rawTarget.position as { x: number; y: number; width: number; height: number };
  const style = cleanCommentStyle(rawTarget.style);
  const podMembers = cleanPodMembers(rawTarget.podMembers);
  if (style === null || podMembers === null) return null;
  if (rawTarget.selectionKind !== undefined && rawTarget.selectionKind !== 'element' && rawTarget.selectionKind !== 'pod') return null;
  if (rawTarget.memberCount !== undefined && !boundedInteger(rawTarget.memberCount, MAX_COMMENT_POD_MEMBERS)) return null;
  if (rawTarget.slideIndex !== undefined && !boundedInteger(rawTarget.slideIndex, 10_000)) return null;
  if (rawTarget.anchoredVersion !== undefined && !boundedInteger(rawTarget.anchoredVersion, Number.MAX_SAFE_INTEGER)) return null;
  const target: PreviewCommentTarget = {
    filePath: String(rawTarget.filePath),
    elementId: String(rawTarget.elementId),
    selector: String(rawTarget.selector),
    label: String(rawTarget.label),
    text: String(rawTarget.text),
    position: { x: position.x, y: position.y, width: position.width, height: position.height },
    htmlHint: String(rawTarget.htmlHint),
    ...(style === undefined ? {} : { style }),
    ...(rawTarget.selectionKind === undefined ? {} : { selectionKind: rawTarget.selectionKind }),
    ...(rawTarget.memberCount === undefined ? {} : { memberCount: Number(rawTarget.memberCount) }),
    ...(podMembers === undefined ? {} : { podMembers }),
    ...(rawTarget.slideIndex === undefined ? {} : { slideIndex: Number(rawTarget.slideIndex) }),
    ...(rawTarget.anchoredVersion === undefined ? {} : { anchoredVersion: Number(rawTarget.anchoredVersion) }),
  };
  const input: PublicGitLabCommentWriteRequest = {
    target,
    note: body.note,
    ...(body.kind === undefined ? {} : { kind: body.kind as PreviewCommentKind }),
    ...(body.suggestion === undefined ? {} : { suggestion: body.suggestion as string }),
    ...(body.attachments === undefined ? {} : { attachments }),
  };
  return Buffer.byteLength(JSON.stringify(input), 'utf8') <= PUBLIC_GITLAB_COMMENT_MAX_BODY_BYTES ? input : null;
}

function metadataOf(project: LocalProject): GitLabProjectMetadata | null {
  const value = project.metadata?.gitlab;
  if (!value || typeof value !== 'object') return null;
  const gitlab = value as Partial<GitLabProjectMetadata>;
  // Prelaunch hard cut: a missing visibility is invalid data, never a legacy
  // value that can be guessed. `null` is only the pre-create scaffold state.
  if (gitlab.provider !== 'gitlab'
    || !Number.isSafeInteger(gitlab.projectId) || Number(gitlab.projectId) <= 0
    || !Number.isSafeInteger(gitlab.namespaceId) || Number(gitlab.namespaceId) <= 0
    || typeof gitlab.pathWithNamespace !== 'string' || !gitlab.pathWithNamespace
    || typeof gitlab.webUrl !== 'string'
    || typeof gitlab.defaultBranch !== 'string' || !gitlab.defaultBranch
    || !VISIBILITIES.has(String(gitlab.visibility))) return null;
  return gitlab as GitLabProjectMetadata;
}

function providerUrlOf(metadata: Pick<GitLabProjectMetadata, 'pathWithNamespace' | 'webUrl'>): string | null {
  try {
    const webUrl = new URL(metadata.webUrl);
    if ((webUrl.protocol !== 'https:' && webUrl.protocol !== 'http:')
      || webUrl.username || webUrl.password || webUrl.search || webUrl.hash) return null;
    const encodedRepositoryPath = metadata.pathWithNamespace
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const suffix = `/${encodedRepositoryPath}`;
    const pathname = webUrl.pathname.replace(/\/+$/u, '');
    if (!pathname.endsWith(suffix)) return null;
    const providerPath = pathname.slice(0, -suffix.length);
    return `${webUrl.origin}${providerPath}`;
  } catch {
    return null;
  }
}

function validatePublicRemote(
  local: GitLabProjectMetadata,
  providerUrl: string,
  remote: GitLabProject | null,
): remote is GitLabProject & { visibility: 'public'; default_branch: string } {
  if (!remote
    || remote.id !== local.projectId
    || remote.visibility !== 'public'
    || providerUrlOf({ pathWithNamespace: remote.path_with_namespace, webUrl: remote.web_url }) !== providerUrl
    || typeof remote.default_branch !== 'string'
    || remote.default_branch.length === 0) return false;
  const namespace = remote.namespace;
  if (!namespace) return false;
  if (local.namespaceKind === 'group') {
    return namespace.kind === 'group'
      && Number.isSafeInteger(local.groupId)
      && local.groupId === namespace.id
      && local.namespaceId === namespace.id;
  }
  if (local.namespaceKind === 'personal') {
    return namespace.kind === 'user' && local.namespaceId === namespace.id;
  }
  return false;
}

function safeRepositoryPath(value: string): boolean {
  return value.length > 0 && value.length <= 1_024 && !value.startsWith('/')
    && !value.includes('\\') && !value.includes('\0')
    && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
    '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.pdf': 'application/pdf',
  } as Record<string, string>)[ext] ?? 'application/octet-stream';
}

function publicMetadata(local: GitLabProjectMetadata, remote: GitLabProject & { visibility: 'public'; default_branch: string }): GitLabProjectMetadata & { visibility: 'public' } {
  return {
    provider: 'gitlab',
    projectId: remote.id,
    pathWithNamespace: remote.path_with_namespace,
    webUrl: remote.web_url,
    defaultBranch: remote.default_branch,
    visibility: 'public',
    ...(local.namespaceKind === undefined ? {} : { namespaceKind: local.namespaceKind }),
    namespaceId: local.namespaceId,
    groupId: local.groupId ?? null,
    workspaceId: null,
    ...(local.pagesMode === undefined ? {} : { pagesMode: local.pagesMode }),
    pagesUrl: local.pagesUrl ?? null,
  };
}

export function registerPublicGitLabProjectRoutes(app: Express, deps: PublicGitLabProjectRouteDeps): void {
  const log = deps.log ?? (() => {});
  const readBudget = deps.readBudget ?? createPublicGitLabReadBudget();
  const writeBudget = createPublicGitLabReadBudget({
    globalConcurrency: 4,
    clientConcurrency: 2,
    projectConcurrency: 2,
    clientRequestsPerMinute: 30,
    projectRequestsPerMinute: 60,
  });
  type Resolved = { project: LocalProject; local: GitLabProjectMetadata; remote: GitLabProject & { visibility: 'public'; default_branch: string }; providerUrl: string };

  async function resolveFresh(projectId: string): Promise<Resolved | null> {
    if (!isSafeId(projectId)) return null;
    const project = deps.getProject(projectId);
    if (!project) return null;
    const local = metadataOf(project);
    if (!local) return null;
    // Anonymous deep links must work after a daemon restart, before any signed-in
    // `/me` request has populated the process-local GitLab URL snapshot. The
    // daemon-written provider `webUrl` is therefore the cold-start authority.
    const providerUrl = providerUrlOf(local);
    if (!providerUrl) return null;
    const remote = await deps.api.publicProject(local.projectId, providerUrl);
    if (!validatePublicRemote(local, providerUrl, remote)) return null;
    const refreshed = refreshGitLabProviderMetadata(local, remote);
    if (!refreshed || refreshed.visibility !== 'public') return null;
    const authoritative: GitLabProjectMetadata & { visibility: 'public' } = {
      ...refreshed,
      visibility: 'public',
    };
    const fresh = publicMetadata(authoritative, remote);
    if (gitLabProviderMetadataChanged(local, authoritative)) {
      // Persist the provider refresh with the daemon's Workspace/group binding
      // intact. `fresh` is the deliberately redacted anonymous projection.
      deps.updateMetadata?.(project.id, authoritative);
    }
    return { project, local: fresh, remote, providerUrl };
  }

  // Every request gets an independent provider check. Coalescing concurrent
  // reads would let a request reuse another request's pre-revocation answer.
  const resolve = resolveFresh;

  const acquire = (req: { ip: string | undefined; socket: { remoteAddress?: string | undefined } }, projectId: string, res: Response): (() => void) | null => {
    const release = readBudget.acquire(req.ip || req.socket.remoteAddress || 'unknown', projectId);
    if (release) return release;
    res.setHeader('Retry-After', '1');
    res.status(429).json({ error: { code: 'PUBLIC_PROJECT_BUSY', message: 'public project read budget exceeded', retryable: true } });
    return null;
  };

  const acquireWrite = (req: { ip: string | undefined; socket: { remoteAddress?: string | undefined } }, projectId: string, res: Response): (() => void) | null => {
    const release = writeBudget.acquire(req.ip || req.socket.remoteAddress || 'unknown', projectId);
    if (release) return release;
    res.setHeader('Retry-After', '1');
    res.status(429).json({ error: { code: 'PUBLIC_COMMENT_BUSY', message: 'public comment write budget exceeded', retryable: true } });
    return null;
  };

  const commentBinding = (resolved: Resolved): PublicGitLabCommentBinding => ({
    providerUrl: resolved.providerUrl,
    gitlabProjectId: resolved.remote.id,
  });

  async function repositoryBlobPaths(resolved: Resolved): Promise<Set<string> | null> {
    const paths = new Set<string>();
    for (let page = 1; page <= Math.ceil(MAX_ENTRIES / 100) + 1; page += 1) {
      const batch = await deps.api.publicRepositoryTree(
        resolved.remote.id,
        resolved.remote.default_branch,
        page,
        resolved.providerUrl,
      );
      if (!Array.isArray(batch)) return null;
      if (page > Math.ceil(MAX_ENTRIES / 100) && batch.length > 0) return null;
      for (const entry of batch) {
        if ((entry.type !== 'blob' && entry.type !== 'tree') || !safeRepositoryPath(entry.path)) return null;
        if (entry.type === 'blob') paths.add(entry.path);
        if (paths.size > MAX_ENTRIES) return null;
      }
      if (batch.length < 100) break;
    }
    return paths;
  }

  async function validateCommentPaths(resolved: Resolved, input: PublicGitLabCommentWriteRequest): Promise<'ok' | 'missing' | 'unavailable'> {
    const paths = await repositoryBlobPaths(resolved);
    if (!paths) return 'unavailable';
    const required = [input.target.filePath, ...(input.attachments ?? []).map((attachment) => attachment.path)];
    return required.every((filePath) => paths.has(filePath)) ? 'ok' : 'missing';
  }

  const commentUser = (req: Request, res: Response): { hubUserId: string } | null => {
    const user = deps.currentUser(req);
    if (user?.hubUserId) return user;
    commentPrincipalRequired(res);
    return null;
  };

  const isCommentModerator = async (req: Request, projectId: string): Promise<boolean> => {
    if (!deps.canModerateComments) return false;
    try {
      return (await deps.canModerateComments(req, projectId)) === true;
    } catch {
      return false;
    }
  };

  const commentUnavailable = (operation: string, error: unknown, res: Response): void => {
    log(`[public-gitlab] comment ${operation} failed: ${error instanceof Error ? error.message : String(error)}`);
    res.status(503).json({
      error: {
        code: 'PUBLIC_PROJECT_UNAVAILABLE',
        message: 'public project is temporarily unavailable',
        retryable: true,
      },
    });
  };

  /**
   * The ref a public read serves: the default branch, or one exact commit
   * (`/versions/<40-hex>`) — a pinned team version in a share link. A public
   * repository already exposes every commit on GitLab, so this widens nothing;
   * anything but a full commit id is refused rather than passed to GitLab as a
   * branch or tag name.
   */
  const refFor = (req: Request, resolved: Resolved): string | null => {
    const version = (req.params as { version?: string }).version;
    if (version === undefined) return resolved.remote.default_branch;
    return PUBLIC_VERSION_RE.test(version) ? version : null;
  };

  const readProject = async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = String(req.params.id);
    const release = acquire(req, projectId, res);
    if (!release) return;
    try {
      const resolved = await resolve(projectId);
      if (!resolved) return notFound(res);
      const ref = refFor(req, resolved);
      if (!ref) return notFound(res);
      const entries: PublicGitLabRepositoryEntry[] = [];
      for (let page = 1; page <= Math.ceil(MAX_ENTRIES / 100) + 1; page += 1) {
        const batch = await deps.api.publicRepositoryTree(resolved.remote.id, ref, page, resolved.providerUrl);
        if (!Array.isArray(batch)) return notFound(res);
        if (page > Math.ceil(MAX_ENTRIES / 100) && batch.length > 0) {
          return res.status(413).json({ error: { code: 'PUBLIC_PROJECT_TOO_LARGE', message: 'public project has too many files' } });
        }
        for (const entry of batch) {
          if ((entry.type !== 'blob' && entry.type !== 'tree') || !safeRepositoryPath(entry.path)
            || typeof entry.name !== 'string' || typeof entry.mode !== 'string') return notFound(res);
          // Project-outline curation is upkeep, not something to browse (hidden like the app's own file list).
          if (isProjectOutlinePath(entry.path)) continue;
          entries.push({ name: entry.name, path: entry.path, type: entry.type, mode: entry.mode });
          if (entries.length > MAX_ENTRIES) return res.status(413).json({ error: { code: 'PUBLIC_PROJECT_TOO_LARGE', message: 'public project has too many files' } });
        }
        if (batch.length < 100) break;
      }
      const gitlab = publicMetadata(resolved.local, resolved.remote);
      const localKind = resolved.project.metadata?.kind;
      const kind = typeof localKind === 'string' && PROJECT_KINDS.has(localKind)
        ? localKind as 'prototype' | 'deck' | 'template' | 'other' | 'brand' | 'image' | 'video' | 'audio'
        : 'prototype';
      const body: PublicGitLabProjectResponse = {
        project: {
          id: resolved.project.id,
          name: resolved.project.name,
          skillId: resolved.project.skillId ?? null,
          designSystemId: resolved.project.designSystemId ?? null,
          createdAt: resolved.project.createdAt,
          updatedAt: resolved.project.updatedAt,
          metadata: { kind, gitlab },
          workspaceId: null,
          publicReadOnly: true,
        },
        gitlab,
        entries,
      };
      res.json(body);
    } catch (error) {
      log(`[public-gitlab] project read failed: ${error instanceof Error ? error.message : String(error)}`);
      res.status(503).json({ error: { code: 'PUBLIC_PROJECT_UNAVAILABLE', message: 'public project is temporarily unavailable', retryable: true } });
    } finally {
      release();
    }
  };
  app.get('/api/public/gitlab/projects/:id', readProject);
  app.get('/api/public/gitlab/projects/:id/versions/:version', readProject);

  const readFile = async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const projectId = String(req.params.id);
    const release = acquire(req, projectId, res);
    if (!release) return;
    try {
      const splat = (req.params as { splat?: string | string[] }).splat;
      const filePath = Array.isArray(splat) ? splat.join('/') : String(splat ?? '');
      if (!safeRepositoryPath(filePath)) return notFound(res);
      const resolved = await resolve(projectId);
      if (!resolved) return notFound(res);
      const ref = refFor(req, resolved);
      if (!ref) return notFound(res);
      const file = await deps.api.publicRawFile(resolved.remote.id, ref, filePath, MAX_FILE_BYTES, resolved.providerUrl);
      if (!file) return notFound(res);
      const contentType = contentTypeFor(filePath);
      if (contentType.startsWith('text/html')) {
        // The preview is a unique-origin sandbox: it may run the repository's
        // self-contained UI, but it receives no same-origin authority, network
        // channel, form target or parent messaging bridge from the daemon.
        res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
      } else if (contentType === 'image/svg+xml') {
        // SVG is an active document format. A public repository must not be
        // able to run same-origin script with the viewer's daemon cookies.
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
      }
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`);
      res.send(file.bytes);
    } catch (error) {
      log(`[public-gitlab] file read failed: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof GitLabApiError && error.status === 413) {
        return res.status(413).json({ error: { code: 'PUBLIC_PROJECT_FILE_TOO_LARGE', message: 'public project file is too large' } });
      }
      res.status(503).json({ error: { code: 'PUBLIC_PROJECT_UNAVAILABLE', message: 'public project is temporarily unavailable', retryable: true } });
    } finally {
      release();
    }
  };
  app.get('/api/public/gitlab/projects/:id/files/*splat', readFile);
  app.get('/api/public/gitlab/projects/:id/versions/:version/files/*splat', readFile);

  // Public repositories are readable anonymously, but comments are a signed-in
  // Native Hub feature. These routes deliberately sit outside the anonymous
  // GET allow-list and repeat the user-principal check themselves so an API,
  // tool, local-implicit or retired capability identity can never inherit it.
  app.get('/api/public/gitlab/projects/:id/comments', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = commentUser(req, res);
    if (!user) return;
    const projectId = String(req.params.id);
    const release = acquire(req, projectId, res);
    if (!release) return;
    try {
      const resolved = await resolve(projectId);
      if (!resolved) return notFound(res);
      const moderator = await isCommentModerator(req, projectId);
      const comments = (await deps.comments.list(projectId, commentBinding(resolved), PUBLIC_COMMENT_LIMITS.total))
        .map((comment) => publicCommentView(comment, user.hubUserId, moderator));
      res.json({ comments });
    } catch (error) {
      commentUnavailable('list', error, res);
    } finally {
      release();
    }
  });

  app.post('/api/public/gitlab/projects/:id/comments', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = commentUser(req, res);
    if (!user) return;
    const input = parseCommentInput(req.body);
    if (!input) {
      return res.status(400).json({ error: { code: 'PUBLIC_COMMENT_INVALID', message: 'invalid public comment' } });
    }
    const projectId = String(req.params.id);
    const release = acquireWrite(req, projectId, res);
    if (!release) return;
    try {
      const resolved = await resolve(projectId);
      if (!resolved) return notFound(res);
      const pathState = await validateCommentPaths(resolved, input);
      if (pathState === 'unavailable') return notFound(res);
      if (pathState === 'missing') {
        return res.status(400).json({ error: { code: 'PUBLIC_COMMENT_TARGET_NOT_FOUND', message: 'comment files are not present in the public repository' } });
      }
      const result = await deps.comments.create(
        projectId,
        commentBinding(resolved),
        user.hubUserId,
        input,
        { ...PUBLIC_COMMENT_LIMITS },
      );
      if (result.status === 'not-found') return notFound(res);
      if (result.status === 'limit') {
        const limit = result.scope === 'author' ? PUBLIC_COMMENT_LIMITS.perAuthor : PUBLIC_COMMENT_LIMITS.total;
        return res.status(409).json({
          error: {
            code: 'PUBLIC_COMMENT_LIMIT',
            message: result.scope === 'author'
              ? `you have reached the limit of ${limit} comments on this project`
              : `this project has reached its limit of ${limit} comments`,
            details: { scope: result.scope, limit },
          },
        });
      }
      res.status(201).json({ comment: publicCommentView(result.comment, user.hubUserId) });
    } catch (error) {
      commentUnavailable('create', error, res);
    } finally {
      release();
    }
  });

  app.patch('/api/public/gitlab/projects/:id/comments/:commentId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = commentUser(req, res);
    if (!user) return;
    const input = parseCommentInput(req.body);
    if (!input) {
      return res.status(400).json({ error: { code: 'PUBLIC_COMMENT_INVALID', message: 'invalid public comment' } });
    }
    const projectId = String(req.params.id);
    const commentId = String(req.params.commentId);
    if (!isSafeId(commentId)) return notFound(res);
    const release = acquireWrite(req, projectId, res);
    if (!release) return;
    try {
      const resolved = await resolve(projectId);
      if (!resolved) return notFound(res);
      const pathState = await validateCommentPaths(resolved, input);
      if (pathState === 'unavailable') return notFound(res);
      if (pathState === 'missing') {
        return res.status(400).json({ error: { code: 'PUBLIC_COMMENT_TARGET_NOT_FOUND', message: 'comment files are not present in the public repository' } });
      }
      const result = await deps.comments.update(
        projectId,
        commentId,
        commentBinding(resolved),
        user.hubUserId,
        input,
      );
      if (result.status === 'not-found') return notFound(res);
      if (result.status === 'forbidden') {
        return res.status(403).json({ error: { code: 'PUBLIC_COMMENT_FORBIDDEN', message: 'comment belongs to another user' } });
      }
      if (result.status !== 'ok') return notFound(res);
      res.json({ comment: publicCommentView(result.comment, user.hubUserId) });
    } catch (error) {
      commentUnavailable('update', error, res);
    } finally {
      release();
    }
  });

  app.delete('/api/public/gitlab/projects/:id/comments/:commentId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = commentUser(req, res);
    if (!user) return;
    const projectId = String(req.params.id);
    const commentId = String(req.params.commentId);
    if (!isSafeId(commentId)) return notFound(res);
    const release = acquireWrite(req, projectId, res);
    if (!release) return;
    try {
      const resolved = await resolve(projectId);
      if (!resolved) return notFound(res);
      const result = await deps.comments.remove(
        projectId,
        commentId,
        commentBinding(resolved),
        user.hubUserId,
        { moderator: await isCommentModerator(req, projectId) },
      );
      if (result.status === 'not-found') return notFound(res);
      if (result.status === 'forbidden') {
        return res.status(403).json({ error: { code: 'PUBLIC_COMMENT_FORBIDDEN', message: 'comment belongs to another user' } });
      }
      res.json({ ok: true });
    } catch (error) {
      commentUnavailable('delete', error, res);
    } finally {
      release();
    }
  });
}
