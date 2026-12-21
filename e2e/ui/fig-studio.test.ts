import type { FigResponse } from '@open-design/contracts';
import { checkVueHandoff } from '@/playwright/fig-handoff';
import { editPageHeading } from '@/playwright/fig-editor';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, expect } from '@/playwright/suite';
import { T } from '@/timeouts';
import { board, button, layer, figBrief, figProject, hasSketch } from '@/playwright/fig-project';

const mounted = Boolean(process.env.OD_OPENPENCIL_DIR);
const hasEditor = mounted || Boolean(process.env.OD_OPENPENCIL_URL || process.env.NEXT_PUBLIC_OPENPENCIL_URL);

test('refuses to draw a draft without a corresponding Sketch precedent', async ({ page }) => {
  test.setTimeout(T.xlong * 2);
  const project = await figProject(page, ['orders']);
  await page.goto(project.path('orders'));
  const submitted = page.waitForResponse(
    (r) => r.url().endsWith('/orders/fig') && r.request().method() === 'POST',
  );
  await button(page, '从需求草稿生成 FIG').click({ timeout: T.long });
  expect((await submitted).status()).toBe(422);
  await expect(page.locator('.fig-studio [role=alert]')).toContainText(
    hasSketch ? '没有符合当前任务的已验证 Sketch 样板' : '未配置原始 Sketch 文件',
  );
  await expect(page.locator('.fs-frame')).toHaveCount(0);
  const saved = await page.request.get(project.endpoint('orders'));
  expect((await saved.json()).document).toBeFalsy();
});
test('design mode uses the rendered page from Compare and returns to its live controls', async ({ page }) => {
  test.setTimeout(T.xlong * 2);
  const id = randomUUID();
  const api = '/api/projects/' + id;
  const project = await page.request.post('/api/projects', {
    data: { id, name: 'Page design', skillId: null },
  });
  expect(project.ok()).toBeTruthy();
  const req = await page.request.post(api + '/requirements', {
    data: { id: 'orders', title: 'Orders', content: '# Orders\n## New order' },
  });
  expect(req.ok()).toBeTruthy();
  const html = await page.request.post(api + '/files', {
    data: {
      name: 'queue.html',
      content: `<!doctype html><html><body>
    <button id="task" data-od-component="core/button" class="btn btn--primary">Open task</button><main></main><script>
    document.querySelector('main').textContent='Task 17';
    document.querySelector('button').onclick=()=>document.querySelector('main').textContent='Details';
    </script></body></html>`,
    },
  });
  expect(html.ok()).toBeTruthy();
  await page.goto('/projects/' + id + '/req/orders?mode=compare&screen=queue.html');
  const preview = page.frameLocator('iframe[title="queue.html"]');
  await expect(preview.getByText('Task 17')).toBeVisible({ timeout: T.long });
  const design = page.getByRole('button', { name: /设计模式|Design mode/ });
  if (hasEditor) {
    const capture = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/fig?screen=queue.html'),
    );
    await design.click();
    const { document } = await (await capture).json();
    expect(document.screens[0].id).toBe('queue.html');
    expect(document.screens[0].elements).toContainEqual(expect.objectContaining({ text: 'Task 17' }));
    const save = page.getByRole('button', { name: '保存并预览' });
    await expect(save).toBeEnabled({ timeout: T.long });
    await save.click();
    await expect(save).toHaveCount(0, { timeout: T.long });
    await page.getByRole('button', { name: /组件属性|Component props/ }).click();
    const panel = page.getByRole('dialog');
    await expect(panel).toContainText('dao-button');
    await expect(panel).toContainText('primary');
    await expect(panel).toContainText('Open task');
    await panel.getByRole('button', { name: /关闭|Close/ }).click();
  } else {
    await design.click();
    await expect(page.locator('.fig-studio header').getByRole('alert')).toContainText(
      '未配置自托管 OpenPencil',
    );
    await page.getByRole('button', { name: '返回预览' }).click();
  }
  await preview.getByText('Open task').click();
  await expect(preview.getByText('Details')).toBeVisible();
});

test.describe('Original Sketch to interactive FIG', () => {
  test.skip(!hasSketch, 'The private Sketch document must be configured for original-layer tests');
  test.use({ viewport: { width: 1680, height: 1040 }, actionTimeout: T.long, serviceWorkers: 'block' });
  test.beforeEach(() => {
    test.setTimeout(T.xlong * 4);
  });

  test('plans a FIG from the composer, edits the selected symbol and undoes the saved version',async({page})=>{
    await page.addInitScript(()=>localStorage.setItem('od.workbench.prefs.v1',JSON.stringify({locale:'zh'})));
    const project=await figProject(page,['services']);
    const pane=page.locator('.fs-embedded');
    const turns:string[]=[];
    await page.route(url=>url.pathname==='/api/runs',async route=>{
      if(route.request().method()!=='POST') return route.continue();
      const body=route.request().postDataJSON();
      expect(body).toMatchObject({projectId:project.id,sessionMode:'chat',figPlanner:true});
      expect(body).not.toHaveProperty('requirementsDoc');
      turns.push(body.currentPrompt);
      return route.fulfill({status:202,json:{runId:'fig-turn-'+turns.length}});
    });
    const plans=[
      {action:'generate'},
      {action:'edit',changes:[{id:'deploy/submit',attributes:{text:'确认新部署'}}]},
    ];
    await page.route(url=>/^\/api\/runs\/fig-turn-\d+(\/events)?$/.test(url.pathname),async route=>{
      const [,index]=route.request().url().match(/fig-turn-(\d+)/)!;
      if(!route.request().url().includes('/events'))return route.fulfill({json:{runId:'fig-turn-'+index,status:'succeeded'}});
      const delta=JSON.stringify({type:'text_delta',delta:JSON.stringify(plans[Number(index)-1])});
      return route.fulfill({contentType:'text/event-stream',body:
        'id: 1\nevent: agent\ndata: '+delta+'\n\nid: 2\nevent: end\ndata: {"status":"succeeded","code":0}\n\n'});
    });
    await page.goto('/projects/'+project.id+'/req/services?mode=prototype');
    const compose=page.locator('.wb-composer-textarea');
    const request=async(text:string)=>{
      await compose.fill(text);
      await expect(page.locator('.wb-composer-send')).toBeEnabled();
      await compose.press('Control+Enter');
    };
    await button(pane,'从需求草稿生成 FIG').waitFor();
    await request('根据需求创建交互原型');
    await expect(pane).toHaveAttribute('data-fig-revision','1',{timeout:T.xlong});
    const read=async()=>(await (await page.request.get(project.endpoint('services'))).json() as FigResponse).document!;
    const initial=await read();
    expect(initial.revisionInfo?.assistant).toBe(true);
    await button(pane.locator('.fs-frame'),'新建部署').click();
    await board(page,'deploy');
    await page.getByRole('tab',{name:'对照',exact:true}).click();
    await button(pane,'定位节点').click();
    await pane.locator('[data-layer="deploy/submit"]').first().click({position:{x:10,y:10}});
    await expect(page.locator('.wb-fig-chat-target')).toContainText('提交并部署');
    await request('将选中的按钮文案改为确认新部署');
    await expect(pane).toHaveAttribute('data-fig-revision','2',{timeout:T.xlong});
    expect(turns[1]).toContain('"selected":"deploy/submit"');
    expect(turns[1]).not.toContain('deploy/navigation');
    const next=await read();
    expect(next.requirement?.digest).toBe(initial.requirement?.digest);
    const submit=next.screens.find(s=>s.id==='deploy')!.elements.find(e=>e.id==='deploy/submit')!;
    expect(submit).toMatchObject({text:'确认新部署',action:'submit'});
    expect(next.handoff![next.handoffIndex![submit.id]!]!.children!.at(-1)!.slots?.default).toBe(submit.text);
    await button(page,'查看 FIG 变更').click();
    await expect(page.locator('.fs-change').first()).toContainText('确认新部署',{timeout:T.long});
    await button(page,'撤回本轮修改').click();
    await expect(pane).toHaveAttribute('data-fig-revision','3',{timeout:T.xlong});
    const restored=await read();
    expect(restored.fileBase64===initial.fileBase64).toBe(true);
    expect(restored.revisionInfo?.restoredFrom).toBe(1);
    expect(await page.locator('.wb-chat-timeline').innerText()).not.toContain('"action"');
  });

  test('keeps one FIG across compare and playback, links a nested field and restores its exact revision', async ({
    page,
  }) => {
    await page.addInitScript(() =>
      localStorage.setItem('od.workbench.prefs.v1', JSON.stringify({ locale: 'zh' })),
    );
    const project = await figProject(page, []);
    const { title, content } = figBrief('services');
    const result = await page.request.post('/api/projects/' + project.id + '/requirements', {
      data: {
        id: 'services',
        title,
        content: content + '\n### 预置模板\n切换部署方式\n### 验收条件\n使用唯一值。',
      },
    });
    expect(result.ok()).toBeTruthy();
    await page.goto('/projects/' + project.id + '/req/services?mode=compare');
    const pane = page.locator('.fs-embedded');
    await button(pane, '从需求草稿生成 FIG').click();
    await board(page, 'index');
    await expect(pane).toHaveAttribute('data-fig-revision', '1');
    await button(pane.locator('.fs-frame'), '新建部署').click();
    await board(page, 'deploy');
    const input = pane.getByLabel('服务名称', { exact: true }).first();
    await input.fill('my-demo');
    for (const name of ['原型', '对照']) {
      await page.getByRole('tab', { name, exact: true }).click();
      await expect(input).toHaveValue('my-demo');
    }
    await page.locator('.wb-subblock-title').filter({ hasText: '预置模板' }).first().click();
    await board(page, 'deploy-preset');
    await expect(layer(page, 'base').locator('[data-fig-highlight=selected]')).toBeVisible();
    const block = page.locator('.wb-subblock').filter({ hasText: '使用唯一值' });
    await block.locator('.wb-subblock-title').click();
    await board(page, 'deploy');
    await button(pane, '定位节点').click();
    await input.scrollIntoViewIfNeeded();
    const rect = await input.boundingBox();
    await page.mouse.click(rect!.x + rect!.width / 2, rect!.y + rect!.height / 2);
    await expect(pane.locator('.fs-bind')).toContainText('服务名称');
    await expect(input).toHaveValue('my-demo');
    await button(pane, '关联到此处').click();
    await expect(pane).toHaveAttribute('data-fig-revision', '2', { timeout: T.long });
    await page.reload();
    await board(page, 'index');
    await block.locator('.wb-subblock-title').click();
    await expect(layer(page, 'model').locator('[data-fig-highlight=selected]')).toBeInViewport();
    await button(pane, '关闭节点定位').click();
    await button(pane, '定位节点').click();
    await input.scrollIntoViewIfNeeded();
    const moved = await input.boundingBox();
    await page.mouse.click(moved!.x + moved!.width / 2, moved!.y + moved!.height / 2);
    await expect(block).toHaveClass(/is-selected/);
    await button(pane, '解除关联').click();
    await expect(pane).toHaveAttribute('data-fig-revision', '3', { timeout: T.long });
    await button(page, 'Diff 视图').click();
    const changes = pane.locator('.fs-diff');
    await expect(changes.locator('.fs-change')).toHaveCount(1, { timeout: T.long });
    await expect(changes).toContainText('文档关联');
    page.once('dialog', (d) => d.accept());
    await button(changes, '恢复').click();
    await expect(pane).toHaveAttribute('data-fig-revision', '4', { timeout: T.long });
    await expect(button(pane, '解除关联')).toBeVisible();
  });

  test('checks all source placements, native controls, nested pagination and the public prop export', async ({
    page,
  }, testInfo) => {
    const project = await figProject(page, ['tests', 'templates', 'services', 'hydra']);
    let screens = 0;
    const all = [];
    for (const [key, count] of [
      ['tests', 5],
      ['templates', 7],
      ['services', 14],
      ['hydra', 1],
    ] as const) {
      const doc = await project.generate(key);
      expect(doc.screens).toHaveLength(count);
      const specs = doc.handoff!;
      expect(new Set(specs.map((s) => JSON.stringify(s))).size).toBe(specs.length);
      const componentIds = new Set<string>();
      expect(doc.states?.map((state) => state.scene?.state) ?? []).toEqual(
        {
          services: [
            'sync',
            'pause',
            'status',
            'retry',
            'delete',
            'deployment',
            'deployment',
            'deployment',
            'deployment',
          ],
          tests: ['retry', 'delete'],
          templates: ['delete'],
          hydra: ['yaml', 'deployment'],
        }[key],
      );
      for (const screen of [...doc.screens, ...(doc.states ?? [])]) {
        if (!screen.scene?.state) screens++;
        const { origin } = screen.scene!;
        expect(origin?.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
        for (const placement of origin!.placements) {
          expect(placement.symbolId || placement.groupId).toBeTruthy();
          expect(placement.maximumChannelDifference).toBeLessThanOrEqual(16);
        }
        for (const node of screen.elements) {
          if (!node.component) continue;
          expect(node.librarySource?.symbolId || node.librarySource?.groupId, node.id).toBeTruthy();
          for (const child of [node, ...(node.nativePreview?.fields ?? [])]) {
            if (!child.component) continue;
            expect(componentIds.has(child.id), child.id).toBe(false);
            componentIds.add(child.id);
            const spec = specs[doc.handoffIndex![child.id]!]!;
            expect(spec, child.id).toMatchObject({
              component: child.component,
              designKey: child.designKey,
              props: child.props,
            });
          }
        }
      }
      all.push(...specs);
      if (key !== 'tests') continue;
      await page.goto(project.path('tests'));
      await board(page, 'tests');
      await button(page, '交付').click();
      await page.locator('[data-handoff="tests/pagination"]').click();
      const inspector = page.locator('pre[aria-label="前端组件属性"]');
      expect(JSON.parse(await inspector.innerText())).toEqual(specs[doc.handoffIndex!['tests/pagination']!]);
      await layer(page, 'table').click({ position: { x: 1, y: 1 } });
      await expect(inspector).toContainText('dao-toolbar');
      await layer(page, 'table').click({ position: { x: 8, y: 68 } });
      await expect(inspector).toContainText('dao-table');
      await expect(inspector).toContainText('columns');
      await page.locator('.fs-right summary').filter({ hasText: '场景样板' }).first().click();
      await button(page, '原稿先例 ' + doc.sceneLibrary!.precedents!.examples.length).click();
      await button(page, '底部切换').click();
      const list = page.locator('.fs-precedents > details');
      await expect(list).toHaveCount(
        doc.sceneLibrary!.precedents!.examples.filter((e) => e.navigation?.bottom.actions.length).length,
      );
      await page.getByLabel('检索场景样板').fill('Amamba 工具链集成');
      await expect(list).toHaveCount(2);
      await page.locator('.fs-right summary').filter({ hasText: '场景样板' }).first().click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        button(page, '下载组件规格').click(),
      ]);
      const raw = await readFile(await download.path(), 'utf8');
      expect(JSON.parse(raw)).toEqual(specs);
      expect(raw).not.toMatch(/handoffIndex|layerId|screenId|\/tests\/|sourceDigest|fileBase64/);
      const frame = doc.states!.find((f) => f.scene?.state === 'retry')!;
      const retry = frame.elements.find((e) => e.hints?.section === 'RetryDialog')!;
      const confirm = retry.nativePreview!.fields!.find((f) => f.hints?.slot === 'confirm')!;
      await button(page.locator('aside:not(.fs-right)'), '重新执行测试').click();
      await page.locator('[data-handoff="' + confirm.id + '"]').click();
      expect(JSON.parse(await inspector.innerText())).toEqual(specs[doc.handoffIndex![confirm.id]!]!);
      await button(page, '预览').click();
      await board(page, 'tests');
      await expect(layer(page, 'RetryDialog')).toHaveCount(0);
    }
    expect(screens).toBe(27);
    await checkVueHandoff(all, testInfo.outputPath('frontend'));
    expect(all).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: 'dao-stepper',
          props: expect.objectContaining({ steps: expect.any(Array) }),
        }),
        expect.objectContaining({
          component: 'dao-nav',
          props: expect.objectContaining({ activeOpened: expect.any(Array) }),
        }),
        expect.objectContaining({ component: 'dao-header' }),
        expect.objectContaining({ component:'dao-state-icon',package:'@dao-style/extend',props:expect.objectContaining({type:'success'}) }),
      ]),
    );
  });

  test('freezes a confirmed requirement with its FIG and component contract and keeps it after a new revision',async({page})=>{
    const project=await figProject(page,['tests']);
    const doc=await project.generate('tests');
    const url=project.endpoint('tests');
    const confirmation=await page.request.post(url.replace(/\/fig$/,'/confirm'),{
      data:{mode:'direct',expectedContentSha256:doc.requirement!.digest}
    });
    expect(confirmation.ok(),await confirmation.text()).toBeTruthy();
    await page.goto(project.path('tests'));
    await board(page,'tests');
    await button(page,'交付').click();
    const panel=page.locator('.fs-delivery');
    await expect(button(panel,'交付需求版本')).toHaveText('已确认 v1');
    await button(panel,'确认交付版本').click();
    await expect(button(panel,'本版已固定')).toBeDisabled({timeout:T.long});
    const download=async(name:string)=>{
      const [file]=await Promise.all([page.waitForEvent('download'),button(panel,name).click()]);
      return readFile(await file.path());
    };
    const pinned=await download('下载交付规格');
    const bytes=await download('下载 FIG');
    const data=JSON.parse(pinned.toString('utf8'));
    expect(data).toMatchObject({
      revision:1,requirementVersion:1,requirementDigest:doc.requirement!.digest,
      libraryRevision:doc.library!.current,components:doc.handoff,
      figSha256:createHash('sha256').update(bytes).digest('hex'),
    });
    expect(bytes.equals(Buffer.from(doc.fileBase64,'base64'))).toBe(true);
    expect(pinned.toString()).not.toMatch(/handoffIndex|fileBase64|screenId|layerId|markdown/);
    const save=await page.request.post(url,{data:{
      action:'edit',expected:1,changes:[{id:'test-create/submit',attributes:{text:'提交回归测试'}}]
    }});
    expect(save.ok(),save.statusText()).toBeTruthy();
    await page.goto('/projects/'+project.id+'/req/tests?mode=prototype');
    await board(page,'tests');
    await page.getByRole('button',{name:/^(Handoff|交付包)$/}).click();
    await expect(panel).toContainText('FIG v2');
    expect((await download('下载交付规格')).equals(pinned)).toBe(true);
    await button(panel,'与当前设计对比').click();
    await expect(page.locator('.fs-embedded')).toBeVisible();
    await expect(page.getByText(/提交回归测试/).first()).toBeVisible({timeout:T.long});
    await page.goto('/projects/'+project.id+'/req/tests?mode=compare&version=1');
    await board(page,'tests');
    await page.getByRole('button',{name:/^(Handoff|交付包)$/}).click();
    await expect(button(panel,'交付需求版本')).toBeDisabled();
    await expect(panel.getByText(/FIG v1 · 需求 v1/)).toBeVisible();
    await button(page,'返回工作台').click();
    await page.getByRole('button',{name:/^(Share|分享链接)$/}).click();
    const share=page.getByRole('navigation',{name:'分享交互原型'});
    await button(share,'分享范围').click();
    await expect(page.getByRole('option',{name:/始终最新/})).toHaveCount(0);
    await expect(page.getByRole('option',{name:/团队评审/})).toBeVisible();
  });

  test('creates a task on original controls and retains review threads through regeneration', async ({
    page,
  }) => {
    const project = await figProject(page, ['tests']);
    const path = project.path('tests');
    await page.goto(path);
    await button(page, '从需求草稿生成 FIG').click({ timeout: T.long });
    await board(page, 'tests');
    await page.keyboard.press('Escape');
    // The workspace list has one combined search field for name, scope
    // and status. The service-specific list has two separate selectors.
    await layer(page, 'filter').fill('暂停');
    await expect(layer(page, 'cell-0-2')).toHaveAttribute('aria-label', '暂停');
    await expect(layer(page, 'cell-1-2')).toHaveCount(0);
    await layer(page, 'refresh').click();
    await layer(page, 'create').click();
    await board(page, 'test-create');
    await button(page, '创建测试').click();
    await expect(page.locator('footer')).toContainText('请填写必填项');
    await page.getByRole('textbox', { name: '测试名称', exact: true }).fill('basic-check');
    await expect(button(page, '健康检查')).toBeDisabled();
    await button(page, '创建测试').click();
    await expect(button(page, 'basic-check')).toBeVisible();
    await page.keyboard.press('Escape');
    await layer(page, 'actions-0').click();
    const options = layer(page, 'menu-actions');
    await expect(button(options, '重新执行')).toBeDisabled();
    await button(options, '修改状态').click();
    await button(layer(page, 'menu-status'), '暂停').click();
    await expect(layer(page, 'cell-0-2')).toHaveAttribute('aria-label', '暂停');
    await layer(page, 'actions-0').click();
    await button(options, '修改状态').click();
    await button(layer(page, 'menu-status'), '启动').click();
    await layer(page, 'cell-0-2').click();
    await button(page, '模拟完成').click();
    await expect(layer(page, 'cell-0-2')).toHaveAttribute('aria-label', '已完成');
    await layer(page, 'actions-0').click();
    await button(options, '下载报告').click();
    const download = page.waitForEvent('download');
    await button(page, '下载 PDF').click();
    expect((await download).suggestedFilename()).toMatch(/\.pdf$/);
    if (await page.getByRole('dialog').isVisible()) await button(page.getByRole('dialog'), '关闭').click();
    await layer(page, 'actions-0').click();
    await button(options, '删除').click();
    await expect(button(page, '确认删除')).toBeDisabled();
    await page.getByLabel('确认名称').fill('basic-check');
    await button(page, '确认删除').click();
    await expect(button(page, 'basic-check')).toHaveCount(0);
    const reviewer = await page.context().newPage();
    try {
      await reviewer.goto(path + '&figReview=1');
      await button(reviewer, '评论').click();
      await expect(button(reviewer, '设计')).toHaveCount(0);
      await expect(button(reviewer, '交付')).toHaveCount(0);
      await layer(reviewer, 'page-header').click();
      await reviewer.getByPlaceholder('添加评论').fill('请核对');
      await button(reviewer, '发送评论').click();
      await expect(reviewer.getByText('请核对')).toBeVisible();
      await project.generate('tests', 1);
      await page.reload();
      await button(page, '评论').click();
      await expect(page.getByText('来自 v1')).toBeVisible();
      await page.getByLabel('回复评论').fill('已核对');
      await button(page, '回复').click();
      await expect(reviewer.getByText('已核对')).toBeVisible({ timeout: T.long });
      await button(page, '解决').click();
      await expect(page.getByText('来自 v1')).toHaveCount(0);
    } finally {
      await reviewer.close();
    }
  });
  test('saves an original Chinese text layer and preserves a conflicting native FIG copy', async ({
    page,
    browser,
  }) => {
    test.skip(!hasEditor, 'Requires the private OpenPencil build');
    const project = await figProject(page, ['templates']);
    await project.generate('templates');
    const url = project.path('templates', 'templates');
    await page.goto(url);
    await board(page, 'templates');
    const second = await browser.newPage({
      viewport: { width: 1540, height: 1030 },
      serviceWorkers: 'block',
    });
    try {
      await second.goto(new URL(url, page.url()).href);
      await board(second, 'templates');
      const files = new Set<string>();
      const violations: string[] = [];
      const editor = new URL('/api/fig-editor/', page.url());
      if (mounted) {
        page.on('console', (message) => {
          if (message.text().includes('Content Security Policy')) violations.push(message.text());
        });
        page.on('response', (response) => {
          if (!response.url().startsWith(editor.href)) return;
          const path = new URL(response.url()).pathname.slice(editor.pathname.length);
          if (response.ok()) files.add(path);
          else if (response.status() !== 304) violations.push(path + ' ' + response.status());
        });
      }
      await editPageHeading(page, '部署模板库', '部署模板中心');
      if (mounted) {
        const src = new URL((await page.locator('iframe[title=OpenPencil]').getAttribute('src'))!);
        expect(src.searchParams.get('embedder')).toBe(editor.origin);
        expect(src.origin + src.pathname).toBe(editor.href);
        expect([...files]).toEqual(
          expect.arrayContaining([
            'NotoSansSC.ttf',
            'Nunito-Regular.ttf',
            expect.stringMatching(/canvaskit-.*\.wasm$/),
          ]),
        );
        expect(violations).toEqual([]);
      }
      await editPageHeading(second, '部署模板库', '模板管理清单');
      await button(page, '保存并预览').click();
      await expect(page.locator('.fig-studio header small').first()).toHaveText('v2', { timeout: T.xlong });
      await board(page, 'templates');
      await button(second, '保存并预览').click();
      await expect(second.locator('.fig-studio header [role=alert]')).toContainText('已有新版本', {
        timeout: T.xlong,
      });
      const [download] = await Promise.all([
        second.waitForEvent('download'),
        button(second, '下载冲突副本').click(),
      ]);
      expect(download.suggestedFilename()).toContain('本地副本.fig');
      const copy = await readFile(await download.path());
      const latest = ((await (await page.request.get(project.endpoint('templates'))).json()) as FigResponse)
        .document!;
      expect(latest.revision).toBe(2);
      expect(copy.subarray(0, 2).toString()).toBe('PK');
      expect(copy.equals(Buffer.from(latest.fileBase64, 'base64'))).toBe(false);
      const header = latest.screens[0]!.elements.find((n) => n.id === 'templates/page-header')!;
      expect(JSON.stringify(header)).toContain('部署模板中心');
      expect(JSON.stringify(header)).not.toContain('模板管理清单');
      await button(page, '交付').click();
      await layer(page, 'page-header').click();
      await expect(page.locator('pre[aria-label="前端组件属性"]')).toContainText('部署模板中心');
    } finally {
      await second.close();
    }
  });

  test('derives and shares the original top bar across different-width artboards and revokes live access', async ({
    page,
    browser,
  }) => {
    const project = await figProject(page, ['templates']);
    await project.generate('templates');
    await page.goto(project.path('templates'));
    await board(page, 'templates');
    await button(page, '交付').click();
    await layer(page, 'bar').click();
    await page.getByText('组件管理', { exact: true }).click();
    await page.getByLabel('派生组件名称').fill('工作空间顶栏');
    await button(page, '派生组件').click();
    const revision = page.locator('.fig-studio header small').first();
    await expect(revision).toHaveText('v2', { timeout: T.long });
    await button(page.locator('aside').first(), '导入模板').click();
    await board(page, 'template-import');
    await layer(page, 'bar').click();
    await page.getByText('组件管理', { exact: true }).click();
    await button(page, '应用 工作空间顶栏').click();
    await expect(revision).toHaveText('v3', { timeout: T.long });
    const linked = ((await (await page.request.get(project.endpoint('templates'))).json()) as FigResponse)
      .document!;
    const instance = (id: string) =>
      linked.screens.find((s) => s.id === id)!.elements.find((e) => e.id === id + '/bar')!;
    expect(instance('template-import').masterId).toBe('templates/bar');
    expect(instance('template-import').width).not.toBe(instance('templates').width);
    await page.getByText('组件管理 · 工作空间顶栏', { exact: true }).click();
    await button(page, '解除关联').click();
    await expect(revision).toHaveText('v4', { timeout: T.long });
    await page.getByText('分享', { exact: true }).click();
    await button(page, '分享范围').click();
    await page.getByRole('option', { name: /公开预览/ }).click();
    await button(page, '创建公开链接').click();
    const link = await page.getByLabel('分享链接').inputValue();
    const viewer = await browser.newPage();
    try {
      const shared = viewer.waitForResponse((r) => r.url().includes('/api/share/'));
      await viewer.goto(link);
      const body = await (await shared).json();
      expect(body.fig.fileBase64).toBeUndefined();
      expect(body.fig.handoff).toBeUndefined();
      expect(body.fig.handoffIndex).toBeUndefined();
      expect(body.requirement).toBeNull();
      expect(body.fig.editorUrl).toBeUndefined();
      await board(viewer, 'template-import');
      await expect(viewer.getByRole('button', { name: /评论|设计|交付/ })).toHaveCount(0);
      await button(page, '撤销').click();
      await expect(page.getByText('已撤销链接')).toBeVisible();
      await expect(viewer.locator('.fs-frame')).toHaveCount(0, { timeout: T.long });
      await viewer.reload();
      await expect(viewer.locator('.fs-frame')).toHaveCount(0);
    } finally {
      await viewer.close();
    }
  });

  test('reconfigures a service task through the testing requirement and enforces service-version changes on retry', async ({
    page,
  }) => {
    const project = await figProject(page, ['services', 'tests']);
    await project.generate('services');
    await project.generate('tests');
    const key = 'deepseek-v4-flash-h800-prod';
    const option = (text: string) => button(layer(page, 'menu-actions'), text);
    const openMenu = async () => {
      await page.keyboard.press('Escape');
      await layer(page, 'actions-0').click();
    };
    await page.goto(project.path('services', 'service-tests'));
    await board(page, 'service-tests');
    await openMenu();
    await option('重新执行').click();
    await button(page, '重新配置测试项').click();
    await button(page, '确认重新执行').click();
    await board(page, 'test-edit');
    await expect(page.getByRole('textbox', { name: '测试名称' })).toHaveValue('api-cli-deepseek-0824');
    await button(page, '保存修改').click();
    await board(page, 'tests');
    await expect(layer(page, 'cell-0-2')).toHaveAttribute('aria-label', '进行中');
    await openMenu();
    await expect(option('重新执行')).toBeDisabled();
    await page.keyboard.press('Escape');
    await button(layer(page, 'navigation'), '模型服务').click();
    await board(page, 'index');
    await page.keyboard.press('Escape');
    await button(page, '操作 ' + key).click();
    await option('服务测试').click();
    await board(page, 'service-tests');
    await expect(layer(page, 'cell-0-2')).toHaveAttribute('aria-label', '进行中');
    await expect(layer(page, 'cell-2-2')).toHaveAttribute('aria-label', '已完成');
    await page.goto(project.path('services', 'index'));
    await board(page, 'index');
    await page.keyboard.press('Escape');
    await button(page, '操作 ' + key).click();
    await option('更新服务').click();
    await board(page, 'update-preset');
    await expect(button(page, '优选模版')).toHaveAttribute('aria-pressed', 'true');
    for (const label of [
      '集群',
      '命名空间',
      '优选模版',
      '通用模版',
      '自定义部署',
      'Qwen3-32B',
      '复制当前模板参数至通用模板',
    ]) {
      await expect(button(page, label)).toBeDisabled();
    }
    const serviceName = page.locator('input[aria-label="服务名称"]');
    await expect(serviceName).toHaveValue(key);
    await expect(serviceName).toHaveAttribute('readonly', '');
    await page.locator('input[aria-label="别名"]').fill('new-alias');
    await button(page, '提交更新').click();
    await board(page, 'index');
    await page.keyboard.press('Escape');
    // The target FIG can be interactive before its service directory arrives.
    // Keep that lookup in flight until the retry dialog is already open.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route(project.endpoint('services'), async (route) => {
      await gate;
      await route.continue();
    }, { times: 1 });
    const dialog = page.getByRole('dialog');
    try {
      await button(layer(page, 'navigation'), '模型测试').click();
      await board(page, 'tests');
      await openMenu();
      await option('重新执行').click();
      await expect(dialog).toContainText('正在核对服务版本');
      await expect(button(dialog, '非通过测试项重试')).toBeDisabled();
      await expect(button(dialog, '重新配置测试项')).toBeDisabled();
      await expect(button(dialog, '确认重新执行')).toBeDisabled();
    } finally {
      release();
    }
    await expect(dialog).toContainText('服务版本已更新，必须全部重试', { timeout: T.long });
    await expect(button(dialog, '全部重试')).toHaveAttribute('aria-pressed', 'true');
    await expect(button(dialog, '非通过测试项重试')).toBeDisabled();
    await expect(button(dialog, '重新配置测试项')).toBeDisabled();
    await button(dialog, '确认重新执行').click();
    await expect(layer(page, 'cell-0-2')).toHaveAttribute('aria-label', '进行中');

    // An unavailable directory cannot authorize a partial retry either.
    await page.route(project.endpoint('services'), (route) => route.fulfill({ status: 503 }));
    await page.goto(project.path('tests', 'tests'));
    await board(page, 'tests');
    await openMenu();
    await option('重新执行').click();
    await expect(dialog).toContainText('无法核对服务版本');
    await expect(button(dialog, '非通过测试项重试')).toBeDisabled();
    await expect(button(dialog, '确认重新执行')).toBeDisabled();
    await expect(button(dialog, '取消')).toBeEnabled();
  });

  test('keeps service state across Sketch menus, dialogs, and detail without conflating equal names', async ({
    page,
  }) => {
    const project = await figProject(page, ['services']);
    await project.generate('services');
    await page.goto(project.path('services', 'index'));
    await board(page, 'index');
    const menu = (name: string) => button(layer(page, 'menu-actions'), name);
    const status = (name: string) => button(layer(page, 'menu-status'), name);
    const dialog = page.getByRole('dialog');
    const actions = page.getByRole('button', { name: /^操作 / });
    const selected = 'dynamo-qwen3-colocated-prod';
    const duplicate = 'dynamo-llama4-scout-lab';
    await expect(menu('查看 YAML')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(actions).toHaveCount(5);
    await actions.nth(4).click();
    await menu('删除服务').click();
    await expect(layer(page, 'DeleteDialog')).toBeVisible();
    await dialog.getByLabel('确认名称').fill(selected);
    await expect(button(dialog, '确认删除')).toBeDisabled();
    await dialog.getByLabel('确认名称').fill(duplicate);
    await button(dialog, '确认删除').click();
    await expect(actions).toHaveCount(4);
    await expect(button(page, duplicate)).toHaveCount(1);

    for (const action of ['取消', '确认暂停更新']) {
      await button(page, '操作 ' + selected).click();
      await menu('修改状态').click();
      await expect(status('Sync 恢复')).toBeDisabled();
      await status('暂停更新').click();
      await expect(layer(page, 'ConfirmDialog')).toBeVisible();
      await button(dialog, action).click();
      await expect(dialog).toBeHidden();
    }
    await button(page, selected).click();
    await board(page, 'service');
    await button(page, '服务操作').click();
    await menu('修改状态').click();
    await expect(status('暂停更新')).toBeDisabled();
    await status('Sync 恢复').click();
    await expect(layer(page, 'SyncDialog')).toBeVisible();
    const resources = layer(page, 'SyncResources');
    const sample = layer(page, 'SyncSample');
    const following = layer(page, 'SyncContinuation');
    await expect(sample.getByLabel('目标 YAML')).toContainText(selected);
    const nextHeader = following.getByRole('button');
    await expect(nextHeader).toBeVisible();
    const nextName = await nextHeader.getAttribute('aria-label');
    expect(nextName).toContain(selected);
    // The source SVG keeps the Sketch title for the designer. Check the
    // data and accessible label actually presented during playback.
    const preview = following.locator('.fs-yaml-comparison');
    await expect(preview).toContainText(selected);
    await expect(preview).not.toContainText('qwen3-06b-demo-1027');
    await nextHeader.click();
    await expect(layer(page, 'SyncOpen').getByRole('button')).toHaveAccessibleName(nextName!);
    await expect(sample.getByLabel('目标 YAML')).toContainText('kind: ' + nextName!.split(' ')[0]);
    const search = resources.getByRole('textbox', { name: '输入资源名称搜索' });
    const label = 'Deployment ' + selected + '-epp';
    await search.fill('deployment');
    await expect(following).toBeHidden();
    await button(resources, label).click();
    await expect(dialog.getByLabel('目标 YAML')).toContainText('kind: Deployment');
    await dialog.getByRole('button', { name: label, expanded: true }).click();
    await expect(dialog.getByLabel('当前 YAML')).toBeHidden();
    await dialog.getByRole('button', { name: label, expanded: false }).click();
    await search.fill('missing-resource');
    await expect(dialog).toContainText('无匹配资源');
    await expect(dialog.getByLabel('目标 YAML')).toBeHidden();
    await search.clear();
    await expect(button(resources, label)).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByRole('button', { name: /qwen3-06b-demo-1027/ })).toHaveCount(0);
    for (const label of ['当前 YAML', '目标 YAML']) {
      const text = dialog.getByLabel(label);
      await expect(text).toContainText(selected);
      await expect(text).not.toContainText(/资源状态|OutofSync|qwen3-06b-demo-1027/);
    }
    await button(dialog, '内联').click();
    await expect(dialog.getByLabel('YAML 变更')).toBeVisible();
    await button(dialog, '并排').click();
    await button(dialog, '确认同步').click();
    await expect(layer(page, 'summary')).toContainText('更新中');
    await expect(layer(page, 'summary')).toContainText('运行中');
    await button(page, '服务操作').click();
    await menu('修改状态').click();
    await expect(status('Sync 恢复')).toBeDisabled();
    await expect(status('暂停更新')).toBeDisabled();
    await page.keyboard.press('Escape');
    await button(page, '运行监控').click();
    await board(page, 'monitoring');
    const choices = layer(page, 'search');
    await expect(button(choices, 'Item')).toHaveCount(0);
    await expect(button(choices, 'external-qwen3-router-prod')).toHaveCount(0);
    await expect(button(choices, duplicate)).toHaveCount(1);
    await page.getByLabel('搜索模型服务', { exact: true }).fill('Qwen3-32B');
    await expect(button(choices, duplicate)).toHaveCount(0);
    await button(choices, selected).click();
    await expect(layer(page, 'charts')).toContainText(selected);
  });

  test('preserves the selected Pod through resource, log, YAML and service history views', async ({
    page,
  }) => {
    const project = await figProject(page, ['services']);
    await project.generate('services');
    await page.goto(project.path('services', 'resources'));
    await board(page, 'resources');
    await page.keyboard.press('Escape');
    await page.getByLabel('资源类型', { exact: true }).click();
    await page.getByRole('option', { name: 'Pod', exact: true }).click();
    await expect(button(page, '日志')).toHaveCount(3);
    const search = page.getByRole('searchbox', { name: '输入资源名称搜索' });
    await search.fill('decode');
    const dialog = page.getByRole('dialog');
    for (const action of ['日志', '查看 YAML']) {
      await button(layer(page, 'table-1'), action).click();
      await expect(dialog).toContainText('deepseek-decode-0');
      await button(dialog, '关闭').click();
    }
    await search.fill('');
    await button(page, 'deepseek-prefill-1').click();
    await board(page, 'resource');
    await button(layer(page, 'page-header'), '控制台').click();
    await expect(dialog).toContainText('deepseek-prefill-1');
    await button(dialog, '关闭').click();
    await button(layer(page, 'navigation'), '返回').click();
    await board(page, 'resources');
    await page.keyboard.press('Escape');
    await button(layer(page, 'navigation'), '历史版本').click();
    await expect(layer(page, 'prevPage')).toBeDisabled();
    await layer(page, 'pageSize').click();
    await page.getByRole('option', { name: '1 per page', exact: true }).click();
    await layer(page, 'nextPage').click();
    await button(layer(page, 'record-0'), '查看 YAML').click();
    await expect(dialog).toContainText('历史版本');
    await button(dialog, '回滚').click();
    await button(dialog, '确认回滚').click();
    await expect(dialog).toBeHidden();
    await expect(layer(page, 'prevPage')).toBeDisabled();
    await button(layer(page, 'record-0'), '查看 YAML').click();
    await expect(button(dialog, '回滚')).toHaveCount(0);
  });

  test('uses the template workflow and the actual deployment board in a second requirement', async ({
    page,
  }) => {
    const project = await figProject(page, ['templates', 'services']);
    await project.generate('templates');
    await project.generate('services');
    const url = project.path('templates');
    await page.goto(url);
    await board(page, 'templates');
    await button(page, '模板详情').first().click();
    await board(page, 'template');
    await expect(page.getByLabel('模板名称', { exact: true })).toHaveAttribute('readonly', '');
    await button(page, '编辑模板').click();
    await expect(page.getByText(/全局内置模板为只读/)).toBeVisible();
    await button(page, '取消').click();
    await button(page, '导入模板').click();
    await board(page, 'template-import');
    const yaml = page.getByLabel('YAML', { exact: true });
    await yaml.fill(
      'model: Qwen3-32B\nstack: llm-d\nmode: PD 分离\ngpuType: NVIDIA\ngpuModel: H100\ngpuCount: 4',
    );
    await button(layer(page, 'submit'), '下一步').click();
    await board(page, 'template-import-settings');
    await button(layer(page, 'submit'), '上一步').click();
    await expect(yaml).toHaveValue(/Qwen3-32B/);
    await button(layer(page, 'submit'), '下一步').click();
    await layer(page, 'field-模板名称').locator('input').fill('workspace-template');
    await button(layer(page, 'submit'), '导入模板').click();
    await board(page, 'templates');
    await button(page, '使用模板部署').click();
    await board(page, 'deploy-preset');
    await expect(button(page, 'workspace-template · Qwen3-32B')).toHaveAttribute('aria-pressed', 'true');
    const accelerator = page.getByLabel('GPU型号', { exact: true }).first();
    await expect(accelerator).toContainText('H100');
    await expect(accelerator).toBeDisabled();
    await expect(button(page, '优选模版')).toHaveAttribute('aria-pressed', 'true');
    await expect(button(page, 'PD 分离')).toBeDisabled();
    await expect(layer(page, 'submit')).toBeVisible();
    const name = page.getByRole('textbox', { name: '服务名称', exact: true });
    await name.fill('preset-copy');
    await button(page, '复制当前模板参数至通用模板').click();
    await board(page, 'deploy');
    await expect(name).toHaveValue('preset-copy');
    await expect(accelerator).toContainText('H100');
    await expect(accelerator).toBeEnabled();
    await expect(button(page, 'PD 分离')).toBeEnabled();
    await button(page, '预览 YAML').click();
    const dialog = page.getByRole('dialog', { name: '预览 YAML' });
    await expect(dialog.locator('[data-layer="deploy-custom/dialog"]')).toBeVisible();
    await expect(dialog.locator('pre')).toContainText('preset-copy');
    await expect(dialog.locator('pre')).toContainText('Prefill GPU型号: H100');
    await button(dialog, '关闭').click();
    await button(page, '自定义部署').click();
    await board(page, 'deploy-custom');
    const editor = page.getByRole('textbox', { name: '部署 YAML' });
    await editor.fill('model: [bad');
    await button(page, '提交并部署').click();
    await expect(page.getByText(/YAML 格式错误/)).toBeVisible();
    const yamlInput = 'serviceName: yaml-copy\nmodel: Qwen3-32B\nreplicas: 1';
    await editor.fill(yamlInput);
    await button(page, '通用模版').click();
    await board(page, 'deploy');
    await expect(name).toHaveValue('preset-copy');
    await button(page, '自定义部署').click();
    await expect(editor).toHaveValue(yamlInput);
    await button(page, '提交并部署').click();
    await board(page, 'index');
    await button(page, '操作 yaml-copy').click();
    await button(layer(page, 'menu-actions'), '更新服务').click();
    await board(page, 'update-custom');
    await expect(editor).toHaveValue(yamlInput);
    await expect(button(page, '通用模版')).toBeDisabled();
    await button(page, '提交更新').click();
    await board(page, 'index');
    await expect(button(page, 'yaml-copy')).toBeVisible();
  });

  test('retains the Hydra launch parameters in both verified full forms and refuses custom deployment', async ({
    page,
  }) => {
    const project = await figProject(page, ['hydra']);
    const doc = await project.generate('hydra');
    expect(doc.states?.map((s) => s.scene?.state)).toEqual(['yaml', 'deployment']);
    await page.goto(
      project.path('hydra') +
        '&hydraModel=Qwen3-32B&hydraCluster=k8s-stage&hydraNamespace=workshop&hydraPvc=weights-test&hydraPath=/weights/qwen',
    );
    await board(page, 'hydra-deploy');
    const check = async () => {
      for (const [label, v] of [
        ['集群', 'k8s-stage'],
        ['命名空间', 'workshop'],
        ['PVC名称', 'weights-test'],
      ] as const) {
        const selector = button(page, label);
        await expect(selector).toBeDisabled();
        await expect(selector).toContainText(v);
      }
      await expect(button(page, '自定义部署')).toBeDisabled();
    };
    await check();
    const model = page.getByRole('textbox', { name: '模型访问名称' });
    await model.fill('custom-model');
    await button(page, '通用模版').click();
    await board(page, 'hydra-deploy-general');
    await check();
    await expect(model).toHaveValue('custom-model');
    await expect(page.getByRole('textbox', { name: '存储目录' })).toHaveValue('/weights/qwen');
    await button(page, '预览 YAML').click();
    const dialog = page.getByRole('dialog', { name: '预览 YAML' });
    await expect(dialog.locator('[data-layer="state-yaml/YamlDialog"]')).toBeVisible();
    await expect(dialog.locator('pre')).toContainText('custom-model');
    await page.keyboard.press('Escape');
    await button(page, '优选模版').click();
    await board(page, 'hydra-deploy');
    await check();
    await expect(model).toHaveValue('custom-model');
    await expect(page.getByRole('textbox', { name: '模型子路径' })).toHaveValue('/weights/qwen');
  });
});
