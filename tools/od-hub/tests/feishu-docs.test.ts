import { afterEach, describe, expect, it } from 'vitest';

import { parseHubConfig } from '../src/server/config.js';
import { blocksToMarkdown, fingerprint, markdownToBlocks, type FeishuBlock } from '../src/server/feishu-doc-markdown.js';
import type { Schedule } from '../src/server/feishu-onboard.js';
import { createHubServer, type HubServer } from '../src/server/http.js';
import { SqliteHubStore } from '../src/server/sqlite-store.js';
import type { HubStore } from '../src/server/store.js';
import { createTokenCipher } from '../src/server/token-cipher.js';
import { FakeFeishu } from './helpers/fake-feishu.js';

/**
 * specs/current/feishu-requirements.md §5–6, §9 — the converters (pure) and
 * the hub document service over HTTP against a fake Feishu. No real Feishu.
 */

// ---------------------------------------------------------------------------------------
// Converters
// ---------------------------------------------------------------------------------------

const run = (content: string, style?: Record<string, unknown>) => ({ text_run: { content, ...(style ? { text_element_style: style } : {}) } });
const t = (block_id: string, block_type: number, key: string, elements: unknown[], extra: Record<string, unknown> = {}): FeishuBlock => ({ block_id, block_type, [key]: { elements, ...extra } });

/** Every block type that must survive a Markdown round trip exactly. */
function exactFixture(): FeishuBlock[] {
  const blocks: FeishuBlock[] = [
    { block_id: 'doc', block_type: 1, page: { elements: [run('T')] }, children: ['h1', 'p', 'ul', 'ol1', 'ol2', 'td1', 'td2', 'code', 'qc', 'call', 'div', 'tbl', 'h2', 'q'] },
    t('h1', 3, 'heading1', [run('背景与目标')]),
    t('p', 2, 'text', [run('Plain '), run('bold', { bold: true }), run(' and '), run('italic', { italic: true }), run(' '), run('struck', { strikethrough: true }), run(' '), run('code()', { inline_code: true }), run(' '), run('under', { underline: true }), run(' see '), run('the doc', { link: { url: encodeURIComponent('https://example.com/a?b=1') } }), run(' by '), { mention_user: { user_id: 'ou_x' } }, run(' with '), { equation: { content: 'a+b' } }, run(' and *stars* [brackets]')]),
    { ...t('ul', 12, 'bullet', [run('outer')]), children: ['ul2'] },
    t('ul2', 12, 'bullet', [run('inner')]),
    t('ol1', 13, 'ordered', [run('first')]),
    t('ol2', 13, 'ordered', [run('second')]),
    t('td1', 17, 'todo', [run('done item')], { style: { done: true } }),
    t('td2', 17, 'todo', [run('open item')], { style: { done: false } }),
    t('code', 14, 'code', [run('minReplicas: 1\nmaxReplicas: 10')], { style: { language: 67 } }),
    { block_id: 'qc', block_type: 34, quote_container: {}, children: ['qct'] },
    t('qct', 2, 'text', [run('quoted line')]),
    { block_id: 'call', block_type: 19, callout: { emoji_id: 'bulb', background_color: 5 }, children: ['callt'] },
    t('callt', 2, 'text', [run('callout body')]),
    { block_id: 'div', block_type: 22, divider: {} },
    { block_id: 'tbl', block_type: 31, table: { property: { row_size: 2, column_size: 2, merge_info: [] }, cells: ['c1', 'c2', 'c3', 'c4'] }, children: ['c1', 'c2', 'c3', 'c4'] },
    ...['c1', 'c2', 'c3', 'c4'].map((id, i) => ({ block_id: id, block_type: 32, table_cell: {}, children: [`${id}t`] }) as FeishuBlock),
    t('c1t', 2, 'text', [run('指标')]),
    t('c2t', 2, 'text', [run('阈值 | 说明')]),
    t('c3t', 2, 'text', [run('CPU')]),
    t('c4t', 2, 'text', [run('70%', { bold: true })]),
    t('h2', 4, 'heading2', [run('验收标准')]),
    t('q', 15, 'quote', [run('single quote block')]),
  ];
  return blocks;
}

describe('feishu doc converters', () => {
  it('renders every supported block type and round-trips it through Markdown without loss', () => {
    const md = blocksToMarkdown(exactFixture(), 'doc');
    expect(md).toContain('# 背景与目标');
    expect(md).toContain('**bold**');
    expect(md).toContain('*italic*');
    expect(md).toContain('~~struck~~');
    expect(md).toContain('`code()`');
    expect(md).toContain('<u>under</u>');
    expect(md).toContain('[the doc](https://example.com/a?b=1)');
    expect(md).toContain('[@用户](feishu-user:ou_x)');
    expect(md).toContain('$a+b$');
    expect(md).toContain('\\*stars\\* \\[brackets\\]');
    expect(md).toContain('- outer\n  - inner');
    expect(md).toContain('1. first\n\n2. second');
    expect(md).toContain('- [x] done item');
    expect(md).toContain('- [ ] open item');
    expect(md).toContain('```yaml\nminReplicas: 1\nmaxReplicas: 10\n```');
    expect(md).toContain('> quoted line');
    expect(md).toContain('> [!callout] bulb\n> callout body');
    expect(md).toContain('| 指标 | 阈值 \\| 说明 |\n| --- | --- |\n| CPU | **70%** |');
    expect(md).toContain('## 验收标准');

    const converted = markdownToBlocks(md);
    const again = blocksToMarkdown(converted.blocks);
    expect(again).toBe(md);
    expect(fingerprint(again)).toBe(fingerprint(md));
    const table = converted.blocks.find((b) => b.block_type === 31)!;
    expect(table.table).toMatchObject({ property: { row_size: 2, column_size: 2 } });
    expect(converted.blocks.find((b) => b.block_type === 14)).toMatchObject({ code: { style: { language: 67 } } });
  });

  it('degrades unknown or uncreatable blocks to visible placeholders, never silently', () => {
    const blocks: FeishuBlock[] = [
      { block_id: 'doc', block_type: 1, page: {}, children: ['bt', 'img', 'grid', 'weird', 'md'] },
      { block_id: 'bt', block_type: 18, bitable: { token: 'x' } },
      { block_id: 'img', block_type: 27, image: { token: 'imgtok' } },
      { block_id: 'grid', block_type: 24, grid: {}, children: ['col'] },
      { block_id: 'col', block_type: 25, grid_column: {}, children: ['colt'] },
      t('colt', 2, 'text', [run('inside a column')]),
      { block_id: 'weird', block_type: 999 },
      t('md', 2, 'text', [{ mention_doc: { token: 'dox', obj_type: 22, url: encodeURIComponent('https://x.feishu.cn/docx/dox'), title: 'Spec' } }, { reminder: { create_user_id: 'u' } }]),
    ];
    const md = blocksToMarkdown(blocks, 'doc');
    expect(md).toContain('> 「飞书内容：多维表格 未转换」');
    expect(md).toContain('![image](feishu-image:imgtok)');
    expect(md).toContain('inside a column');
    expect(md).toContain('> 「飞书内容：块类型 999 未转换」');
    expect(md).toContain('[Spec](https://x.feishu.cn/docx/dox)');
    expect(md).toContain('「飞书内容：reminder 未转换」');
    // Writing it back keeps every visible piece (images become links).
    const back = blocksToMarkdown(markdownToBlocks(md).blocks);
    for (const piece of ['> 「飞书内容：多维表格 未转换」', 'feishu-image:imgtok', 'inside a column', '> 「飞书内容：块类型 999 未转换」', '[Spec](https://x.feishu.cn/docx/dox)', '「飞书内容：reminder 未转换」']) expect(back).toContain(piece);
    // Stable from the second pass on: fingerprints do not drift on re-reads.
    expect(blocksToMarkdown(markdownToBlocks(back).blocks)).toBe(back);
  });
});

// ---------------------------------------------------------------------------------------
// Document service over HTTP
// ---------------------------------------------------------------------------------------

const ALICE_KEY = 'odc_docs_alice';
const BOB_KEY = 'odc_docs_bob';
const CAROL_KEY = 'odc_docs_carol';
const ALICE_RUNTIME_KEY = 'odr_docs_alice';
const APP_SECRET = 'app-secret-NEVER-ON-THE-WIRE';

class ManualScheduler {
  queue: Array<{ fn: () => Promise<void>; cancelled: boolean }> = [];
  readonly schedule: Schedule = (fn) => {
    const entry = { fn, cancelled: false };
    this.queue.push(entry);
    return () => { entry.cancelled = true; };
  };

  async tick(): Promise<void> {
    const entry = this.queue.find((e) => !e.cancelled);
    if (!entry) throw new Error('nothing scheduled');
    this.queue.splice(this.queue.indexOf(entry), 1);
    await entry.fn();
  }
}

interface Fixture {
  hub: HubServer;
  store: HubStore;
  fake: FakeFeishu;
  sched: ManualScheduler;
  call: (method: string, path: string, key: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  logs: string[];
  bodies: string[];
  sleeps: number[];
  op: (op: string, body: unknown, key?: string) => Promise<{ status: number; body: Record<string, unknown> }>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup(options: { allow?: Array<[string, string | null]>; env?: Record<string, string> } = {}): Promise<Fixture> {
  const clock = { ms: Date.parse('2026-11-19T00:00:00.000Z') };
  const now = () => new Date(clock.ms);
  const fake = new FakeFeishu();
  await fake.start();
  const store: HubStore = new SqliteHubStore(':memory:', { now });
  for (const [id, key, n] of [['u1', ALICE_KEY, 1], ['u2', BOB_KEY, 2], ['u3', CAROL_KEY, 3]] as const) {
    await store.createUser({ id, email: `${id}@example.test`, name: id, gitlabId: n });
    await store.issueApiKey({ userId: id, kind: 'control', secret: key });
  }
  await store.issueApiKey({ userId: 'u1', kind: 'runtime', secret: ALICE_RUNTIME_KEY });
  const sched = new ManualScheduler();
  const logs: string[] = [];
  const sleeps: number[] = [];
  const hub = createHubServer({
    store,
    config: parseHubConfig({ FEISHU_ACCOUNTS_URL: fake.url, FEISHU_OPEN_URL: fake.url, HUB_ADMIN_USERS: 'u1', ...options.env }),
    cipher: createTokenCipher(Buffer.alloc(32, 9)),
    now,
    log: (l) => logs.push(l),
    feishuSchedule: sched.schedule,
    // The hub's budget and backoff wait on this; time advances only when the hub sleeps.
    feishuSleep: async (ms) => {
      sleeps.push(ms);
      clock.ms += ms;
    },
  });
  const { url } = await hub.listen(0);
  cleanups.push(async () => {
    await hub.close();
    await fake.close();
  });
  const bodies: string[] = [];
  const call = async (method: string, path: string, key: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    bodies.push(text);
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };
  // Alice and Bob: linked and authorized as themselves. Carol: not linked.
  for (const [userId, key, person] of [['u1', ALICE_KEY, { openId: 'ou_alice', unionId: 'on_alice', name: 'Alice' }], ['u2', BOB_KEY, { openId: 'ou_bob', unionId: 'on_bob', name: 'Bob' }]] as const) {
    expect(await hub.feishu.completeOnboard(userId, { clientId: `cli_${userId}`, clientSecret: APP_SECRET, openId: person.openId, tenantBrand: 'feishu' })).toBe('ok');
    fake.scanner = person;
    fake.deviceAnswers = [{ body: { access_token: 'ISSUE' } }];
    expect((await call('POST', '/api/v1/me/feishu/authorize', key)).status).toBe(200);
    await sched.tick();
  }
  // Spec §3a: writes need an allow-list entry. Most tests allow the test space and personal libraries.
  const links = (store as unknown as { feishuLinks: { addFeishuWriteAllow(e: unknown): Promise<void> } }).feishuLinks;
  for (const [spaceId, parentNodeToken] of options.allow ?? [['space_1', null], ['my_library', null]]) {
    await links.addFeishuWriteAllow({ spaceId, parentNodeToken, addedBy: 'u1', addedAt: '2026-11-20T00:00:00.000Z' });
  }
  const op = (name: string, body: unknown, key = ALICE_KEY) => call('POST', `/api/v1/me/feishu/docs/${name}`, key, body);
  return { hub, store, fake, sched, call, logs, bodies, sleeps, op };
}

async function assertNoSecrets(fx: Fixture): Promise<void> {
  const audit = JSON.stringify(await fx.store.listAudit());
  const haystack = [...fx.bodies, ...fx.logs, audit].join('\n');
  for (const needle of [APP_SECRET, 'ACCESS-SECRET', 'REFRESH-SECRET', 'DEVICE-SECRET', 'TENANT-SECRET']) expect(haystack).not.toContain(needle);
  // Tokens travel only in the Authorization header, never in a URL.
  expect(fx.fake.requests.map((r) => r.path).join('\n')).not.toMatch(/SECRET/);
}

const V1 = `需求由对话整理。

# 背景

平台需要按负载自动扩缩容。

# 功能点

- 支持 CPU 阈值
- 支持最小 / 最大副本数

# 指标

| 指标 | 阈值 |
| --- | --- |
| CPU | 70% |

# 配置

\`\`\`yaml
minReplicas: 1
\`\`\`

# 旧章节

这一节以后会被删除。

# 人写的章节

稍后有人改这一节。
`;

function headings(fx: Fixture, docToken: string): Array<{ id: string; text: string }> {
  const doc = fx.fake.docs.get(docToken)!;
  return fx.fake.topIds(doc).map((id) => doc.blocks.get(id)!).filter((b) => b.block_type >= 3 && b.block_type <= 11).map((b) => ({ id: b.block_id, text: ((b.heading1 as { elements: Array<{ text_run: { content: string } }> }).elements[0]!.text_run.content) }));
}

/** Re-authorize Bob with only the read/write document scopes; returns a doc he owns. */
async function setupPartialScopes(fx: Fixture): Promise<string> {
  fx.fake.scopeOverride = 'offline_access docx:document:readonly docx:document:write_only wiki:node:create wiki:node:read';
  fx.fake.scanner = { openId: 'ou_bob', unionId: 'on_bob', name: 'Bob' };
  fx.fake.deviceAnswers = [{ body: { access_token: 'ISSUE' } }];
  const started = await fx.call('POST', '/api/v1/me/feishu/authorize', BOB_KEY);
  expect(started.status).toBe(200);
  await fx.sched.tick();
  fx.fake.scopeOverride = null;
  return fx.fake.seedDoc('ou_bob', 'Bob doc').token;
}

describe('feishu document service', () => {
  it('creates a doc, writes sections, owns the status callout, and keeps human edits on the next write', async () => {
    const fx = await setup();
    const spaces = await fx.op('spaces', {});
    expect((spaces.body.items as Array<{ spaceId: string }>).map((s) => s.spaceId)).toEqual(['my_library', 'space_1']);

    const created = await fx.op('create', { spaceId: 'my_library', title: '需求：扩缩容策略' });
    expect(created.status).toBe(200);
    const doc = created.body as { docToken: string; nodeToken: string; url: string };
    expect(doc.url).toMatch(/^https:\/\/example\.feishu\.cn\/docx\//);

    const first = await fx.op('write', { doc: doc.nodeToken, markdown: V1, writeId: 'w1' });
    expect(first.status).toBe(200);
    const r1 = first.body as { sections: Array<{ key: string; fp: string; heading: string }>; outcomes: Array<{ action: string; heading: string }>; conflicts: unknown[]; partial: boolean; warnings: string[] };
    expect(r1.partial).toBe(false);
    expect(r1.conflicts).toEqual([]);
    expect(r1.outcomes.every((o) => o.action === 'inserted')).toBe(true);
    expect(r1.sections).toHaveLength(7); // preamble + 6 headings
    const baseOf = async (key: string) => (await (fx.store as unknown as { feishuLinks: { getFeishuDocState(t: string): Promise<{ sections: Record<string, { fp: string }> } | null> } }).feishuLinks.getFeishuDocState(doc.docToken))?.sections[key];
    expect(Object.keys((await (fx.store as unknown as { feishuLinks: { getFeishuDocState(t: string): Promise<{ sections: Record<string, unknown> } | null> } }).feishuLinks.getFeishuDocState(doc.docToken))!.sections)).toHaveLength(7);
    expect(r1.warnings).toEqual([]);

    const read1 = await fx.op('read', { doc: doc.docToken });
    expect(read1.body.markdown).toContain('| CPU | 70% |');
    expect(read1.body.markdown).toContain('```yaml\nminReplicas: 1\n```');

    // System status callout at the top; reads skip it.
    const status = await fx.op('status', { doc: doc.docToken, state: 'draft', confirmUrl: 'http://design-loom.example/requirements/confirm?project=p1&req=r1' });
    expect(status.status).toBe(200);
    const statusBlockId = status.body.statusBlockId as string;
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    expect(fx.fake.topIds(fdoc)[0]).toBe(statusBlockId);
    const read2 = await fx.op('read', { doc: doc.docToken });
    expect(read2.body.statusBlockId).toBe(statusBlockId);
    expect(read2.body.markdown).toBe(read1.body.markdown);
    // Updating it replaces its lines in place (same block).
    expect((await fx.op('status', { doc: doc.docToken, state: 'confirmed', version: 1 })).body.statusBlockId).toBe(statusBlockId);
    const calloutText = JSON.stringify(fx.fake.topIds(fdoc).slice(0, 1).flatMap((id) => (fdoc.blocks.get(id)!.children ?? []).map((c) => fdoc.blocks.get(c))));
    expect(calloutText).toContain('已确认 v1');
    expect(calloutText).not.toContain('confirm%3Fproject');

    // A human edits "功能点" and "人写的章节".
    const before = headings(fx, doc.docToken);
    const byText = (text: string) => before.find((h) => h.text === text)!.id;
    const bodyOf = (headingId: string) => fx.fake.topIds(fdoc)[fx.fake.topIds(fdoc).indexOf(headingId) + 1]!;
    fx.fake.humanEdit(fdoc, bodyOf(byText('功能点')), '人改过：支持 GPU 阈值');
    fx.fake.humanEdit(fdoc, bodyOf(byText('人写的章节')), '这是人写的内容');
    const metricsIds = (() => {
      const top = fx.fake.topIds(fdoc);
      const i = top.indexOf(byText('指标'));
      return top.slice(i, i + 2);
    })();

    // The agent: changes 背景, changes 功能点 (conflict), leaves 指标/配置, drops 旧章节 and 人写的章节, adds 风险.
    const V2 = V1
      .replace('平台需要按负载自动扩缩容。', '平台需要按 CPU 与 GPU 负载自动扩缩容。')
      .replace('- 支持最小 / 最大副本数', '- 支持最小 / 最大副本数（默认 1–10）')
      .replace(/# 旧章节[\s\S]*$/, '# 风险\n\n冷启动慢。\n');
    const second = await fx.op('write', { doc: doc.docToken, markdown: V2, writeId: 'w2' });
    expect(second.status).toBe(200);
    const r2 = second.body as typeof r1 & { conflicts: Array<{ heading: string; agentMarkdown: string; docMarkdown: string }> };
    const action = (heading: string) => r2.outcomes.find((o) => o.heading === heading)?.action;
    expect(action('背景')).toBe('replaced');
    expect(action('功能点')).toBe('conflict');
    expect(action('指标')).toBe('unchanged');
    expect(action('配置')).toBe('unchanged');
    expect(action('旧章节')).toBe('deleted');
    expect(action('人写的章节')).toBe('kept');
    expect(action('风险')).toBe('inserted');
    expect(r2.conflicts).toHaveLength(1);
    expect(r2.conflicts[0]!.agentMarkdown).toContain('默认 1–10');
    expect(r2.conflicts[0]!.docMarkdown).toContain('人改过');

    const after = headings(fx, doc.docToken);
    expect(after.map((h) => h.text)).toEqual(['背景', '功能点', '指标', '配置', '风险', '人写的章节']);
    // Heading ids anchor references: kept across replace; untouched sections keep every block id.
    expect(after.find((h) => h.text === '背景')!.id).toBe(byText('背景'));
    const top = fx.fake.topIds(fdoc);
    expect(top.slice(top.indexOf(metricsIds[0]!), top.indexOf(metricsIds[0]!) + 2)).toEqual(metricsIds);
    expect(top[0]).toBe(statusBlockId);
    const read3 = (await fx.op('read', { doc: doc.docToken })).body.markdown as string;
    expect(read3).toContain('人改过：支持 GPU 阈值');
    expect(read3).not.toContain('默认 1–10');
    expect(read3).toContain('这是人写的内容');
    expect(read3).toContain('按 CPU 与 GPU 负载');
    // The conflicted section keeps its old base, so the conflict is reported again until resolved.
    const featureBase = await baseOf(byText('功能点'));
    expect(featureBase?.fp).toBe(r1.sections.find((x) => x.key === byText('功能点'))!.fp);
    const third = (await fx.op('write', { doc: doc.docToken, markdown: V2, writeId: 'w3' })).body as typeof r2;
    expect(third.outcomes.filter((o) => o.action !== 'unchanged').map((o) => `${o.heading}:${o.action}`).sort()).toEqual(['人写的章节:kept', '功能点:conflict']);
    await assertNoSecrets(fx);
  });

  it('a write interrupted by an outage reports partial and converges when retried', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    expect((await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n\n# B\n\nb\n\n# C\n\nc\n' })).status).toBe(200);
    const md = '# A\n\na2\n\n# B\n\nb2\n\n# C\n\nc2\n';
    // Bottom-up, insert before delete: C's insert (1) and delete (2) land, B's insert (3) lands, B's delete (4) fails three times.
    fx.fake.mutations = 0;
    fx.fake.failMutations = { at: 4, count: 3 };
    const partial = (await fx.op('write', { doc: doc.docToken, markdown: md, writeId: 'retry' })).body as { partial: boolean; error: string; warnings: string[]; outcomes: Array<{ heading: string; action: string }> };
    fx.fake.failMutations = null;
    expect(partial.partial).toBe(true);
    expect(partial.error).toBe('feishu_unavailable');
    expect(fx.sleeps.length).toBeGreaterThan(0);
    // Nothing lost: B holds its old body followed by the new one.
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('# A\n\na\n\n# B\n\nb\n\nb2\n\n# C\n\nc2');
    const retried = (await fx.op('write', { doc: doc.docToken, markdown: md, writeId: 'retry' })).body as typeof partial;
    expect(retried.partial).toBe(false);
    expect(retried.warnings.some((w) => w.startsWith('resumed:'))).toBe(true);
    expect(retried.outcomes.some((o) => o.action === 'unchanged')).toBe(true);
    expect(retried.outcomes.every((o) => o.action === 'unchanged' || o.action === 'replaced')).toBe(true);
    const final = (await fx.op('read', { doc: doc.docToken })).body.markdown as string;
    expect(final).toBe('# A\n\na2\n\n# B\n\nb2\n\n# C\n\nc2');
  });

  it('retries 429 with backoff, then answers a typed rate limit', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    fx.fake.docFailures = [{ status: 429, body: { code: 99991400 } }, { status: 200, body: { code: 99991400 } }];
    expect((await fx.op('meta', { doc: doc.docToken })).status).toBe(200);
    fx.fake.docFailures = [{ status: 429, body: { code: 99991400 } }, { status: 429, body: { code: 99991400 } }, { status: 429, body: { code: 99991400 } }];
    const limited = await fx.op('meta', { doc: doc.docToken });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: 'feishu_rate_limited', retryAfterSec: 8 });
  });

  it('comments, snapshot child node, children, and the local converter fallback', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: '需求 X' })).body as { docToken: string; nodeToken: string };
    fx.fake.convertRefused = true;
    const w = (await fx.op('write', { doc: doc.docToken, markdown: '# 目标\n\n做一件事。\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n' })).body as { warnings: string[] };
    expect(w.warnings).toEqual(['convert_refused_used_local:feishu_doc_forbidden']);
    fx.fake.convertRefused = false;
    expect((await fx.op('status', { doc: doc.docToken, state: 'draft', confirmUrl: 'http://x.example/c' })).status).toBe(200);

    const c = (await fx.op('comment-create', { doc: doc.docToken, text: '阈值是否需要按服务单独配置？' })).body as { commentId: string };
    expect((await fx.op('comment-reply', { doc: doc.docToken, commentId: c.commentId, text: '需要' })).status).toBe(200);
    const listed = (await fx.op('comments', { doc: doc.docToken })).body.items as Array<{ commentId: string; replies: Array<{ text: string }> }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]!.replies.map((r) => r.text)).toEqual(['阈值是否需要按服务单独配置？', '需要']);
    expect((await fx.op('comment-resolve', { doc: doc.docToken, commentId: c.commentId })).body).toEqual({ solved: true });
    expect((await fx.op('comments', { doc: doc.docToken })).body.items).toEqual([]);
    expect(((await fx.op('comments', { doc: doc.docToken, includeSolved: true })).body.items as unknown[]).length).toBe(1);

    const snap = await fx.op('snapshot', { doc: doc.nodeToken, title: 'v1 已确认 · 2026-11-19', lockedLine: '此版本已锁定 · v1' });
    expect(snap.status).toBe(200);
    const child = snap.body.node as { docToken: string; nodeToken: string };
    const childMd = (await fx.op('read', { doc: child.docToken })).body.markdown as string;
    expect(childMd).toBe('**此版本已锁定 · v1**\n\n# 目标\n\n做一件事。\n\n| a | b |\n| --- | --- |\n| 1 | 2 |');
    const kids = (await fx.op('children', { doc: doc.nodeToken })).body.items as Array<{ nodeToken: string; title: string }>;
    expect(kids.map((k) => k.title)).toEqual(['v1 已确认 · 2026-11-19']);
    expect((await fx.op('meta', { doc: doc.nodeToken })).body).toMatchObject({ hasChild: true });
    await assertNoSecrets(fx);
  });

  it('acts only as the caller: other users, unlinked users, unauthorized users and the runtime key are refused', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'Alice only' })).body as { docToken: string };
    // Bob is authorized, but as himself: Feishu refuses Alice's doc.
    expect(await fx.op('read', { doc: doc.docToken }, BOB_KEY)).toMatchObject({ status: 403, body: { error: 'feishu_doc_forbidden' } });
    expect(await fx.op('read', { doc: doc.docToken }, CAROL_KEY)).toMatchObject({ status: 409, body: { error: 'feishu_not_linked' } });
    expect((await fx.op('read', { doc: doc.docToken }, ALICE_RUNTIME_KEY)).status).toBe(403);
    expect((await fx.op('not-an-op', {})).status).toBe(404);
    expect(await fx.op('read', { doc: '../etc' })).toMatchObject({ status: 400, body: { error: 'feishu_invalid_request' } });
    expect(await fx.op('read', { doc: 'DoxcnMissing000' })).toMatchObject({ status: 404, body: { error: 'feishu_doc_not_found' } });
    // A grant without unrelated scopes still reads; an operation that needs a missing scope says which.
    const partial = await setupPartialScopes(fx);
    expect((await fx.op('read', { doc: partial }, BOB_KEY)).status).toBe(200);
    expect(await fx.op('comment-resolve', { doc: partial, commentId: 'c1' }, BOB_KEY)).toMatchObject({ status: 409, body: { error: 'feishu_needs_auth', reason: 'missing_scope', missing: ['docs:document.comment:update'] } });
    // A linked user without the second scan.
    expect(await fx.hub.feishu.completeOnboard('u3', { clientId: 'cli_u3', clientSecret: APP_SECRET, openId: 'ou_carol', tenantBrand: 'feishu' })).toBe('ok');
    expect(await fx.op('spaces', {}, CAROL_KEY)).toMatchObject({ status: 409, body: { error: 'feishu_needs_auth', reason: 'not_authorized' } });
    await assertNoSecrets(fx);
  });

  it('deletes are pinned to the revision they were planned on: a human insert after the re-read survives', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n\n# B\n\nb1\n\nb2\n\n# C\n\nc\n' });
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    const top = fx.fake.topIds(fdoc);
    const b1 = top[top.indexOf(headings(fx, doc.docToken).find((h) => h.text === 'B')!.id) + 1]!;
    const b2 = top[top.indexOf(b1) + 1]!;
    // After the writer's pinned re-read, before its insert and delete: a human types a paragraph
    // inside B's body and another one at the very top.
    fx.fake.beforeMutation = () => {
      fx.fake.humanInsertAfter(fdoc, b1, '人刚插入的段落');
      fx.fake.humanInsertAfter(fdoc, null, '顶部的人写段落');
    };
    fx.fake.deletes = [];
    const r = (await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n\n# B\n\nb-new\n\n# C\n\nc\n' })).body as { outcomes: Array<{ heading: string; action: string }>; conflicts: unknown[] };
    expect(r.conflicts).toEqual([]);
    expect(r.outcomes.find((o) => o.heading === 'B')?.action).toBe('replaced');
    // Exactly the planned blocks went, by the revision they were read at.
    expect(fx.fake.deletes.map((d) => d.ids)).toEqual([[b1, b2]]);
    expect(fx.fake.deletes.every((d) => d.rev > 0)).toBe(true);
    const md = (await fx.op('read', { doc: doc.docToken })).body.markdown as string;
    expect(md).toBe('顶部的人写段落\n\n# A\n\na\n\n# B\n\n人刚插入的段落\n\nb-new\n\n# C\n\nc');
  });

  it('a human edit inside blocks planned for deletion makes that section a conflict', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n\n# B\n\nb\n\n# C\n\nc\n' });
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    const top = fx.fake.topIds(fdoc);
    const bBody = top[top.indexOf(headings(fx, doc.docToken).find((h) => h.text === 'B')!.id) + 1]!;
    // Sections are applied bottom-up: while C is being written, a human types into B's paragraph.
    fx.fake.beforeMutation = () => fx.fake.humanEdit(fdoc, bBody, 'b，人改了');
    const r = (await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na2\n\n# B\n\nb2\n\n# C\n\nc2\n' })).body as { conflicts: Array<{ heading: string; reason: string }> };
    expect(r.conflicts.map((c) => [c.heading, c.reason])).toEqual([['B', 'moved']]);
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('# A\n\na2\n\n# B\n\nb，人改了\n\n# C\n\nc2');
  });

  it('a heading-level change that stopped between insert and delete is finished on retry, not duplicated', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n' });
    fx.fake.mutations = 0;
    fx.fake.failMutations = { at: 2, count: 3 };
    const partial = (await fx.op('write', { doc: doc.docToken, markdown: '## A\n\na2\n' })).body as { partial: boolean };
    fx.fake.failMutations = null;
    expect(partial.partial).toBe(true);
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('# A\n\na\n\n## A\n\na2');
    const retried = (await fx.op('write', { doc: doc.docToken, markdown: '## A\n\na2\n' })).body as { partial: boolean; warnings: string[] };
    expect(retried.partial).toBe(false);
    expect(retried.warnings.some((w) => w.startsWith('resumed:'))).toBe(true);
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('## A\n\na2');
  });

  it('idempotency tokens follow content, place and revision: re-inserting what a human deleted is not skipped', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    const md = '# A\n\na\n\n# X\n\nx\n';
    await fx.op('write', { doc: doc.docToken, markdown: md, writeId: 'same' });
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    const top = fx.fake.topIds(fdoc);
    const x = headings(fx, doc.docToken).find((h) => h.text === 'X')!.id;
    fx.fake.humanDelete(fdoc, top.slice(top.indexOf(x)));
    const again = (await fx.op('write', { doc: doc.docToken, markdown: md, writeId: 'same' })).body as { outcomes: Array<{ heading: string; action: string }> };
    expect(again.outcomes.find((o) => o.heading === 'X')?.action).toBe('inserted');
    expect(fx.fake.dedupedTokens).toBe(0);
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('# A\n\na\n\n# X\n\nx');
  });

  it('a my_library document moved into a team space is no longer covered by the my_library entry', async () => {
    const fx = await setup({ allow: [['my_library', null]] });
    const doc = (await fx.op('create', { spaceId: 'my_library', title: 'R' })).body as { docToken: string };
    expect((await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n' })).status).toBe(200);
    fx.fake.docs.get(doc.docToken)!.spaceId = 'space_1';
    expect(await fx.op('write', { doc: doc.docToken, markdown: '# A\n\nb\n' })).toMatchObject({ status: 403, body: { reason: 'outside_allowlist' } });
  });

  it('two writes to one document run one after the other, never interleaved', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n\n# B\n\nb\n' });
    const [one, two] = await Promise.all([
      fx.op('write', { doc: doc.docToken, markdown: '# A\n\na1\n\n# B\n\nb1\n' }),
      fx.op('write', { doc: doc.docToken, markdown: '# A\n\na2\n\n# B\n\nb2\n' }),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    // Whichever took the lock second saw the first one's result as its base: no conflicts, no mixture.
    expect([...(one.body.conflicts as unknown[]), ...(two.body.conflicts as unknown[])]).toEqual([]);
    expect(['# A\n\na1\n\n# B\n\nb1', '# A\n\na2\n\n# B\n\nb2']).toContain((await fx.op('read', { doc: doc.docToken })).body.markdown);
  });

  it('a section holding content Markdown cannot carry is never replaced or deleted', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# 原型\n\n说明\n\n# 草图\n\n草图说明\n\n# 其他\n\nx\n' });
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    const hs = headings(fx, doc.docToken);
    // A human pastes an image into 原型 and 草图.
    for (const name of ['原型', '草图']) fx.fake.humanInsertAfter(fdoc, hs.find((h) => h.text === name)!.id, '', 27);
    const read = (await fx.op('read', { doc: doc.docToken })).body.markdown as string;
    expect(read).toContain('![image](feishu-image:img_tok)');
    // The agent echoes the document (placeholders included) and edits nothing: unchanged.
    const echo = (await fx.op('write', { doc: doc.docToken, markdown: read })).body as { outcomes: Array<{ heading: string; action: string }> };
    expect(echo.outcomes.every((o) => o.action === 'unchanged')).toBe(true);
    // Now it edits 原型's text and drops 草图: both are kept, the image survives.
    const edited = read.replace('说明\n', '新的说明\n').replace(/# 草图[\s\S]*?(?=# 其他)/, '');
    const r = (await fx.op('write', { doc: doc.docToken, markdown: edited })).body as { outcomes: Array<{ heading: string; action: string }>; conflicts: Array<{ heading: string; reason: string }> };
    expect(r.conflicts.map((c) => [c.heading, c.reason])).toEqual([['原型', 'lossy']]);
    expect(r.outcomes.find((o) => o.heading === '草图')?.action).toBe('kept');
    expect([...fdoc.blocks.values()].filter((b) => b.block_type === 27)).toHaveLength(2);
  });

  it('only a top callout carrying the marker is the status callout', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n' });
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    // A human callout at the top without the marker, and a marker callout further down.
    const human = fx.fake.humanCallout(fdoc, 0, '人写的提示');
    fx.fake.humanCallout(fdoc, 2, '【Design Loom】假冒的状态');
    const st = (await fx.op('status', { doc: doc.docToken, state: 'draft' })).body as { statusBlockId: string };
    expect(st.statusBlockId).not.toBe(human);
    expect(fx.fake.topIds(fdoc)[0]).toBe(st.statusBlockId);
    expect(fdoc.blocks.has(human)).toBe(true);
    const md = (await fx.op('read', { doc: doc.docToken })).body.markdown as string;
    expect(md).toContain('人写的提示');
    expect(md).toContain('假冒的状态');
  });

  it('a renamed heading does not duplicate its section; duplicate headings keep separate bases', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# 注意\n\n一\n\n# 注意\n\n二\n\n# 目标\n\n旧目标\n' });
    const fdoc = fx.fake.docs.get(doc.docToken)!;
    const state = await (fx.store as unknown as { feishuLinks: { getFeishuDocState(t: string): Promise<{ sections: Record<string, unknown> } | null> } }).feishuLinks.getFeishuDocState(doc.docToken);
    expect(Object.keys(state!.sections)).toHaveLength(3);
    // The agent edits only the second 注意.
    const r = (await fx.op('write', { doc: doc.docToken, markdown: '# 注意\n\n一\n\n# 注意\n\n二改\n\n# 目标\n\n旧目标\n' })).body as { outcomes: Array<{ heading: string; action: string }> };
    expect(r.outcomes.filter((o) => o.action === 'replaced')).toHaveLength(1);
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('# 注意\n\n一\n\n# 注意\n\n二改\n\n# 目标\n\n旧目标');
    // A human renames 目标 → 业务目标; the agent still writes 目标 with a new body.
    fx.fake.humanEdit(fdoc, headings(fx, doc.docToken).find((h) => h.text === '目标')!.id, '业务目标');
    const renamed = (await fx.op('write', { doc: doc.docToken, markdown: '# 注意\n\n一\n\n# 注意\n\n二改\n\n# 目标\n\n新目标\n' })).body as { conflicts: Array<{ heading: string; reason: string }> };
    expect(renamed.conflicts.map((c) => c.reason)).toEqual(['human_edit']);
    expect(headings(fx, doc.docToken).map((h) => h.text)).toEqual(['注意', '注意', '业务目标']);
  });

  it('snapshot is idempotent: a failed copy is finished in the same child node, a done one is returned again', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: '需求 Y' })).body as { docToken: string; nodeToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# 目标\n\n做事。\n' });
    fx.fake.mutations = 0;
    fx.fake.failMutations = { at: 1, count: 3 };
    expect((await fx.op('snapshot', { doc: doc.nodeToken, title: 'v1 已确认' })).status).toBe(503);
    fx.fake.failMutations = null;
    const done = await fx.op('snapshot', { doc: doc.nodeToken, title: 'v1 已确认' });
    expect(done.body).toMatchObject({ reused: false });
    const again = await fx.op('snapshot', { doc: doc.nodeToken, title: 'v1 已确认' });
    expect(again.body).toMatchObject({ reused: true });
    expect((again.body.node as { nodeToken: string }).nodeToken).toBe((done.body.node as { nodeToken: string }).nodeToken);
    const kids = (await fx.op('children', { doc: doc.nodeToken })).body.items as unknown[];
    expect(kids).toHaveLength(1);
    expect((await fx.op('read', { doc: (done.body.node as { docToken: string }).docToken })).body.markdown).toBe('# 目标\n\n做事。');
  });

  it('a token Feishu refuses is never reused: the next call refreshes once and retries', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string };
    // Feishu revokes the current access token (e.g. rotated elsewhere).
    const current = await fx.hub.feishu.userAccessToken('u1');
    fx.fake.userTokens.delete((current as { accessToken: string }).accessToken);
    const before = fx.fake.refreshCalls;
    expect((await fx.op('meta', { doc: doc.docToken })).status).toBe(200);
    expect(fx.fake.refreshCalls).toBe(before + 1);
    expect((await fx.hub.feishu.userAccessToken('u1') as { accessToken: string }).accessToken).not.toBe((current as { accessToken: string }).accessToken);
  });

  it('multi-chunk pinned insert re-pins revision and anchor between chunks', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'Large Doc' })).body as { docToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# 尾节\n\n保留内容\n' });
    const items = Array.from({ length: 505 }, (_, i) => `- item ${i}`).join('\n');
    const beforeReqs = fx.fake.requests.length;
    const res = await fx.op('write', { doc: doc.docToken, markdown: `# 大节\n\n${items}\n\n# 尾节\n\n保留内容\n` });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ partial: false, error: null });
    const descendantReqs = fx.fake.requests.slice(beforeReqs).filter((r) => r.method === 'POST' && r.path.includes('/descendant'));
    expect(descendantReqs.length).toBeGreaterThan(1);
    const revs = descendantReqs.map((r) => Number(new URL(r.path, 'http://x').searchParams.get('document_revision_id')));
    expect(revs[0]).toBeGreaterThan(0);
    expect(revs[1]).toBeGreaterThan(revs[0]!);
    const read = (await fx.op('read', { doc: doc.docToken })).body.markdown as string;
    expect(read).toContain('- item 0');
    expect(read).toContain('- item 504');
    expect(read.indexOf('- item 0')).toBeLessThan(read.indexOf('- item 504'));
    expect(read.indexOf('- item 504')).toBeLessThan(read.indexOf('# 尾节'));
  });
});

/** Requests that change something in Feishu (reads, token, convert and metadata queries excluded). */
function writeRequests(fx: Fixture): string[] {
  return fx.fake.requests
    .filter((r) => r.method === 'PATCH' || r.method === 'DELETE' || (r.method === 'POST' && /\/nodes(\?|$)|\/descendant|\/comments|\/replies|batch_delete/.test(r.path)))
    .map((r) => `${r.method} ${r.path}`);
}

describe('feishu write guards (spec §3a)', () => {
  it('an empty allow-list refuses every write; reads still work', async () => {
    const fx = await setup({ allow: [] });
    const human = fx.fake.seedDoc('ou_alice', '团队已有文档');
    const refusals = await Promise.all([
      fx.op('create', { spaceId: 'space_1', title: 'X' }),
      fx.op('create', { spaceId: 'my_library', title: 'X' }),
      fx.op('write', { doc: human.token, markdown: '# A\n\na\n' }),
      fx.op('update-block', { doc: human.token, blockId: human.token, text: 'x' }),
      fx.op('status', { doc: human.token, state: 'draft' }),
      fx.op('comment-create', { doc: human.token, text: 'x' }),
      fx.op('comment-reply', { doc: human.token, commentId: 'c1', text: 'x' }),
      fx.op('comment-resolve', { doc: human.token, commentId: 'c1' }),
      fx.op('snapshot', { doc: human.nodeToken, title: 'v1' }),
    ]);
    for (const r of refusals) expect(r).toMatchObject({ status: 403, body: { error: 'feishu_write_not_allowed', reason: 'allowlist_empty' } });
    expect(writeRequests(fx)).toEqual([]);
    expect((await fx.op('read', { doc: human.token })).status).toBe(200);
  });

  it('only allow-listed spaces and parent nodes (and what is below them) accept new documents', async () => {
    const parent = 'wikcnALLOWEDPARENT';
    const fx = await setup({ allow: [['space_1', parent]] });
    const allowedParent = fx.fake.seedDoc('ou_alice', '需求目录', 'space_1');
    // Make the allow-listed node token match the seeded node.
    fx.fake.docs.get(allowedParent.token)!.nodeToken = parent;
    const sub = fx.fake.seedDoc('ou_alice', '子目录', 'space_1', parent);
    const elsewhere = fx.fake.seedDoc('ou_alice', '别的目录', 'space_1');
    expect(await fx.op('create', { spaceId: 'space_2', title: 'X' })).toMatchObject({ status: 403, body: { reason: 'outside_allowlist' } });
    expect(await fx.op('create', { spaceId: 'space_1', title: 'X' })).toMatchObject({ status: 403, body: { reason: 'outside_allowlist' } });
    expect(await fx.op('create', { spaceId: 'space_1', parentNodeToken: elsewhere.nodeToken, title: 'X' })).toMatchObject({ status: 403, body: { reason: 'outside_allowlist' } });
    expect(await fx.op('create', { spaceId: 'my_library', title: 'X' })).toMatchObject({ status: 403, body: { reason: 'outside_allowlist' } });
    expect(writeRequests(fx)).toEqual([]);
    expect((await fx.op('create', { spaceId: 'space_1', parentNodeToken: parent, title: 'ok' })).status).toBe(200);
    expect((await fx.op('create', { spaceId: 'space_1', parentNodeToken: sub.nodeToken, title: 'ok below' })).status).toBe(200);
  });

  it('documents this system did not create are never written, even inside the allow-list', async () => {
    const fx = await setup();
    const human = fx.fake.seedDoc('ou_alice', '人建的文档', 'space_1');
    fx.fake.humanInsertAfter(human, null, '人写的内容');
    for (const [name, body] of [
      ['write', { doc: human.token, markdown: '# 覆盖\n\nx\n' }],
      ['update-block', { doc: human.token, blockId: fx.fake.topIds(human)[0], text: 'x' }],
      ['status', { doc: human.token, state: 'draft' }],
      ['comment-create', { doc: human.token, text: 'x' }],
      ['snapshot', { doc: human.nodeToken, title: 'v1' }],
    ] as const) {
      expect(await fx.op(name, body), name).toMatchObject({ status: 403, body: { error: 'feishu_write_not_allowed', reason: 'unregistered_doc' } });
    }
    expect(writeRequests(fx)).toEqual([]);
    expect((await fx.op('read', { doc: human.token })).body.markdown).toBe('人写的内容');
  });

  it('dry run plans every write and sends no write request; the environment can force it', async () => {
    const fx = await setup();
    const doc = (await fx.op('create', { spaceId: 'space_1', title: 'R' })).body as { docToken: string; nodeToken: string };
    await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na\n\n# B\n\nb\n' });
    const before = writeRequests(fx).length;
    const created = await fx.op('create', { spaceId: 'space_1', title: 'R2', dryRun: true });
    expect(created.body).toEqual({ dryRun: true, plan: [{ action: 'create_node', spaceId: 'space_1', parentNodeToken: null, title: 'R2' }] });
    const written = (await fx.op('write', { doc: doc.docToken, markdown: '# A\n\na2\n\n# C\n\nc\n', dryRun: true })).body as { dryRun: boolean; plan: Array<{ action: string; section?: string }>; outcomes: Array<{ heading: string; action: string }> };
    expect(written.dryRun).toBe(true);
    expect(written.plan.map((p) => `${p.action}:${p.section}`).sort()).toEqual(['delete_blocks:A', 'delete_blocks:B', 'insert_blocks:A', 'insert_blocks:C']);
    expect(written.outcomes.map((o) => `${o.heading}:${o.action}`).sort()).toEqual(['A:replaced', 'B:deleted', 'C:inserted']);
    for (const [name, body] of [
      ['status', { doc: doc.docToken, state: 'draft', dryRun: true }],
      ['update-block', { doc: doc.docToken, blockId: fx.fake.topIds(fx.fake.docs.get(doc.docToken)!)[0], text: 'x', dryRun: true }],
      ['comment-create', { doc: doc.docToken, text: 'x', dryRun: true }],
      ['snapshot', { doc: doc.nodeToken, title: 'v1', dryRun: true }],
    ] as const) {
      expect((await fx.op(name, body)).body, name).toMatchObject({ dryRun: true });
    }
    expect(writeRequests(fx).length).toBe(before);
    expect((await fx.op('read', { doc: doc.docToken })).body.markdown).toBe('# A\n\na\n\n# B\n\nb');
    const audit = (await fx.store.listAudit()).filter((r) => r.action === 'feishu_doc_write' && (r.details as { dryRun?: boolean }).dryRun);
    expect(audit.length).toBe(6);
    expect(JSON.stringify(audit)).not.toMatch(/a2|ACCESS-SECRET/);

    const forced = await setup({ env: { FEISHU_WRITE_DRY_RUN: '1' } });
    expect((await forced.op('create', { spaceId: 'space_1', title: 'Z' })).body).toMatchObject({ dryRun: true });
    expect(writeRequests(forced)).toEqual([]);
  });

  it('a project writes only under its own team location; none configured is a typed error', async () => {
    const fx = await setup({ allow: [['space_1', null]] });
    const folder = fx.fake.seedDoc('ou_alice', '需求', 'space_1');
    expect(await fx.op('create', { project: 'p1', req: 'r1', title: 'X' })).toMatchObject({ status: 409, body: { error: 'feishu_project_target_missing' } });
    expect(await fx.call('PUT', '/api/v1/me/feishu/projects/p1/target', ALICE_KEY, { spaceId: 'my_library', parentNodeToken: 'wikcnX' })).toMatchObject({ status: 403, body: { reason: 'personal_library' } });
    expect(await fx.call('PUT', '/api/v1/me/feishu/projects/p1/target', ALICE_KEY, { spaceId: 'space_2', parentNodeToken: folder.nodeToken })).toMatchObject({ status: 400, body: { reason: 'node_not_in_space' } });
    expect(await fx.call('PUT', '/api/v1/me/feishu/projects/p1/target', ALICE_KEY, { spaceId: 'space_1', parentNodeToken: folder.nodeToken })).toMatchObject({ status: 200, body: { target: { spaceId: 'space_1', parentNodeToken: folder.nodeToken } } });
    expect((await fx.call('GET', '/api/v1/me/feishu/projects/p1/target', ALICE_KEY)).body).toMatchObject({ target: { parentNodeToken: folder.nodeToken } });
    const labelsPath = '/api/v1/me/feishu/projects/p1/target?labels=1';
    expect((await fx.call('GET', labelsPath, ALICE_KEY)).body).toMatchObject({
      target: { spaceName: 'Team space', folderLabel: '需求' },
    });
    const other = await fx.call('GET', labelsPath, BOB_KEY);
    expect(other.body.target).toMatchObject({ parentNodeToken: folder.nodeToken });
    expect(other.body.target).not.toHaveProperty('folderLabel');
    expect(other.body.target).not.toHaveProperty('spaceName');
    const created = (await fx.op('create', { project: 'p1', req: 'r1', title: '需求：X' })).body as { docToken: string };
    expect(fx.fake.docs.get(created.docToken)!.parentNodeToken).toBe(folder.nodeToken);
    await fx.op('write', { doc: created.docToken, markdown: '# 目标\n\n秘密内容\n' });
    const audit = (await fx.store.listAudit()).filter((r) => r.action === 'feishu_doc_write');
    expect(audit.map((r) => r.details)).toEqual(expect.arrayContaining([
      expect.objectContaining({ op: 'create', projectKey: 'p1', reqId: 'r1', docToken: created.docToken }),
      expect.objectContaining({ op: 'write', projectKey: 'p1', reqId: 'r1', docToken: created.docToken, inserted: 2 }),
    ]));
    expect(JSON.stringify(audit)).not.toContain('秘密内容');
  });

  it('only a hub admin with a control key manages the allow-list', async () => {
    const fx = await setup({ allow: [] });
    expect((await fx.call('GET', '/api/v1/admin/feishu/write-allowlist', BOB_KEY)).status).toBe(403);
    expect((await fx.call('POST', '/api/v1/admin/feishu/write-allowlist', ALICE_RUNTIME_KEY, { spaceId: 'space_1' })).status).toBe(403);
    expect((await fx.call('POST', '/api/v1/admin/feishu/write-allowlist', ALICE_KEY, { spaceId: 'space_test', parentNodeToken: 'wikcnTEST' })).body).toEqual({
      entries: [{ spaceId: 'space_test', parentNodeToken: 'wikcnTEST', source: 'admin', addedBy: 'u1', addedAt: expect.any(String) }],
      dryRunForced: false,
    });
    expect((await fx.call('DELETE', '/api/v1/admin/feishu/write-allowlist', ALICE_KEY, { spaceId: 'space_test', parentNodeToken: 'wikcnTEST' })).body).toEqual({ entries: [], dryRunForced: false });
    expect((await fx.store.listAudit()).map((r) => r.action).filter((a) => a.startsWith('feishu_write_allowlist'))).toEqual(['feishu_write_allowlist_add', 'feishu_write_allowlist_remove']);
  });

  it('accepts opaque Feishu pagination cursors in spaces and nodes and rejects whitespace', async () => {
    const fx = await setup();
    const cursor = 'eyJvZmZzZXQiOjEwLCJ0b2tlbiI6ImFiYytkZWYvMTIzLjQ1Njo3ODkifQ==';
    expect((await fx.op('spaces', { pageToken: cursor })).status).toBe(200);
    expect((await fx.op('nodes', { spaceId: 'space_1', pageToken: cursor })).status).toBe(200);
    expect(await fx.op('nodes', { spaceId: 'space_1', pageToken: 'bad cursor' })).toMatchObject({
      status: 400,
      body: { error: 'feishu_invalid_request', reason: 'pageToken_invalid' },
    });
  });
});
