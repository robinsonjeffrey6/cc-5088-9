import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, step, runScript } from '../src/core/sim.js';
import {
  buildHandGrid,
  handKernelTable,
  handPlanSource,
  handCrossBoundaryProbabilities,
} from './support/hand-model.js';
import {
  loadScenario,
  loadKnownValues,
  preserveOnFailure,
  approxEqual,
} from './helpers.js';

const TIDE = 'tide-channel-dormancy.json';
const TIDE_SEED = 880011;

// 手算小网格：核概率归一、终态权重归一、固定风序列 + 自带种子可复现。
// 全部走独立手算模型（test/support/hand-model.js），不依赖生产 kernel/rng。
test('手算小网格：风偏核与终态权重归一、零半径退化、固定风序列可复现', async () => {
  const sc = await loadScenario(TIDE);
  const handGrid = buildHandGrid(sc);
  let state, records;
  await preserveOnFailure('hand-kernel-normalised', async () => {
    for (const angle of [0, 45, 90, 180, 270, 315]) {
      for (const radius of [0, 0.5, 1.2, 2.4]) {
        const tbl = handKernelTable(angle, radius);
        assert.ok(approxEqual(tbl.sum, 1, 1e-12), `angle=${angle} R=${radius} 手算核权重和 ${tbl.sum} != 1`);
        assert.ok(tbl.offsets.every((o) => o.w >= 0), '核权重必须非负');
        if (radius === 0) assert.deepEqual(tbl.offsets, [{ dx: 0, dy: 0, w: 1 }], '零半径退化为源点');
      }
    }
    for (const open of [true, false]) {
      const plan = handPlanSource(handGrid, handGrid.sources[0], { angleDeg: 0, radius: 1.2, channels: { CH1: open } });
      const total = plan.terminals.reduce((s, t) => s + t.weight, 0);
      assert.ok(approxEqual(total, 1, 1e-12), `通道开放=${open} 时终态权重和 ${total} != 1`);
    }
    ({ state, records } = runScript(sc, sc.demoScript));
    const again = runScript(sc, sc.demoScript);
    assert.deepEqual(
      records.map((r) => [r.roundGrid, r.ledger.settled, r.ledger.dormant, r.ledger.inTransit, r.ledger.lost]),
      again.records.map((r) => [r.roundGrid, r.ledger.settled, r.ledger.dormant, r.ledger.inTransit, r.ledger.lost])
    );
    console.log('  [hand] 潮通道脚本 6 轮固定风序列可复现，终态在途', records.at(-1).ledger.inTransit);
  }, () => ({ state, records }));
});

// 相同当前地块总量、两种去向：同种子下把同一潮的通道开/闭各跑一次。
// 逐格落点完全一致，但开放分支的一批跨界质量合法留在在途（休眠态待投递），
// 闭合分支把同一批质量记为分界流出。
test('相同地块总量、不同去向：开通道留下在途/休眠，闭通道计为分界流出', async () => {
  const sc = await loadScenario(TIDE);
  let rOpen, rClosed;
  await preserveOnFailure('dormant-vs-outflow-fixture', async () => {
    const stateOpen = createState(sc, { seed: TIDE_SEED });
    const stateClosed = createState(sc, { seed: TIDE_SEED });
    const cfgBase = { method: 'individual', angleDeg: 0, radius: 1.2 };
    rOpen = step(stateOpen, sc, { ...cfgBase, channels: { CH1: true } });
    rClosed = step(stateClosed, sc, { ...cfgBase, channels: { CH1: false } });

    // 当前地块总量完全相同：逐格落点无差异。
    const ids = new Set([...Object.keys(rOpen.roundGrid), ...Object.keys(rClosed.roundGrid)]);
    for (const id of ids) {
      assert.ok(approxEqual(rOpen.roundGrid[id] ?? 0, rClosed.roundGrid[id] ?? 0, 1e-9),
        `同种子逐格落点应一致: 格 ${id} 开=${rOpen.roundGrid[id] ?? 0} 闭=${rClosed.roundGrid[id] ?? 0}`);
    }
    assert.equal(rOpen.ledger.settled, rClosed.ledger.settled, '两侧沉降总量应相同');
    assert.equal(rOpen.ledger.produced, rClosed.ledger.produced, '总播散数相同');

    // 去向不同：开放通道把跨界质量留在在途（合法休眠态），闭合把同量记成分界流出。
    const transitOpen = rOpen.ledger.inTransit;
    const blockedOpen = rOpen.ledger.byReason['divider-blocked'] ?? 0;
    const blockedClosed = rClosed.ledger.byReason['divider-blocked'] ?? 0;
    assert.ok(transitOpen > 0, '开放通道应产生在途批次');
    assert.equal(rClosed.ledger.inTransit, 0, '闭合通道不应有在途');
    assert.ok(approxEqual(transitOpen + blockedOpen, blockedClosed, 1e-9),
      `同一批跨界质量：开=在途+拦截 ${transitOpen + blockedOpen}，闭=全部拦截 ${blockedClosed}`);
    // 越界核尾与通道开合无关，两分支都可单独计数。
    assert.ok(approxEqual(
      rOpen.ledger.byReason['out-of-bounds'] ?? 0,
      rClosed.ledger.byReason['out-of-bounds'] ?? 0, 1e-9), '越界核尾与开合无关');
    assert.ok(rOpen.ledger.ok && rClosed.ledger.ok);
    console.log(`  [dormant/outflow] R1 沉降 ${rOpen.ledger.settled}；开 在途=${transitOpen} 拦截=${blockedOpen}，闭 拦截=${blockedClosed}`);
  }, () => ({ records: [rOpen, rClosed].filter(Boolean) }));
});

// 让两套夹具分别漏掉两类去向：漏休眠 / 漏流出，各在后续萌发位置或流出计数上失败。
test('漏休眠 / 漏流出的两套夹具：无法解释相同的当前地块总量，须靠萌发位置与流出计数区分', async () => {
  const sc = await loadScenario('wind-reversal-around-seeding.json');

  // 两条分支：R1 通道开 vs 关，其余步骤相同（R2/R3 沿用同一通道状态）。
  const branchOpen = runScript(sc, sc.demoScript);
  const stepsClosed = sc.demoScript.steps.map((s, i) =>
    i === 0 ? { name: s.name, patch: { ...s.patch, channels: { CH1: false } } } : s);
  const branchClosed = runScript(sc, { ...sc.demoScript, steps: stepsClosed });

  await preserveOnFailure('fixtures-omit-dormant-and-outflow', async () => {
    // 1) 当前地块总量（R1 逐格落点）完全相同。
    const ids = new Set([...Object.keys(branchOpen.records[0].roundGrid), ...Object.keys(branchClosed.records[0].roundGrid)]);
    for (const id of ids) {
      assert.ok(approxEqual(branchOpen.records[0].roundGrid[id] ?? 0, branchClosed.records[0].roundGrid[id] ?? 0, 1e-9),
        `R1 逐格落点应一致: 格 ${id}`);
    }

    // 2) 夹具甲：漏休眠去向（只计已出苗的质量）。R1 两端出苗都为 0，两分支无法区分，且远小于沉降。
    const emergedOpen = branchOpen.state.germinations.filter((g) => g.round === 1).reduce((s, g) => s + g.count, 0);
    const emergedClosed = branchClosed.state.germinations.filter((g) => g.round === 1).reduce((s, g) => s + g.count, 0);
    assert.equal(emergedOpen, 0, 'R1 尚未解眠（minAge=1），已出苗质量应为 0');
    assert.equal(emergedClosed, 0, '闭合分支 R1 也未解眠');
    assert.ok(emergedOpen < branchOpen.records[0].ledger.settled, '漏休眠夹具少计了沉降中的休眠部分');
    assert.equal(emergedOpen, emergedClosed, '漏休眠夹具对两分支给出相同结果 → 无法区分');

    // 3) 夹具乙：漏流出去向（只计沉降）。两分支沉降完全相同，同样无法区分，且小于播散总数。
    const settledOpen = branchOpen.records[0].ledger.settled;
    const settledClosed = branchClosed.records[0].ledger.settled;
    assert.equal(settledOpen, settledClosed, '漏流出夹具对两分支给出相同结果 → 无法区分');
    assert.ok(settledOpen < branchOpen.records[0].ledger.produced, '漏流出夹具少计了流向地图外的质量');

    // 4) 用“下一季真正萌发的位置”区分：开放分支在 R2 投递后使 B 侧萌发，闭合分支从不。
    const splitX = buildHandGrid(sc).splitX;
    const B = (g) => g.side === 'B';
    const germOpenB = branchOpen.state.germinations.filter(B).reduce((s, g) => s + g.count, 0);
    const germClosedB = branchClosed.state.germinations.filter(B).reduce((s, g) => s + g.count, 0);
    assert.ok(germOpenB > 0, `开放分支下一季应在 B 侧（x>=${splitX}）真正萌发`);
    assert.equal(germClosedB, 0, '闭合分支不应有 B 侧萌发');

    // 5) 用“流出计数”区分：闭合分支把跨界质量全部计为流出，累计流失更多。
    const lostOpen = branchOpen.records.at(-1).ledger.lost;
    const lostClosed = branchClosed.records.at(-1).ledger.lost;
    assert.ok(lostClosed > lostOpen, `闭合分支累计流失 ${lostClosed} 应多于开放分支 ${lostOpen}`);
    assert.ok(branchOpen.records.at(-1).ledger.ok && branchClosed.records.at(-1).ledger.ok);
    console.log(`  [fixtures] 漏休眠=${emergedOpen}/${emergedClosed} 漏流出=${settledOpen}/${settledClosed}；B 侧萌发 开=${germOpenB} 闭=${germClosedB}；流失 开=${lostOpen} 闭=${lostClosed}`);
  }, () => ({ state: branchOpen.state, records: branchOpen.records }));
});

// 保留导致断言失败的种子：故意把已知真值改错，让守恒断言失败，并把种子与局部结果写到 test-results。
test('失败种源保留：错位已知真值使断言失败，种子与局部结果落盘', async () => {
  const sc = await loadScenario(TIDE);
  const name = 'dormant-vs-outflow-bad-knowntruth';
  await preserveOnFailure(name, async () => {
    const kv = await loadKnownValues('tide-channel-dormancy');
    const expected = kv.rounds[0].ledger.inTransit + 5; // 故意错位
    const state = createState(sc, { seed: kv.seed });
    const r1 = step(state, sc, sc.demoScript.steps[0].patch);
    assert.equal(r1.ledger.inTransit, expected,
      `已知真值被改错时应失败：实际在途 ${r1.ledger.inTransit}，期望(错) ${expected}`);
  }, async () => {
    const kv = await loadKnownValues('tide-channel-dormancy');
    const state = createState(sc, { seed: kv.seed });
    const r1 = step(state, sc, sc.demoScript.steps[0].patch);
    return { state, records: [r1], extra: { seed: kv.seed, expectedInTransit: kv.rounds[0].ledger.inTransit + 5, actualInTransit: r1.ledger.inTransit } };
  }).then(
    () => { throw new Error('该用例应失败以验证种子保留机制'); },
    (err) => {
      assert.match(String(err.message), /已知真值被改错|应失败/);
      console.log('  [failure-seed] 已按预期失败并保留种子工件');
    }
  );
});

// 独立核验跨界概率：通道开/闭下经通道的在途概率、被拦截概率、本地沉降与越界核尾。
test('跨界概率独立核验：通道开/闭的在途与拦截概率、本地沉降与越界核尾互不串扰', async () => {
  const sc = await loadScenario(TIDE);
  const handGrid = buildHandGrid(sc);
  const src = handGrid.sources[0];
  await preserveOnFailure('cross-boundary-probability', async () => {
    const open = handCrossBoundaryProbabilities(handGrid, src, { angleDeg: 0, radius: 1.2, channels: { CH1: true } });
    const closed = handCrossBoundaryProbabilities(handGrid, src, { angleDeg: 0, radius: 1.2, channels: { CH1: false } });
    const sumOf = (p) => p.landed + p.transit + p.dividerBlocked + Object.values(p.otherLoss).reduce((s, v) => s + v, 0);
    assert.ok(approxEqual(sumOf(open), 1, 1e-12), `开放通道终态概率和 ${sumOf(open)} != 1`);
    assert.ok(approxEqual(sumOf(closed), 1, 1e-12), `闭合通道终态概率和 ${sumOf(closed)} != 1`);

    assert.equal(closed.transit, 0, '闭合通道不应有在途概率');
    assert.ok(approxEqual(open.transit + open.dividerBlocked, closed.dividerBlocked, 1e-12),
      '闭合把原有在途概率并入拦截');
    assert.ok(approxEqual(open.landed, closed.landed, 1e-12), '本地沉降概率与开合无关');
    assert.ok(approxEqual(open.otherLoss['out-of-bounds'] ?? 0, closed.otherLoss['out-of-bounds'] ?? 0, 1e-12),
      '越界核尾与开合无关');

    // 逐位移独立求和，闭合时同一分界行的全部跨界位移都记拦截。
    let dividerMass = 0;
    for (const o of handPlanSource(handGrid, src, { angleDeg: 0, radius: 1.2, channels: { CH1: false } }).outcomes) {
      if (o.route.kind === 'loss' && o.route.reason === 'divider-blocked') dividerMass += o.w;
    }
    assert.ok(approxEqual(dividerMass, closed.dividerBlocked, 1e-12), `逐位移拦截和 ${dividerMass} != ${closed.dividerBlocked}`);
    console.log(`  [cross-boundary] 开 在途=${open.transit.toFixed(4)} 拦截=${open.dividerBlocked.toFixed(4)} 越界=${(open.otherLoss['out-of-bounds'] ?? 0).toFixed(4)}；闭 拦截=${closed.dividerBlocked.toFixed(4)}`);
  });
});

// 次年解眠次序：minAgeSeasons=1 ⇒ 每批种子出生次季整批解眠，解眠次序严格按出生轮次。
test('次年解眠次序：R2 只解眠 R1 出生的批次，R3 只解眠 R2 出生的批次，且与手算真值一致', async () => {
  const sc = await loadScenario('wind-reversal-around-seeding.json');
  const kv = await loadKnownValues('wind-reversal-around-seeding');
  let state, records;
  await preserveOnFailure('green-up-order-by-born-round', async () => {
    ({ state, records } = runScript(sc, sc.demoScript));
    const bornRoundOf = (cohortId) => Number(cohortId.split('-r')[1].split('-')[0]);
    const r2Born = [...new Set(records[1].germinations.map((g) => bornRoundOf(g.cohortId)))];
    const r3Born = [...new Set(records[2].germinations.map((g) => bornRoundOf(g.cohortId)))];
    assert.deepEqual(r2Born, [1], `R2 只应解眠 R1 出生的批次，实际 ${r2Born}`);
    assert.deepEqual(r3Born, [2], `R3 只应解眠 R2 出生的批次，实际 ${r3Born}`);

    const r1Settled = records[0].ledger.settled;
    const r2Emerged = records[1].germinations.reduce((s, g) => s + g.count, 0);
    const r3Emerged = records[2].germinations.reduce((s, g) => s + g.count, 0);
    assert.ok(approxEqual(r2Emerged, r1Settled, 1e-9), `R2 解眠 ${r2Emerged} 应等于 R1 沉降 ${r1Settled}`);

    for (let i = 0; i < records.length; i++) {
      const got = records[i].germinations.reduce((s, g) => s + g.count, 0);
      const want = kv.rounds[i].germinations.reduce((s, g) => s + g.count, 0);
      assert.ok(approxEqual(got, want, 1e-9), `R${i + 1} 解眠总量 ${got} != 手算真值 ${want}`);
    }
    console.log(`  [green-up] R2 解眠 ${r2Emerged}（全部生于 R1），R3 解眠 ${r3Emerged}（全部生于 R2）`);
  }, () => ({ state, records }));
});

// 反转解眠次序的已知真值：篡改次序后断言失败并保留触发工件（演示真值灵敏度）。
test('反转解眠次序的已知真值：篡改后面按出生轮次的断言失败并保留工件', async () => {
  const sc = await loadScenario('wind-reversal-around-seeding.json');
  const name = 'green-up-order-inverted-knowntruth';
  await preserveOnFailure(name, async () => {
    const kv = await loadKnownValues('wind-reversal-around-seeding');
    const inverted = structuredClone(kv);
    const total = inverted.rounds[1].germinations.reduce((s, g) => s + g.count, 0);
    inverted.rounds[1].germinationByBornRound = { 2: total };
    const { records } = runScript(sc, sc.demoScript);
    const bornRoundOf = (cohortId) => Number(cohortId.split('-r')[1].split('-')[0]);
    const actualBorn = [...new Set(records[1].germinations.map((g) => bornRoundOf(g.cohortId)))];
    const wantedBorn = Object.keys(inverted.rounds[1].germinationByBornRound).map(Number);
    assert.deepEqual(actualBorn, wantedBorn, '篡改后的解眠次序应按断言失败');
  }, async () => {
    const { records } = runScript(sc, sc.demoScript);
    return { records, extra: { mutatedRound: 2, mutatedBornRound: 2 } };
  }).then(
    () => { throw new Error('该用例应失败以演示次序真值灵敏度'); },
    (err) => {
      assert.match(String(err.message), /篡改后的解眠次序|应失败/);
      console.log('  [green-up-mutation] 篡改次序真值后断言按预期失败并保留工件');
    }
  );
});
