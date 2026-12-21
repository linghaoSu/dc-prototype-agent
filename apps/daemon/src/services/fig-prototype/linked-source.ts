import { createHash } from 'node:crypto';
import { isValidRequirementId, type FeishuRequirementDocResponse } from '@open-design/contracts';
import { decorateFetchWithDaemonSession, resolveCliSessionCookie } from '../../cli-auth.js';
import { readCliSessionFile } from '../../cli/session-file.js';
import { RequirementsDocError } from '../requirements-doc/index.js';

// The workspace can request document drift and a prototype source at once.
// Only share concurrent reads in the same local session. Generation and
// confirmation must fetch again, even while a preview is loading.
const previews = new WeakMap<typeof fetch, Map<string, Promise<FeishuRequirementDocResponse>>>();

// Opt-in local development bridge. Neither the request nor imported project
// content can select the server, account, or target project.
export async function readLinkedDocument(
  projectId: string,
  reqId: string,
  binding: { docToken: string; nodeToken: string | null },
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
  preview = false,
): Promise<FeishuRequirementDocResponse> {
  const remote = env.OD_FIG_REMOTE_PROJECT;
  if (
    projectId !== env.OD_FIG_LOCAL_PROJECT ||
    !remote ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(remote) ||
    !isValidRequirementId(reqId)
  )
    throw new RequirementsDocError('BAD_REQUEST', 403, '当前项目没有配置飞书读取授权。');
  const file = env.OD_FIG_SESSION_FILE;
  let session;
  try {
    session = file ? resolveCliSessionCookie({ OD_SESSION_COOKIE_FILE: file }, readCliSessionFile) : null;
  } catch {
    throw new RequirementsDocError('BAD_REQUEST', 403, '未找到可用的本地登录会话，请先完成设备登录。');
  }
  if (!session || session.daemonOrigin !== env.OD_FIG_REMOTE_ORIGIN)
    throw new RequirementsDocError('BAD_REQUEST', 403, '请使用指定服务器的设备登录会话。');
  const origin = session.daemonOrigin;
  const read = decorateFetchWithDaemonSession(request, origin, session);
  const load = () => fetchDocument(origin, remote, reqId, binding, read);
  if (!preview) return load();
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        origin,
        projectId,
        remote,
        reqId,
        binding.docToken,
        binding.nodeToken,
        session.cookieName,
        session.cookieValue,
      ]),
    )
    .digest('hex');
  const inFlight = previews.get(request) ?? new Map<string, Promise<FeishuRequirementDocResponse>>();
  const active = inFlight.get(key);
  if (active) return active;
  previews.set(request, inFlight);
  const loading = load().finally(() => inFlight.delete(key));
  inFlight.set(key, loading);
  return loading;
}

async function fetchDocument(
  origin: string,
  remote: string,
  reqId: string,
  binding: { docToken: string; nodeToken: string | null },
  read: typeof fetch,
) {
  const signal = AbortSignal.timeout(90_000);
  const endpoint =
    origin + '/api/projects/' + remote + '/requirements/' + encodeURIComponent(reqId) + '/feishu/doc';
  // The paired server can close a long-lived upstream connection before
  // sending headers. Retry only that read, under the original time limit.
  // A returned status, a redirect or a binding mismatch is always final.
  const get = () => read(endpoint, { method: 'GET', headers: { 'cache-control': 'no-store' }, signal });
  const response = await get()
    .catch((error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
      if (!signal.aborted && (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET')) return get();
      throw error;
    })
    .catch((err: unknown) => {
      if (signal.aborted || (err instanceof Error && err.name === 'TimeoutError'))
        throw new RequirementsDocError('BAD_REQUEST', 504, '读取飞书文档超时，请稍后重试。');
      throw new RequirementsDocError('BAD_REQUEST', 502, '连接需求服务器失败，请检查网络并重试。');
    });
  if (!response.ok)
    throw new RequirementsDocError(
      'BAD_REQUEST',
      response.status,
      '无法读取关联需求，请检查登录、团队权限和飞书授权。',
    );
  const result = (await response.json().catch(() => null)) as FeishuRequirementDocResponse | null;
  if (
    !binding.docToken ||
    result?.feishu?.docToken !== binding.docToken ||
    result?.doc?.docToken !== binding.docToken ||
    (binding.nodeToken && result.feishu.nodeToken !== binding.nodeToken) ||
    typeof result.markdown !== 'string'
  )
    throw new RequirementsDocError('BAD_REQUEST', 409, '本地与服务器的飞书文档绑定不一致，已停止生成。');
  if (
    !Array.isArray(result.sections) ||
    !result.sections.every((section) => typeof section?.key === 'string' && typeof section?.fp === 'string')
  )
    throw new RequirementsDocError('BAD_REQUEST', 502, '无法读取飞书章节，请重新加载。');
  return result;
}
