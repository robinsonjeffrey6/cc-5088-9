import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript, createState, step, ledgerCheck } from '../src/core/sim.js';
import {
  loadScenario,
  loadReference,
  gridOf,
  assertStatsGridMatchesEvents,
  preserveOnFailure,
  approxEqual,
} from './helpers.js';

const SCENARIO_FILES = [
  'reversible-wind-field.json',
  'channel-transit-two-sides.json',
  'impermeable-boundary-no-bounce.json',
  'radius-zero-edge-cells.json',
  'editable/reversible-wind-field.editable.json',
  'tide-channel-dormancy.json',
  'wind-reversal-around-seeding.json',
];

test('所有内置场景的脚本运行：每轮守恒恒等式成立且统计格可由事件流独立重算', async () => {
  for (const rel of SCENARIO_FILES) {
    let state, records, sc, grid;
    await preserveOnFailure(`conservation-${rel}`, async () => {
      sc = await loadScenario(rel);
      grid = gridOf(sc);
      ({ state, records } = runScript(sc, sc.demoScript));
      for (const r of records) {
        assert.ok(r.ledger.ok, `${sc.id} R${r.round} 台账不平: ${JSON.stringify(r.ledger)}`);
        assert.ok(Math.abs(r.ledger.residual) <= 1e-7, `${sc.id} R${r.round} P-S-L-T 残差 ${r.ledger.residual}`);
        assert.ok(Math.abs(r.ledger.settledResidual) <= 1e-7, `${sc.id} R${r.round} S-E-D 残差 ${r.ledger.settledResidual}`);
        // 落点统计格单独核算：用截至该轮的事件流独立累计，对照该轮快照
        const cum = new Map();
        for (const ev of state.landings.filter((e) => e.round <= r.round)) {
          cum.set(ev.cellId, (cum.get(ev.cellId) ?? 0) + ev.amount);
        }
        for (const cell of grid.cellList) {
          const g = r.statsGrid[cell.id];
          const fromEvents = cum.get(cell.id) ?? 0;
          assert.ok(approxEqual(g.landed, fromEvents, 1e-7), `${sc.id} R${r.round} 统计格 ${cell.id} 不一致: ${g.landed} vs ${fromEvents}`);
        }
      }
      // 最终再用事件流重算整份台账格
      assertStatsGridMatchesEvents(state, grid, `${sc.id} final`);
      const finalCheck = ledgerCheck(state);
      assert.ok(finalCheck.ok, `${sc.id} 最终台账不平`);
    }, () => ({ state, records, extra: { scenario: rel } }));
  }
});

test('两种播散办法在随机配置下都严格守恒（含风向反转/半径 0/通道开关）', async () => {
  const sc = await loadScenario('reversible-wind-field.json');
  const grid = gridOf(sc);
  const configs = [
    { method: 'individual', angleDeg: 0, radius: 1.2, channels: { CH1: true, CH2: true } },
    { method: 'individual', angleDeg: 180, radius: 0.6, channels: { CH1: false, CH2: true } },
    { method: 'individual', angleDeg: 90, radius: 0, channels: { CH1: true, CH2: false } },
    { method: 'allocation', angleDeg: 0, radius: 1.2, channels: { CH1: true, CH2: true } },
    { method: 'allocation', angleDeg: 270, radius: 2.4, channels: { CH1: false, CH2: false } },
    { method: 'allocation', angleDeg: 45, radius: 0, edgeCellsOpen: true },
  ];
  for (let i = 0; i < configs.length; i++) {
    let state;
    await preserveOnFailure(`fuzz-conservation-${i}`, async () => {
      state = createState(sc, { seed: 1000 + i });
      for (let round = 0; round < 4; round++) {
        const patch = { ...configs[i], angleDeg: (configs[i].angleDeg + round * 37) % 360 };
        const r = step(state, sc, patch);
        assert.ok(r.ledger.ok, `配置${i} R${round + 1} 不平 ${JSON.stringify(r.ledger)}`);
        assertStatsGridMatchesEvents(state, grid, `cfg${i} R${round + 1}`);
        // 个体模式必须是整数粒；分摊模式允许小数且总量精确
        if (patch.method === 'individual') {
          assert.ok(Number.isInteger(state.totals.produced));
          assert.ok(Number.isInteger(state.totals.settled + state.totals.lost + state.transit.reduce((s, t) => s + t.count, 0)));
        }
      }
    }, () => ({ state, extra: { config: configs[i] } }));
  }
});

test('同种子同脚本的个体采样结果逐轮完全可复现', async () => {
  const sc = await loadScenario('reversible-wind-field.json');
  const a = runScript(sc, sc.demoScript);
  const b = runScript(sc, sc.demoScript);
  assert.deepEqual(
    a.records.map((r) => [r.roundGrid, r.ledger.produced, r.ledger.settled, r.ledger.lost, r.ledger.inTransit, r.germinations]),
    b.records.map((r) => [r.roundGrid, r.ledger.produced, r.ledger.settled, r.ledger.lost, r.ledger.inTransit, r.germinations])
  );
});

test('参考文件自身的恒等式字段全部 ok', async () => {
  const ref = await loadReference();
  for (const [id, run] of Object.entries(ref.scenarios)) {
    for (const r of run.individual.rounds) {
      assert.ok(r.ledger.ok, `参考值 ${id} R${r.round} 台账不 ok`);
    }
    if (run.allocation) {
      for (const r of run.allocation.rounds) assert.ok(r.ledger.ok, `参考值(分摊) ${id} R${r.round}`);
    }
  }
});
