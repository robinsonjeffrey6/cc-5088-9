import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, step } from '../src/core/sim.js';
import { explainRoundChange } from '../src/core/attribution.js';
import { buildGrid } from '../src/core/grid.js';
import { loadScenario, preserveOnFailure } from './helpers.js';

test('可编辑副本存在且是有效场景，默认输入相对正本有一处已修改', async () => {
  const copy = await loadScenario('editable/reversible-wind-field.editable.json');
  const original = await loadScenario('reversible-wind-field.json');
  assert.equal(copy.copyOf, original.id);
  assert.equal(copy.editable, true);
  assert.notEqual(copy.id, original.id);
  // 副本中的有效输入被改成了南向 90° / 半径 1.5
  assert.equal(copy.defaults.angleDeg, 90);
  assert.equal(copy.defaults.radius, 1.5);
  const grid = buildGrid(copy); // 不抛错即结构有效
  assert.ok(grid.sourceCells.length === 2);
  assert.equal(grid.channels.length, 2);
});

test('在生态关卡视图修改一个有效输入（风向 90→270）后，落点统计格与归因解释变化来源', async () => {
  const sc = await loadScenario('editable/reversible-wind-field.editable.json');
  const grid = buildGrid(sc);
  let state, r1, r2, a;
  await preserveOnFailure('editable-edit-angle-explain', async () => {
    state = createState(sc, { seed: sc.seed });
    // 副本默认输入：南向 90°（春汛）
    r1 = step(state, sc, { method: 'individual', angleDeg: 90, radius: 1.5, channels: { CH1: true, CH2: true }, edgeCellsOpen: false });
    // 操作者在视图里把同一个有效输入改为北向 270°，再推进一轮
    r2 = step(state, sc, { angleDeg: 270, radius: 1.5 });
    assert.ok(r2.ledger.ok);

    a = explainRoundChange(sc, r1, r2);
    const angleChange = a.changedInputs.find((c) => c.key === 'angleDeg');
    assert.ok(angleChange && angleChange.before === 90 && angleChange.after === 270);

    // 用落点统计格验证：北向风的下游是 y=0 北缘行，本轮差值应为正且显著
    const northDelta = a.cells
      .filter((c) => c.y === 0)
      .reduce((s, c) => s + c.delta, 0);
    const southDelta = a.cells
      .filter((c) => c.y === 3)
      .reduce((s, c) => s + c.delta, 0);
    assert.ok(northDelta > southDelta, `北向改动后北缘行差值 ${northDelta} 应大于南缘行 ${southDelta}`);
    assert.ok(a.cells.some((c) => c.reasons[0].includes('90') && c.reasons[0].includes('270') && c.reasons[0].includes('核权重')),
      '归因表必须用核权重解释 90→270 的变化来源');

    // 统计格本身可独立重算
    const { independentlyRecomputeStats } = await import('./helpers.js');
    const recomputed = independentlyRecomputeStats(state);
    for (const cell of grid.cellList) {
      assert.ok(Math.abs(r2.statsGrid[cell.id].landed - (recomputed.landedByCell.get(cell.id) ?? 0)) <= 1e-7);
    }
    console.log('  [editable] 北缘行 Δ合计', northDelta.toFixed(1), '南缘行 Δ合计', southDelta.toFixed(1));
    console.log('  [editable]', a.headline);
  }, () => ({ state, records: [r1, r2], extra: { attribution: a } }));
});

test('修改半径为 0 后统计格退化为源格单点（可编辑副本上的另一个有效输入）', async () => {
  const sc = await loadScenario('editable/reversible-wind-field.editable.json');
  let state, r;
  await preserveOnFailure('editable-radius-zero', async () => {
    state = createState(sc);
    r = step(state, sc, { method: 'allocation', angleDeg: 90, radius: 0 });
    const landedIds = Object.keys(r.roundGrid);
    // 两个种源格 (1,1)/(1,2) 各收 120
    assert.deepEqual(new Set(landedIds), new Set(['1,1', '1,2']));
    assert.equal(r.roundGrid['1,1'], 120);
    assert.equal(r.roundGrid['1,2'], 120);
    assert.ok(r.ledger.ok);
  }, () => ({ state, records: [r] }));
});
