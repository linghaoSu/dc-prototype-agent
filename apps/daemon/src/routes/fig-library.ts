import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import type { FigLibraryIndex } from '@open-design/contracts';
import type { RunActor } from '../auth/principal.js';
import type { RequireGitLabScope } from '../auth/gitlab-scope.js';
import type { TokenLeaseService } from '../services/gitlab/token-lease.js';
import { openPencilEndpoint } from '../services/fig-prototype/editor.js';
import {
  libraryRepository,
  libraryTarget,
  type LibraryApi,
} from '../services/fig-prototype/library-repository.js';
import { sendApiError } from '../http/api-errors.js';

interface LibraryRoutes {
  db: Database.Database;
  multiUser: boolean;
  runActorForRequest: (request: Request) => RunActor | null;
  requireGitLabScope: RequireGitLabScope;
  gitlabUrl: () => string | null;
  gitlabLease: Pick<TokenLeaseService, 'withGitLabToken'>;
  gitlabApi: LibraryApi;
}
type Store = ReturnType<typeof import('../services/fig-prototype/library-store.js').figLibrary>;
function explain(err: unknown) {
  const e = err as { code?: string; message?: string; status?: number; libraryIntegrity?: boolean };
  if (e.code?.startsWith('GITLAB_'))
    return e.status === 403
      ? '请检查 GitLab 授权和资源仓库维护权限。'
      : 'GitLab 同步未完成，请检查分支、文件版本和仓库连接后重试。';
  if (e.status && e.status < 500 && e.message) return e.message;
  if (e.status === 503 && e.libraryIntegrity && e.message) return e.message;
  return '共享组件库暂不可用，请检查组件库配置和连接后重试。';
}

export function registerFigLibraryRoutes(app: Express, deps: LibraryRoutes) {
  const base = '/api/fig-library';
  const handle =
    (action: (req: Request, res: Response, store: Store, actor: RunActor | null) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      res.set('Cache-Control', 'private, no-store');
      const actor = deps.runActorForRequest(req);
      if (deps.multiUser && !actor) return sendApiError(res, 403, 'FORBIDDEN', '请以团队成员身份登录。');
      try {
        const { figLibrary } = await import('../services/fig-prototype/library-store.js');
        return await action(req, res, figLibrary(deps.db), actor);
      } catch (err) {
        const e = err as { status?: number };
        const status = e.status && e.status >= 400 && e.status <= 599 ? e.status : 500;
        return sendApiError(
          res,
          status,
          status === 403
            ? 'FORBIDDEN'
            : status === 409
              ? 'CONFLICT'
              : status >= 500
                ? 'INTERNAL_ERROR'
                : 'BAD_REQUEST',
          explain(err),
        );
      }
    };
  app.get(
    base,
    handle(async (req, res, store, actor) => {
      const target = libraryTarget(deps.gitlabUrl());
      const editorUrl = openPencilEndpoint();
      const index: FigLibraryIndex = {
        ...(await store.list()),
        ...(editorUrl !== undefined ? { editorUrl } : {}),
        writable: false,
      };
      if (target) index.repository = target.url + '/-/tree/' + target.branch + '/dce6';
      if (!target) index.reason = '尚未配置 GitLab 设计资源仓库。可以查看组件和预览改动。';
      else if (!deps.multiUser || !actor?.gitlab) index.reason = '请以 GitLab 团队身份登录后发布。';
      else {
        const user = actor.gitlab.id;
        try {
          await deps.gitlabLease.withGitLabToken(actor, { operation: 'api' }, (lease, retry) =>
            libraryRepository(deps.gitlabApi, target, lease.token, user, retry).access(),
          );
          index.writable = true;
        } catch (error) {
          index.reason = explain(error);
        }
      }
      return res.json(index);
    }),
  );
  app.get(
    base + '/master/:id',
    handle(async (req, res, store) =>
      res.json(await store.master(String(req.query.expected ?? ''), String(req.params.id))),
    ),
  );
  app.post(
    base + '/open',
    handle(async (req, res, store) => res.json(await store.open(req.body))),
  );
  app.post(
    base + '/preview',
    handle(async (req, res, store) => res.json(await store.review(req.body))),
  );
  app.post(
    base + '/publish',
    handle(async (req, res, store, actor) => {
      const target = libraryTarget(deps.gitlabUrl());
      if (!target || !deps.multiUser || !actor?.gitlab)
        return sendApiError(res, 403, 'FORBIDDEN', '需要配置 GitLab 仓库并使用团队账号登录。');
      if (!(await deps.requireGitLabScope(req, res))) return;
      const user = actor.gitlab.id;
      const release = await store.publish(
        req.body,
        actor.displayName || actor.username,
        (before, bytes, next) =>
          deps.gitlabLease.withGitLabToken(actor, { operation: 'api' }, (lease, retry) =>
            libraryRepository(deps.gitlabApi, target, lease.token, user, retry).push(before, bytes, next),
          ),
      );
      return res.status(201).json(release);
    }),
  );
}
