# 测试效率与确定性

本文记录当前测试实现与评审应遵守的效率规则。目标是在不降低隔离性、
覆盖强度和诊断质量的前提下，减少无意义的真实等待、重复初始化与重试。

## 当前策略

- 当前不以统一耗时分档或 guard 拒绝测试变更。
- 优先修复有重复 CI 证据的异常用例，再用收敛后的数据建立耗时基线。
- 测试超时是失败预算，不是测试预期需要消耗的时长。
- CI retry 只用于保留诊断机会；首次失败、重试通过仍视为待修复信号。
- 优化不得通过共享可变运行时、串行化用例或削弱断言来换取速度。
- 覆盖放在能证明行为的最窄测试层；只有跨层连接本身是独立合同且没有其他
  用例见证时，才保留昂贵的浏览器到 daemon 全链路。

## 等待业务完成信号

测试必须等待后续动作真正依赖的完成信号，不能把中间 UI 状态当作持久化
完成。

例如，上传后立即 reload、切换项目或访问深链接时：

1. 在触发上传前注册对应的 response waiter。
2. 精确匹配请求方法和业务路径。
3. 断言响应成功。
4. 再验证 UI，并执行 reload 或导航。

```ts
const uploaded = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return response.request().method() === 'POST'
    && url.pathname.endsWith('/upload');
});

await input.setInputFiles(file);
expect((await uploaded).ok()).toBe(true);
await page.reload();
```

仅等待标签、按钮、toast 或乐观列表项出现是不充分的，除非该状态本身就是
用例的最终业务结果，且后续步骤不依赖服务端持久化。

## 时钟驱动逻辑

polling、retry、backoff、debounce、throttle、TTL 和自动关闭等逻辑默认使用
虚拟时钟测试。

- 在定时器被创建前调用 `vi.useFakeTimers()`。
- 通过 React `act` 推进时钟并等待异步回调完成。
- 同时断言边界两侧，例如 `2999ms` 尚未执行、再推进 `1ms` 后执行。
- 在 `afterEach` 中恢复真实时钟，避免污染同文件的其他用例。
- 不用扩大 test timeout 代替虚拟时钟。

```ts
vi.useFakeTimers();

await act(async () => {
  await vi.advanceTimersByTimeAsync(2_999);
});
expect(retry).not.toHaveBeenCalled();

await act(async () => {
  await vi.advanceTimersByTimeAsync(1);
});
expect(retry).toHaveBeenCalledTimes(1);
```

虚拟时钟必须保持被测并发语义。若一个用例专门验证浏览器事件循环、React
提交和未决 I/O 之间的交错，而 fake timer 会把这些阶段合并进同一个
`act`，应保留真实时钟并在代码旁说明该等待保护的语义。

## 真实等待

不要使用 `setTimeout` 或固定 sleep 等待普通异步状态“应该已经完成”。
优先选择：

- 等待网络 response、SSE 终止事件或进程退出；
- 等待可观察的持久化数据；
- 等待明确的 UI actionability 或稳定状态；
- 控制并解决 deferred promise；
- 推进虚拟时钟。

确实需要真实时间时，等待必须对应无法由测试控制的运行时边界，并使用仓库
已有的超时常量。评审时应能从用例名称、断言或邻近注释看出该真实等待保护
的具体行为。

### 测试自己启动的子进程

测试直接启动的 `od` CLI、fake agent CLI 和辅助脚本，其超时同样是失败预算：

- daemon 测试用 `apps/daemon/tests/helpers/subprocess.ts`：`runOdCli` /
  `runSubprocess` 传本地预算 `localBudgetMs`，`CI=true` 时自动 ×2 且不低于
  30 s（与 `e2e/lib/timeouts.ts` 的 ×2 一致），并且不超过当前测试剩余的
  时间（留 2 s），保证先报的是子进程自己的诊断，而不是 Vitest 的
  “Test timed out”。
- 子进程无法启动或超出预算时一定抛 `SubprocessFailure`，消息包含原因
  （start / timeout）、耗时、预算（及 CI 预算说明）和 stdout/stderr 尾部；
  正常退出（任何退出码）照常返回，断言非零退出码时把
  `describeSubprocess(outcome)` 作为断言消息。不要把超时折算成“退出码 1”。
- daemon 作为 Run 子进程启动的 fake agent 不能 import 该模块，在脚本里嵌入
  `FAKE_AGENT_FIXTURE_JS`：用 `__odFixture.runHostCli` 调用继承来的 `od`，
  失败时以 `FIXTURE_FAILURE=<json>=FIXTURE_FAILURE` 文本帧报告
  start / timeout / signal / exit / protocol，测试侧用 `fixtureFailureIn` 读回。
- e2e 用 `e2e/lib/subprocess.ts`，预算取 `@/timeouts` 的 `T`。子进程要访问
  运行在测试进程内的服务（fake GitLab、fake hub、进程内 daemon）时必须用异步的
  `runAsync`：同步 spawn 会阻塞事件循环，服务永远无法应答，只会超时。
- 按测试剩余时间封顶只在用例体内生效：`beforeAll`/`beforeEach` 中没有当前
  测试，不封顶（也不参考 hook 超时）；`test.concurrent` 下“当前测试”不明确，
  不要在并发用例里依赖封顶。
- 子进程成功时的耗时目前不记录；预算是失败上限，不是性能门禁。

## 隔离与生命周期



- 每个用例独立建立自己依赖的项目、配置、mock 和运行状态。
- 不依赖同文件前序用例或同 worker 前序文件遗留的数据。
- 只有验证首页、项目创建表单或创建后的路由行为时，才通过对应 UI 建立项目。
  其他浏览器用例应先注入首屏所需配置，通过 API 建立独立项目，再直达目标
  路由，避免把无关的首页渲染、modal 交互和 reload 纳入每条测试链路。
- 不为了摊薄启动成本共享可变 daemon、浏览器上下文或数据目录。
- 不用 serial group 隐藏竞争条件。
- 嵌套资源按后创建、先关闭的顺序释放：page、browser context 和 browser
  必须在提供它们所连接服务的 runtime、server 或临时目录之前关闭。优先使用
  资源原生的异步释放协议或局部 `try/finally`，不要把消费方清理推迟到外层
  `afterEach`。
- 只有在生命周期成本已经被证明为主要瓶颈，且隔离模型仍然明确时，才调整
  harness 的预热或复用策略。

### 未捕获异常守卫（`apps/daemon`）

Vitest 对测试进程里的未捕获异常和未处理的 Promise 拒绝只报告为
“Unhandled Error”，用例本身仍然算通过。daemon 的定时器、微任务或停机后仍在
运行的后台工作抛出的错误，因此可以长期无人察觉。

`apps/daemon/tests/setup.ts` 为每个测试文件安装守卫
（`tests/helpers/process-error-guard.ts`）：文件运行期间进程上出现的任何
`uncaughtException` / `unhandledRejection` 都会在该文件的 `afterAll` 里
变成失败，并打印每一个栈。守卫在文件结束后会额外等待一个很短的窗口，让迟到
的微任务和定时器有机会暴露出来。

- 守卫报红时，修抛错的源头：通常是停机后仍在运行的后台工作、在资源就绪前
  触发的定时器，或对不存在的对象调用的回调。不要用 `?.`、空 `catch` 或
  调大等待时间把它压下去。
- 只有“测试对象本身就是进程级致命错误处理”的文件可以豁免，例如故意制造
  未捕获异常、断言处理器行为的用例。在文件顶层调用一次：

  ```ts
  import { declareUncaughtExceptionsExpected } from './helpers/process-error-guard.js';

  declareUncaughtExceptionsExpected();
  ```

  豁免的文件里守卫根本不会挂监听器，所以不会改变该文件断言的监听器数量或
  分发顺序。豁免必须附一行注释说明为什么这个文件预期出现未捕获异常。

## 优化顺序

处理慢测试时按以下顺序判断：

1. 消除固定 sleep 和真实业务计时。
2. 删除已经由更窄测试层分别见证的重复全链路覆盖。
3. 用精确完成信号替换轮询式等待。
4. 减少重复 render、启动和 fixture 构造，但保持用例隔离。
5. 收紧过宽的查询、事件和断言范围。
6. 确认单文件仍是关键路径后，再考虑拆文件或调整 shard。
7. 只有生命周期本身占主导时，才评估 harness 级改动。

大文件名、用例数量或文件总耗时只能用于定位，不能单独证明拆分有收益。
文件拆分如果没有减少执行工作量，通常只会改变调度形状。

## 验证要求

优化后的测试至少满足：

- 聚焦用例重复运行通过；
- 所在测试文件完整通过；
- 相关 package typecheck 通过；
- `pnpm guard` 与根级 `pnpm typecheck` 通过；
- UI 竞态修复在对应 merge lane 的运行模型下验证；
- 记录优化前后的可比测试体耗时，区分测试体、文件和 CI job wall time。

任何 retry-only pass、首次失败或明显偏离基线的耗时都需要解释，不能只报告
最终绿色状态。
