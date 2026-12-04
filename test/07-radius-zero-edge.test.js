import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, step } from '../src/core/sim.js';
import { buildGrid } from '../src/core/grid.js';
import { loadScenario, preserveOnFailure, approxEqual } from './helpers.js';

// 验收条款原序：先把播散半径压到零（基线），再打开边缘格，
// 分别核算沉降、休眠与越界损失，并验证恒等式与统计格。
test('半径归零基线：所有种子留在源格，沉降=休眠，越界损失=0', async () => {
  const sc = await loadScenario('radius-zero-edge-cells.json');
  const grid = buildGrid(sc);
  let state, r1;
  await preserveOnFailure('radius-zero-baseline', async () => {
    state = createState(sc, { seed: 3301 });
    r1 = step(state, sc, { method: 'allocation', radius: 0, angleDeg: 0, edgeCellsOpen: false });
    // 本轮落点统计格只有源格 (2,1)
    assert.deepEqual(Object.keys(r1.roundGrid), ['2,1']);
    assert.equal(r1.roundGrid['2,1'], 100);
    for (const id of grid.edgeCellIds) {
      assert.equal(r1.statsGrid[id].landed, 0, `零半径不应有边缘格落点 ${id}`);
    }
    const L = r1.ledger;
    assert.equal(L.produced, 100);
    assert.equal(L.settled, 100, '沉降');
    assert.equal(L.dormant, 100, '干季全部休眠');
    assert.equal(L.emerged, 0);
    assert.equal(L.lost, 0, '零半径无越界/损失');
    assert.equal(L.inTransit, 0);
    assert.ok(L.ok);
    // 封闭边缘格在零半径下不产生 edge-cell-closed 桶
    assert.equal(L.byReason['edge-cell-closed'], undefined);
  }, () => ({ state, records: [r1] }));
});

test('打开边缘格并恢复半径：沉降/休眠/越界损失三分核算且总量守恒', async () => {
  const sc = await loadScenario('radius-zero-edge-cells.json');
  const grid = buildGrid(sc);
  let state, r1, r2;
  await preserveOnFailure('open-edge-three-way', async () => {
    state = createState(sc, { seed: 3301 });
    r1 = step(state, sc, { method: 'allocation', radius: 0, angleDeg: 0, edgeCellsOpen: false });
    r2 = step(state, sc, { method: 'allocation', radius: 1.6, angleDeg: 45, edgeCellsOpen: true });

    // 打开边缘格后，至少一个外缘格收到沉降
    const edgeLanded = grid.edgeCellIds.reduce((s, id) => s + r2.statsGrid[id].landed, 0);
    assert.ok(edgeLanded > 0, `开放边缘格后外缘格应有沉降，实际 ${edgeLanded}`);
    const openedEdgeHits = grid.edgeCellIds.filter((id) => r2.roundGrid[id] > 0).length;
    assert.ok(openedEdgeHits >= 3, `应有多个边缘格被打开并收到种子，实际 ${openedEdgeHits}`);

    const L = r2.ledger;
    // 三大去向分别核算
    const settled = L.settled;
    const dormant = L.dormant;
    const emerged = L.emerged;
    const oob = L.byReason['out-of-bounds'] ?? 0;
    const otherLoss = L.lost - oob;
    assert.ok(settled > 100, `累计沉降应含 R1 源格 100 + R2 地块沉降，实际 ${settled}`);
    assert.ok(oob > 0, '半径 1.6 下应有核质量越出关卡形成越界损失');
    assert.ok(otherLoss === 0, `边缘格开放后不应有其他损失，实际 ${otherLoss}`);
    // 干季：R1 与 R2 沉降队列均未解除休眠
    assert.ok(dormant > 0, '干季应有休眠数量');
    assert.equal(emerged, 0);
    assert.ok(approxEqual(settled, emerged + dormant, 1e-6), '沉降必须等于出苗+休眠');
    assert.ok(approxEqual(L.produced, settled + L.lost + L.inTransit, 1e-6));
    assert.ok(L.ok);

    // 本轮（R2）单独的三分：本轮播散 100 = 本轮沉降增量 + 本轮流失增量（无在途场景）
    const settledDelta = r2.ledger.settled - r1.ledger.settled;
    const lostDelta = r2.ledger.lost - r1.ledger.lost;
    assert.ok(approxEqual(r2.producedDelta, settledDelta + lostDelta, 1e-6),
      `R2 本轮 ${r2.producedDelta} != 沉降增量 ${settledDelta} + 流失增量 ${lostDelta}`);

    // 统计格可由事件流独立重算
    const { independentlyRecomputeStats } = await import('./helpers.js');
    const recomputed = independentlyRecomputeStats(state);
    for (const cell of grid.cellList) {
      assert.ok(approxEqual(r2.statsGrid[cell.id].landed, recomputed.landedByCell.get(cell.id) ?? 0, 1e-6));
    }
    console.log(`  [edge] R2 边缘格沉降合计 ${edgeLanded.toFixed(2)}，沉降 ${settled.toFixed(2)}（休眠 ${dormant.toFixed(2)}），越界损失 ${oob.toFixed(2)}`);
  }, () => ({ state, records: [r1, r2] }));
});

test('边缘格保持封闭时：指向边缘的核质量记 edge-cell-closed 而非凭空消失', async () => {
  const sc = await loadScenario('radius-zero-edge-cells.json');
  let state, r;
  await preserveOnFailure('edge-closed-accounted', async () => {
    state = createState(sc, { seed: 3301 });
    // 半径 1.6 但边缘格不开放：E 格为封闭土壤，命中即 edge-cell-closed 流失
    r = step(state, sc, { method: 'allocation', radius: 1.6, angleDeg: 45, edgeCellsOpen: false });
    const closedLoss = r.ledger.byReason['edge-cell-closed'] ?? 0;
    assert.ok(closedLoss > 0, '封闭边缘格应产生 edge-cell-closed 流失');
    assert.ok(r.ledger.ok);
    const L = r.ledger;
    assert.ok(approxEqual(L.produced, L.settled + L.lost + L.inTransit, 1e-8));
  }, () => ({ state, records: [r] }));
});
