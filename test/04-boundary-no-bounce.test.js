import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript, createState, step, ledgerCheck } from '../src/core/sim.js';
import { buildGrid } from '../src/core/grid.js';
import { loadScenario, preserveOnFailure } from './helpers.js';

test('风从不透水边界吹回：水界只产生流失，风向反转后下游分布整体翻转且无反射', async () => {
  const sc = await loadScenario('impermeable-boundary-no-bounce.json');
  const grid = buildGrid(sc);
  await preserveOnFailure('no-bounce-end-to-end', async () => {
    const { state, records } = runScript(sc, sc.demoScript);
    const r1 = records[0];
    const r2 = records[1];
    // R1 正南风直指南侧整行水面
    assert.equal(r1.input.angleDeg, 90);
    const reasons = r1.ledger.byReason;
    assert.ok((reasons.impermeable ?? 0) > 0, '应有种子落到水面被记为不透水流失');
    assert.ok((reasons['out-of-bounds'] ?? 0) > 0, '应有种子越过外缘记为越界损失');
    assert.ok(r1.ledger.ok);

    // 不透水的南侧水行 y=2 在任何一轮都没有沉降格：撞界即流失，不会被“吹回”到任何土壤格
    for (const r of records) {
      for (const id of Object.keys(r.statsGrid)) {
        const cell = grid.cells.get(id);
        if (cell.terrain !== 'soil') assert.equal(r.statsGrid[id].landed, 0, `非土壤格 ${id} 不应有沉降`);
      }
    }
    for (const ev of state.losses.filter((e) => e.reason === 'impermeable')) {
      assert.ok(ev.cellId, '不透水流失应带目标格');
      assert.equal(grid.cells.get(ev.cellId).terrain, 'water');
    }

    // 方向翻转对照：R1 向南时北缘 y=0 的本轮落点只是核反向尾（6）；
    // R2 向北（270°）时北缘成为下游，本轮落点 49，分布随风向翻转而非被边界反弹。
    const northRow = (r) => Object.entries(r.roundGrid)
      .filter(([id]) => grid.cells.get(id).y === 0)
      .reduce((s, [, v]) => s + v, 0);
    assert.equal(northRow(r1), 6);
    assert.ok(northRow(r2) > northRow(r1) * 4, `反转后北缘下游落点应显著增加: ${northRow(r1)} -> ${northRow(r2)}`);
    // R2 输入确为反转正北，且两轮台账均守恒
    assert.equal(r2.input.angleDeg, 270);
    assert.ok(r2.ledger.ok);
    assert.ok(ledgerCheck(state).ok);
    console.log('  [no-bounce] R1 流失构成', JSON.stringify(r1.ledger.byReason), '北缘本轮落点', northRow(r1), '-> R2', northRow(r2));
  }, () => ({ state, records }));
});

test('内联三面水界网格：大样本下无反射、守恒、去向全部可解释', async () => {
  const inline = {
    id: 'inline-no-bounce',
    seed: 5,
    sourceProduction: 600,
    defaults: { method: 'individual', angleDeg: 90, radius: 0.5 },
    grid: {
      cols: 3,
      rows: 3,
      splitX: null,
      layout: ['~~~', '.S.', '~~~'],
      channels: [],
    },
    seasons: [{ name: '春', moisture: 0.8, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } }],
  };
  await preserveOnFailure('no-bounce-inline', async () => {
    const grid = buildGrid(inline);
    const state = createState(inline, { seed: 5 });
    const r = step(state, inline, { angleDeg: 90, radius: 0.5, method: 'individual' });
    assert.ok(r.ledger.ok);
    // 只有源行 y=1 的三个土壤格可能收到种子
    for (const id of Object.keys(state.cellLedger)) {
      assert.equal(grid.cells.get(id).y, 1);
    }
    // 大量种子撞水/越界，且没有任何反射到 y=0 的路径
    assert.ok(r.ledger.lost > 0);
    const total = r.ledger.settled + r.ledger.lost + r.ledger.inTransit;
    assert.ok(Math.abs(total - r.ledger.produced) < 1e-9);
  }, () => ({ state }));
});
