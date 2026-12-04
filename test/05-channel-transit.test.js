import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, step, transitTotal, dormantTotal } from '../src/core/sim.js';
import { buildGrid } from '../src/core/grid.js';
import { loadScenario, preserveOnFailure, approxEqual } from './helpers.js';

// 脚本化序列（个体采样，固定种子）：
// R1 开放通道东风 -> 跨界种子进入在途，当轮 B 侧无沉降；
// R2 关闭通道 -> R1 批次冻结在途中，新跨界被分界拦截；
// R3 重开通道（秋雨）-> 冻结批次投递 B 侧并可休眠/出苗；
// R4 开春 -> 两侧休眠队列继续出苗。
test('关闭跨界通道时保留在途批次，两侧分别核算出苗与休眠（个体采样）', async () => {
  const sc = await loadScenario('channel-transit-two-sides.json');
  const grid = buildGrid(sc);
  let state, r1, r2, r3, r4;
  await preserveOnFailure('channel-transit-individual', async () => {
    state = createState(sc, { seed: 7701 });

    r1 = step(state, sc, { method: 'individual', angleDeg: 0, radius: 1.1, channels: { CH1: true } });
    const t1 = transitTotal(state);
    assert.ok(t1 > 0, 'R1 东风应产生跨界在途批次');
    assert.equal(r1.sideTotals.B.settled, 0, '在途批次当轮不投递，B 侧沉降应为 0');
    assert.ok(r1.sideTotals.A.settled > 0, 'A 侧本地落种应有沉降');
    console.log(`  [channel] R1 在途 ${t1}，A 侧沉降 ${r1.sideTotals.A.settled}`);

    r2 = step(state, sc, { angleDeg: 0, channels: { CH1: false } });
    assert.equal(r2.frozenTransit, t1, 'R2 投递阶段应冻结 R1 的整批在途种子');
    assert.ok(approxEqual(transitTotal(state), t1), '关闭通道后在途总量必须保持不变（留一批在途中）');
    assert.equal(r2.sideTotals.B.settled, 0, '通道关闭期间 B 侧仍无新投递');
    assert.ok((r2.ledger.byReason['divider-blocked'] ?? 0) > 0, '关闭后新的跨界尝试应记为分界拦截流失');
    // 两侧统计对象始终同时给出出苗与未解除休眠数量
    for (const side of ['A', 'B']) {
      assert.ok('emerged' in r2.sideTotals[side] && 'dormant' in r2.sideTotals[side]);
    }
    console.log(`  [channel] R2 冻结 ${r2.frozenTransit}，在途 ${transitTotal(state)}，A 出苗 ${r2.sideTotals.A.emerged} 休眠 ${r2.sideTotals.A.dormant}，B 出苗 ${r2.sideTotals.B.emerged} 休眠 ${r2.sideTotals.B.dormant}`);

    r3 = step(state, sc, { angleDeg: 0, channels: { CH1: true } });
    assert.ok(approxEqual(r3.deliveredTransit, t1), 'R3 重开后冻结批次应全部投递');
    assert.ok(r3.sideTotals.B.settled > 0, '重开后 B 侧应收到投递种子');
    // B 侧身份恒等：沉降 = 出苗 + 当前休眠
    const B = r3.sideTotals.B;
    assert.ok(approxEqual(B.settled, B.emerged + B.dormant, 1e-6), `B 侧沉降细分不平 ${JSON.stringify(B)}`);
    assert.ok(r3.ledger.ok);
    console.log(`  [channel] R3 投递 ${r3.deliveredTransit}，B 侧 沉降 ${B.settled} 出苗 ${B.emerged} 休眠 ${B.dormant}`);

    r4 = step(state, sc, { angleDeg: 0 });
    assert.ok(r4.ledger.ok);
    const B4 = r4.sideTotals.B;
    const A4 = r4.sideTotals.A;
    assert.ok(approxEqual(B4.settled, B4.emerged + B4.dormant, 1e-6));
    assert.ok(approxEqual(A4.settled, A4.emerged + A4.dormant, 1e-6));
    console.log(`  [channel] R4 两侧 -> A: 出苗 ${A4.emerged}/休眠 ${A4.dormant}；B: 出苗 ${B4.emerged}/休眠 ${B4.dormant}；在途 ${r4.ledger.inTransit}`);

    // 全局恒等式
    const L = r4.ledger;
    assert.ok(approxEqual(L.produced, L.settled + L.lost + L.inTransit, 1e-8));
    assert.ok(dormantTotal(state) >= 0);
  }, () => ({ state, records: [r1, r2, r3, r4].filter(Boolean) }));
});

test('同一通道序列用守恒分摊：分数数量下在途冻结与投递同样精确守恒', async () => {
  const sc = await loadScenario('channel-transit-two-sides.json');
  let state;
  await preserveOnFailure('channel-transit-allocation', async () => {
    state = createState(sc, { seed: 7701 });
    const r1 = step(state, sc, { method: 'allocation', angleDeg: 0, radius: 1.1, channels: { CH1: true } });
    const t1 = transitTotal(state);
    assert.ok(t1 > 0);
    const r2 = step(state, sc, { angleDeg: 0, channels: { CH1: false } });
    assert.ok(approxEqual(r2.frozenTransit, t1, 1e-9));
    assert.ok(approxEqual(transitTotal(state), t1, 1e-9));
    assert.ok(r2.ledger.ok);
    const r3 = step(state, sc, { angleDeg: 0, channels: { CH1: true } });
    assert.ok(approxEqual(r3.deliveredTransit, t1, 1e-9));
    assert.ok(r3.ledger.ok);
    // 分摊模式下总量恰为 4*60=240（脚本只跑 3 轮这里）
    assert.ok(approxEqual(r3.ledger.produced, 180, 1e-9));
    assert.ok(approxEqual(r3.ledger.residual, 0, 1e-9));
  }, () => ({ state }));
});
