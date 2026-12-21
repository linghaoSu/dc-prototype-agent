import { createHash } from 'node:crypto';
import { gitlabUrls } from '@open-design/contracts';
import type { GitLabApi, GitLabLibraryApi, GitLabRepositoryApi, LibraryPath } from '../gitlab/gitlab-api.js';
import type { RetrySignal } from '../gitlab/token-lease.js';
import type { PublishLibrary } from './library-store.js';
import frames from './dce6-frames.json' with { type: 'json' };

export type LibraryApi = Pick<GitLabApi, 'project'> &
  Pick<GitLabRepositoryApi, 'projectMember' | 'branch'> &
  GitLabLibraryApi;
export interface LibraryTarget {
  id: number;
  path: string;
  url: string;
  branch: string;
}

function refuse(message: string, status = 409): never {
  throw Object.assign(Error(message), {
    status,
    code: status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT' : 'INTERNAL_ERROR',
  });
}
export function libraryTarget(
  gitlabUrl: string | null,
  env: NodeJS.ProcessEnv = process.env,
): LibraryTarget | undefined {
  if (!gitlabUrl) return;
  const id = Number(env.OD_FIG_LIBRARY_PROJECT_ID);
  const path = env.OD_FIG_LIBRARY_PROJECT_PATH?.trim();
  const branch = env.OD_FIG_LIBRARY_REF?.trim() || 'main';
  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !path ||
    !/^([a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)+[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(path)
  )
    return;
  if (
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,180}$/.test(branch) ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.endsWith('/')
  )
    return;
  const base = gitlabUrls({ gitlabUrl }).base;
  if (env.OD_FIG_LIBRARY_ORIGIN?.trim().replace(/\/$/, '') !== base) return;
  return { id, path, url: base + '/' + path, branch };
}

export function libraryRepository(
  api: LibraryApi,
  target: LibraryTarget,
  token: string,
  userId: number,
  retry?: RetrySignal,
) {
  const { id, path, url, branch } = target;
  async function access() {
    const project = await api.project(token, id, retry);
    if (
      !project ||
      project.id !== id ||
      project.path_with_namespace !== path ||
      project.web_url !== url ||
      project.archived ||
      !['private', 'internal'].includes(project.visibility ?? '')
    )
      refuse('请核对 GitLab 设计资源仓库的地址、可见性及状态。', 403);
    const member = await api.projectMember(token, id, userId, retry);
    if (!member || member.id !== userId || !(member.access_level >= 40))
      refuse('发布共享组件库需要该资源仓库的 Maintainer 权限。', 403);
    const ref = await api.branch(token, id, branch, retry);
    if (ref?.name !== branch || !/^[a-f0-9]{40,64}$/.test(ref.commit.id))
      refuse('请检查设计资源仓库的目标分支。');
    return ref.commit.id;
  }
  async function readFile(ref: string, file: LibraryPath) {
    const record = await api.libraryFile(token, id, ref, file, retry);
    if (record.encoding !== 'base64' || typeof record.content !== 'string' || !record.last_commit_id)
      refuse('GitLab 文件信息不完整。');
    const bytes = Buffer.from(record.content, 'base64');
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== record.content_sha256) refuse('GitLab 文件摘要校验失败。');
    return { bytes, sha, previous: record.last_commit_id };
  }
  async function snapshot(ref: string) {
    const meta = await readFile(ref, 'manifest.json');
    let manifest;
    try {
      manifest = JSON.parse(meta.bytes.toString());
    } catch {
      refuse('无法读取设计资源清单。');
    }
    if (
      !manifest ||
      manifest.schema !== 1 ||
      manifest.library !== 'dce6' ||
      manifest.file !== 'library.fig' ||
      manifest.baseSha256 !== frames.librarySha256 ||
      manifest.sketchSha256 !== frames.sourceSha256 ||
      manifest.preview?.file !== 'preview.json' ||
      manifest.preview?.sha256 !== frames.previewSha256
    )
      refuse('仓库的原始组件库或 Sketch 来源与当前系统不同，请先核对并迁移。');
    const lib = await readFile(ref, 'library.fig');
    if (lib.sha !== manifest.sha256 || lib.bytes.length !== manifest.bytes)
      refuse('组件库文件与发布清单不一致，已停止同步。');
    const samples = await readFile(ref, 'preview.json');
    if (samples.sha !== frames.previewSha256 || samples.bytes.length !== manifest.preview.bytes)
      refuse('Preview 样本已变化，请先核对组件映射。');
    return { meta, lib, manifest };
  }
  const push: PublishLibrary = async (base, bytes, next) => {
    if (createHash('sha256').update(bytes).digest('hex') !== next.sha256) refuse('本地文件校验失败。');
    const head = await access();
    const saved = await snapshot(head);
    // The previous request may have committed both files and lost the reply.
    // Recover only from that exact change, never accept a different team edit.
    if (
      saved.lib.sha === next.sha256 &&
      saved.manifest.previousSha256 === base.sha256 &&
      saved.lib.previous === saved.meta.previous
    )
      return saved.lib.previous;
    if (
      saved.lib.sha !== base.sha256 ||
      (base.repositoryCommit &&
        (saved.lib.previous !== base.repositoryCommit || saved.meta.previous !== base.repositoryCommit))
    )
      refuse('仓库已被更新，当前版本不会覆盖团队的改动。');
    const manifest = Buffer.from(
      JSON.stringify(
        {
          ...saved.manifest,
          sha256: next.sha256,
          bytes: bytes.length,
          previousSha256: base.sha256,
          revision: next.revision,
        },
        null,
        2,
      ) + '\n',
    );
    if ((await access()) !== head) refuse('发布前仓库有新版本，请重新核对。');
    const result = await api.updateLibrary(
      token,
      id,
      branch,
      next.sha256,
      {
        'manifest.json': { content: manifest.toString('base64'), previous: saved.meta.previous },
        'library.fig': { content: bytes.toString('base64'), previous: saved.lib.previous },
      },
      retry,
    );
    if (!/^[a-f0-9]{40,64}$/.test(result.id)) refuse('未收到有效的发布记录。', 502);
    const check = await snapshot(result.id);
    if (
      check.lib.sha !== next.sha256 ||
      !check.meta.bytes.equals(manifest) ||
      check.lib.previous !== result.id ||
      check.meta.previous !== result.id ||
      (await access()) !== result.id
    )
      refuse('GitLab 回读与待发布内容不一致，已保留上一个版本。', 502);
    return result.id;
  };
  return { access, push };
}
