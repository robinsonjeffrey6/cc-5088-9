import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from '../server.js';
import { EDITABLE_DIR } from '../src/node/scenario-store.js';

test('静态服务器与场景 API：视图、核心模块、场景列表、副本保存闭环', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const createdFiles = [];
  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const list = await fetch(`${base}/api/scenarios`).then((r) => r.json());
    const ids = list.scenarios.map((s) => s.id);
    assert.ok(ids.includes('reversible-wind-field'), '场景列表应含主场景');
    assert.ok(ids.includes('reversible-wind-field-editable'), '场景列表应含工程内可编辑副本');
    assert.ok(list.scenarios.some((s) => s.editable));

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.ok(html.includes('生态关卡视图'));
    assert.ok(html.includes('/web/app.js'));

    const appJs = await fetch(`${base}/web/app.js`).then((r) => r.text());
    assert.ok(appJs.includes('explainRoundChange'));
    const core = await fetch(`${base}/core/sim.js`).then((r) => r.text());
    assert.ok(core.includes('ledgerCheck'));

    const scJson = await fetch(`${base}/scenarios/reversible-wind-field.json`).then((r) => r.json());
    assert.equal(scJson.id, 'reversible-wind-field');

    // 保存可编辑副本闭环
    const payload = {
      id: 'server-selftest-copy',
      title: '服务器自测副本',
      scenario: { id: 'server-selftest-copy', title: '服务器自测副本', grid: { cols: 2, rows: 2, layout: ['SS', '..'] }, seasons: [{ name: 's', moisture: 0.5, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } }] },
    };
    const saved = await fetch(`${base}/api/scenarios/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.ok(saved.fileName.endsWith('.copy.json'));
    createdFiles.push(path.join(EDITABLE_DIR, saved.fileName));

    const copyBack = await fetch(`${base}/${saved.relPath}`).then((r) => r.json());
    assert.equal(copyBack.id, 'server-selftest-copy');
    assert.equal(copyBack.editable, true);

    // 路径穿越被拒
    const traversal = await fetch(`${base}/scenarios/../../package.json`);
    assert.ok([404, 403].includes(traversal.status));
  } finally {
    for (const f of createdFiles) {
      await unlink(f).catch(() => {});
    }
    await new Promise((resolve) => server.close(resolve));
  }
});
