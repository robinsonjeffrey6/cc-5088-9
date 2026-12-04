#!/usr/bin/env node
// Web 冒烟：启动零依赖服务器，先做 HTTP/路由/API 检查；
// 若本机装有 playwright（npm i --no-save playwright && npx playwright install chromium），
// 再用真实浏览器走一遍：加载主场景 → 推进 → 反转风向 → 归因 → 差值图层 → 边缘校验 → 另存副本。
// 运行：npm run smoke  （可用 SMOKE_PORT 指定端口；默认 8123，占用时自动改用临时端口）

import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../server.js';
import { EDITABLE_DIR } from '../src/node/scenario-store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_DIR = path.join(ROOT, 'test-results');
const log = (...a) => console.log('[smoke]', ...a);
const failures = [];
function assert(cond, msg) {
  if (!cond) { failures.push(msg); console.error(`  ✗ ${msg}`); }
  else console.log(`  ✓ ${msg}`);
}

async function startServer() {
  const server = createServer();
  const preferred = Number(process.env.SMOKE_PORT ?? process.env.PORT ?? 8123);
  await new Promise((resolve) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && preferred !== 0) {
        log(`端口 ${preferred} 被占用，改用临时端口`);
        server.listen(0, '127.0.0.1', resolve);
      } else {
        throw err;
      }
    });
    server.listen(preferred, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return { server, base: `http://127.0.0.1:${port}` };
}

async function httpSmoke(base) {
  log('HTTP / 路由 / API 冒烟');
  const health = await (await fetch(`${base}/api/health`)).json();
  assert(health.ok === true, '/api/health 返回 ok');

  const list = await (await fetch(`${base}/api/scenarios`)).json();
  const ids = list.scenarios.map((s) => s.id);
  assert(ids.includes('reversible-wind-field'), '场景列表含主场景');
  assert(ids.includes('reversible-wind-field-editable'), '场景列表含工程内可编辑副本');
  assert(ids.includes('tide-channel-dormancy'), '场景列表含隔潮通道场景');
  assert(ids.includes('wind-reversal-around-seeding'), '场景列表含风向落种前后反转场景');
  assert(list.scenarios.some((s) => s.repro), '场景列表含最小复现输入');
  assert(list.scenarios.length >= 6, `场景元数据数量 >= 6（实际 ${list.scenarios.length}）`);

  const html = await (await fetch(`${base}/`)).text();
  assert(html.includes('种源扩散 · 生态关卡视图'), '首页标题正确');
  assert(html.includes('/web/app.js') && html.includes('/web/styles.css'), '首页引用 app.js / styles.css');
  for (const marker of ['id="gridSvg"', 'data-tab="attrib"', 'data-tab="verify"', 'id="saveCopyBtn"', 'id="runEdgeVerifyBtn"']) {
    assert(html.includes(marker), `首页含界面锚点 ${marker}`);
  }

  for (const p of ['/web/app.js', '/web/styles.css', '/core/sim.js', '/core/grid.js', '/core/kernel.js', '/core/verify.js', '/core/attribution.js', '/core/reference.js', '/scenarios/reversible-wind-field.json', '/scenarios/editable/reversible-wind-field.editable.json', '/scenarios/tide-channel-dormancy.json', '/scenarios/wind-reversal-around-seeding.json', '/scenarios/repro/tide-dormancy.min-repro.json']) {
    const res = await fetch(`${base}${p}`);
    assert(res.ok, `${p} → ${res.status}`);
  }
  const appJs = await (await fetch(`${base}/web/app.js`)).text();
  assert(appJs.includes('window.__seedApp'), 'app.js 暴露 window.__seedApp 冒烟钩子');

  const nf = await fetch(`${base}/no-such-route`);
  assert(nf.status === 404, '未知路由返回 404');

  // 副本保存 API 闭环（随后删除产物）
  const before = new Set(existsSync(EDITABLE_DIR) ? readdirSync(EDITABLE_DIR) : []);
  const copyRes = await fetch(`${base}/api/scenarios/copy`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'smoke-http-copy', title: '冒烟临时副本',
      scenario: { id: 'smoke-http-copy', title: '冒烟临时副本', grid: { cols: 2, rows: 2, layout: ['SS', '..'] }, seasons: [{ name: 's', moisture: 0.5, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } }] },
    }),
  });
  const saved = await copyRes.json();
  assert(copyRes.status === 201 && saved.ok && saved.fileName.endsWith('.copy.json'), 'POST /api/scenarios/copy 保存副本');
  if (saved.filePath) await unlink(saved.filePath).catch(() => {});
  const after = new Set(readdirSync(EDITABLE_DIR));
  assert([...after].every((f) => before.has(f)), 'HTTP 冒烟临时副本已清理');
}

async function browserSmoke(base) {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    log('未安装 playwright，跳过真实浏览器冒烟。需要时执行：');
    log('  npm install --no-save playwright && npx playwright install chromium');
    return 'skipped';
  }
  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (err) {
    log(`Chromium 启动失败（通常是缺少系统库），跳过浏览器冒烟：${String(err.message).split('\n')[0]}`);
    log('  Debian/Ubuntu 可执行：npx playwright install-deps chromium');
    return 'launch-failed';
  }
  await mkdir(RESULTS_DIR, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1560, height: 1000 } });
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => pageErrors.push(String(err.stack || err)));

  const createdCopies = [];
  try {
    log('浏览器冒烟：打开主场景');
    await page.goto(`${base}/?scenario=reversible-wind-field`, { waitUntil: 'networkidle' });
    await page.waitForFunction(
      () => window.__seedApp?.App?.scenario?.id === 'reversible-wind-field'
        && document.querySelectorAll('#gridSvg .cell-group').length === 24,
      undefined,
      { timeout: 15000 },
    );
    const cellGroups = await page.locator('#gridSvg .cell-group').count();
    assert(cellGroups === 24, `SVG 渲染 24 个地块组（实际 ${cellGroups}）`);
    const options = await page.locator('#scenarioSelect option').count();
    assert(options >= 6, `场景下拉含 ${options} 个场景`);

    log('浏览器冒烟：推进第 1 轮');
    await page.click('#stepBtn');
    await page.waitForFunction(() => window.__seedApp.App.records.length === 1, undefined, { timeout: 10000 });
    await page.waitForSelector('#ledgerPanel .eq-ok', { timeout: 5000 });
    const ledgerText = await page.locator('#ledgerPanel').innerText();
    assert(ledgerText.includes('守恒核对通过'), '台账面板显示守恒核对通过');
    const toast1 = await page.locator('#toast').innerText();
    assert(/沉降/.test(toast1), `推进 toast 含结算数值：${toast1.slice(0, 60)}`);
    const cellTexts = await page.locator('#gridSvg text.cell-main').allInnerTexts();
    assert(cellTexts.length > 0, 'SVG 地块内绘制落点数值');

    log('浏览器冒烟：反转风向 180° 并推进第 2 轮');
    await page.evaluate(() => {
      const r = document.querySelector('#angleRange');
      r.value = '180';
      r.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('#angleValue').textContent === '180°', undefined, { timeout: 5000 });
    await page.check('#layerDelta');
    await page.click('#stepBtn');
    await page.waitForFunction(() => window.__seedApp.App.records.length === 2, undefined, { timeout: 10000 });
    await page.click('#tabs button[data-tab="attrib"]');
    await page.waitForSelector('#attribPanel table tbody tr', { timeout: 5000 });
    const attribText = await page.locator('#attribPanel').innerText();
    assert(attribText.includes('180') && attribText.includes('核权重'), '归因面板给出 180° 核权重解释');
    assert(attribText.includes('(0,1)'), '归因表含反转下游格 (0,1)');
    const deltaRects = await page.locator('#gridSvg rect[fill^="rgba(196,84,80"], #gridSvg rect[fill^="rgba(47,125,70"]').count();
    assert(deltaRects > 0, `差值热力叠加层绘制 Δ 着色矩形（${deltaRects} 个）`);

    log('浏览器冒烟：点击地块查看详情与当季栖地条件');
    await page.click('#gridSvg .cell-group[data-cell="4,3"]');
    await page.waitForSelector('#cellPanel .habitat-grid', { timeout: 5000 });
    const cellText = await page.locator('#cellPanel').innerText();
    assert(cellText.includes('有效湿度') && cellText.includes('0.06'), '地块详情显示修饰后有效湿度 0.06');

    log('浏览器冒烟：运行边缘格概率校验（4 万抽样）');
    await page.click('#tabs button[data-tab="verify"]');
    await page.waitForSelector('#verifyPanel .verify-badge.pass', { timeout: 60000 });
    const verifyText = await page.locator('#verifyPanel').innerText();
    assert(verifyText.includes('边缘格概率校验通过') && verifyText.includes('40000'), '浏览器内 4 万抽样边缘校验通过');

    log('浏览器冒烟：播放脚本（停在前段即可验证播放机制）');
    await page.click('#playBtn');
    await page.waitForFunction(() => window.__seedApp.App.playing === true, undefined, { timeout: 5000 });
    await page.waitForTimeout(1400);
    await page.click('#playBtn'); // 停止
    await page.waitForFunction(() => window.__seedApp.App.playing === false, undefined, { timeout: 8000 });
    assert(true, '脚本播放/停止机制可用');

    log('浏览器冒烟：另存可编辑副本');
    const editableBefore = new Set(await readdir(EDITABLE_DIR).catch(() => []));
    await page.click('#saveCopyBtn');
    await page.waitForSelector('#copyModal:not(.hidden)', { timeout: 5000 });
    await page.fill('#copyTitleInput', '浏览器冒烟副本');
    await page.click('#copyConfirmBtn');
    await page.waitForFunction(() => {
      const sel = document.querySelector('#scenarioSelect');
      return [...sel.options].some((o) => o.textContent.includes('浏览器冒烟副本'));
    }, undefined, { timeout: 15000 });
    await page.waitForSelector('#toast.show', { timeout: 5000 });
    const toastSave = await page.locator('#toast').innerText();
    assert(/已保存可编辑副本/.test(toastSave), `另存成功 toast：${toastSave.slice(0, 80)}`);
    const editableAfter = await readdir(EDITABLE_DIR).catch(() => []);
    for (const f of editableAfter) {
      if (!editableBefore.has(f) && f.endsWith('.copy.json')) createdCopies.push(path.join(EDITABLE_DIR, f));
    }

    await page.screenshot({ path: path.join(RESULTS_DIR, 'smoke-browser.png'), fullPage: true });
    assert(pageErrors.length === 0, `浏览器无未捕获页面错误（${pageErrors.length}）`);
    const realConsoleErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource/i.test(t));
    assert(realConsoleErrors.length === 0, `浏览器控制台无错误（${realConsoleErrors.length}：${realConsoleErrors.slice(0, 2).join(' | ')}）`);
    return 'passed';
  } catch (err) {
    failures.push(`浏览器冒烟异常: ${err.message}`);
    await page.screenshot({ path: path.join(RESULTS_DIR, 'smoke-browser-error.png'), fullPage: true }).catch(() => {});
    throw err;
  } finally {
    for (const f of createdCopies) await unlink(f).catch(() => {});
    await browser.close();
  }
}

async function main() {
  const { server, base } = await startServer();
  log(`服务器已启动: ${base}/`);
  try {
    await httpSmoke(base);
    const browserResult = await browserSmoke(base);
    log(`浏览器冒烟结果: ${browserResult}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
  if (failures.length) {
    console.error(`\n[smoke] ${failures.length} 项冒烟检查失败`);
    process.exitCode = 1;
  } else {
    console.log('\n[smoke] 全部冒烟检查通过。');
  }
}

main().catch((err) => {
  console.error('[smoke] 脚本异常:', err);
  process.exit(2);
});
