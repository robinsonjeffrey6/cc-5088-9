import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript } from '../src/core/sim.js';
import { explainRoundChange, reversalWeightCheck } from '../src/core/attribution.js';
import { buildGrid } from '../src/core/grid.js';
import { loadScenario, preserveOnFailure } from './helpers.js';

test('落点统计格：逐轮快照与事件流独立重算完全一致（主场景脚本）', async () => {
  const sc = await loadScenario('reversible-wind-field.json');
  const grid = buildGrid(sc);
  let state, records;
  await preserveOnFailure('stats-grid-independent', async () => {
    ({ state, records } = runScript(sc, sc.demoScript));
    for (const r of records) {
      // 用本轮事件独立汇总 roundGrid
      const roundFromEvents = {};
      for (const ev of state.landings.filter((e) => e.round === r.round)) {
        roundFromEvents[ev.cellId] = (roundFromEvents[ev.cellId] ?? 0) + ev.amount;
      }
      for (const [id, v] of Object.entries(r.roundGrid)) {
        assert.ok(Math.abs(v - (roundFromEvents[id] ?? 0)) <= 1e-9, `R${r.round} roundGrid ${id}`);
      }
      // 累计统计格 = 累计事件
      const cum = {};
      for (const ev of state.landings.filter((e) => e.round <= r.round)) {
        cum[ev.cellId] = (cum[ev.cellId] ?? 0) + ev.amount;
      }
      for (const cell of grid.cellList) {
        assert.ok(Math.abs(r.statsGrid[cell.id].landed - (cum[cell.id] ?? 0)) <= 1e-9,
          `R${r.round} statsGrid ${cell.id}`);
      }
    }
  }, () => ({ state, records }));
});

test('风向反转归因：统计格差值指向新风向下游，原因文本含核权重变化', async () => {
  const sc = await loadScenario('reversible-wind-field.json');
  let records;
  await preserveOnFailure('attribution-wind-reversal', async () => {
    ({ records } = runScript(sc, sc.demoScript));
    // R2 东风(0°) -> R3 反转西风(180°)
    const a = explainRoundChange(sc, records[1], records[2]);
    assert.ok(a.changedInputs.some((c) => c.key === 'angleDeg' && c.before === 0 && c.after === 180));
    assert.ok(a.cells.length > 0, '应有逐格差值');
    const westPositive = a.cells.filter((c) => c.delta > 0 && c.x <= 2);
    assert.ok(westPositive.length >= 3, `西风下游 A 侧西缘应多格增加: ${westPositive.map((c) => c.cellId + ':' + c.delta).join(',')}`);
    const top = a.cells[0];
    assert.ok(top.reasons[0].includes('核权重'), '归因原因必须引用核权重');
    assert.ok(top.reasons[0].includes('180'), '原因必须写明风向 0→180');
    // 明确的风向下游格 (0,1)：反转后核权重与落点都应上升，解释方向一致
    const c01 = a.cells.find((c) => c.cellId === '0,1');
    assert.ok(c01 && c01.delta > 0, `(0,1) 应为西风下游增加格: ${JSON.stringify(c01)}`);
    assert.ok(c01.weightAfter > c01.weightBefore, '下游格核权重应随风向反转增大');
    assert.ok(c01.reasons[0].includes('核权重'));
    console.log('  [attrib] headline:', a.headline);
    console.log('  [attrib] top3:', a.cells.slice(0, 3).map((c) => `${c.cellId} Δ${c.delta.toFixed(1)} w ${c.weightBefore.toFixed(3)}->${c.weightAfter.toFixed(3)}`));

    // R3 开放通道 -> R4 关闭通道：归因识别通道输入变化与冻结批次
    const b = explainRoundChange(sc, records[2], records[3]);
    assert.ok(b.changedInputs.some((c) => c.key === 'channels.CH1' && c.before === true && c.after === false));
    assert.equal(records[3].frozenTransit, 4, 'R4 应冻结 R3 末的 4 粒在途');
    assert.ok(records[3].ledger.inTransit === 4);
  }, () => ({ records }));
});

test('归因可解释半径变化与办法切换', async () => {
  const sc = await loadScenario('radius-zero-edge-cells.json');
  const { records } = runScript(sc, sc.demoScript);
  // R1 半径0 分摊 -> R2 半径1.6 且打开边缘格
  const a = explainRoundChange(sc, records[0], records[1]);
  const keys = a.changedInputs.map((c) => c.key);
  assert.ok(keys.includes('radius'));
  assert.ok(keys.includes('edgeCellsOpen'));
  // R1→R2 同时改了风向/半径/边缘格，半径解释可能不在 reasons[0]
  assert.ok(a.cells.some((c) => c.reasons.some((r) => r.includes('播散半径'))),
    '归因原因中应包含半径变化的核权重解释');
  assert.ok(a.cells.some((c) => c.reasons.some((r) => r.includes('边缘格'))),
    '归因原因中应包含边缘格开放解释');
  // 核反转对称性工具本身可用
  const grid = buildGrid(sc);
  assert.ok(reversalWeightCheck(sc, grid.sourceCells[0], 45, 1.6).symmetric);
});
