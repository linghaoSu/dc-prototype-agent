import { Worker } from 'node:worker_threads';
import type { FigLibraryMaster, FigLibraryPreview } from '@open-design/contracts';
import type { LibraryJob, ReviewedArchive, ToolbarPreviews } from './library-graph.js';

const workerUrl = new URL(
  import.meta.url.endsWith('.ts') ? './library-graph.ts' : './library-graph.js',
  import.meta.url,
);
type Result<J extends LibraryJob> = J extends { kind: 'toolbars' } ? ToolbarPreviews : J extends { kind: 'index' }
  ? FigLibraryMaster[]
  : J extends { kind: 'review' }
    ? ReviewedArchive
    : J extends { kind: 'focus' }
      ? Uint8Array
      : FigLibraryPreview;
const failed = (message: string, status = 422) =>
  Object.assign(Error(message), { status, code: status === 409 ? 'CONFLICT' : 'BAD_REQUEST' });
let queued = 0;
let tail = Promise.resolve();

export async function runLibraryJob<J extends LibraryJob>(bytes: Buffer, job: J): Promise<Result<J>> {
  if (queued >= 8) throw failed('正在核对其他组件库文件，请稍后重试。', 429);
  queued++;
  const current = tail
    .then(
      () =>
        new Promise<Result<J>>((resolve, reject) => {
          const worker = new Worker(workerUrl, {
            workerData: { task: 'fig-library', bytes, job },
            execArgv: [],
            resourceLimits: { maxOldGenerationSizeMb: 640 },
          });
          const timeout = setTimeout(() => {
            void worker.terminate();
            reject(failed('组件库解析超时。'));
          }, 45000);
          worker.once('message', ({ value, error, status }) => {
            clearTimeout(timeout);
            void worker.terminate();
            if (error) reject(failed(error, status));
            else resolve(job.kind === 'review' ? { ...value, bytes: Buffer.from(value.bytes) } : value);
          });
          worker.once('error', () => reject(failed('组件库解析失败。')));
          worker.once('exit', () => {
            clearTimeout(timeout);
            reject(failed('组件库解析中断。'));
          });
        }),
    )
    .finally(() => {
      queued--;
    });
  tail = current.then(
    () => {},
    () => {},
  );
  return current;
}
