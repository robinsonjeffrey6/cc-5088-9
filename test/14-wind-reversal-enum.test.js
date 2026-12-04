import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, step, runScript } from '../src/core/sim.js';
import { buildGrid } from '../src/core/grid.js';
import {
  buildHandGrid,
  handKernelTable,
  handCrossBoundaryProbabilities,
  handRun,
  handDiffStats,
} from './support/hand-model.js';
import { explainRoundChange } from '../src/core/attribution.js';
import {
  loadScenario,
  loadKnownValues,
  gridOf,
  preserveOnFailure,
  approxEqual,
} from './helpers.js';

const WIND = 'wind-reversal-around-seeding.json';

// 枚举样例：风向恰在落种前后翻转（0°→180°），独立核验跨界概率与次年解眠次序。
// 绕开生产 kernel/verify，全部用手算枚举（handKernelTable + handCrossBoundaryProbabilities）。
test('风向反转枚举：0°→180° 的跨界在途概率、拦截概率、越界核尾逐项手算', async () => {
  const sc = await loadScenario(WIND);
  const kv = await loadKnownValues('wind-reversal-around-seeding');
  const handGrid = buildHandGrid(sc);
  const src = handGrid.sources[0];
  await preserveOnFailure('wind-reversal-cross-probability', async () => {
    for (const [label, angle] of [['angleBefore', 0], ['angleAfter', 180]]) {
      const p = handCrossBoundaryProbabilities(handGrid, src, { angleDeg: angle, radius: 1.0, channels: { CH1: true } });
      const ref = kv.crossBoundary[label];
      assert.ok(approxEqual(p.transit, ref.transit, 1e-6), `${label} 在途概率 ${p.transit} != 真值 ${ref.transit}`);
      assert.ok(approxEqual(p.dividerBlocked, ref.dividerBlocked, 1e-6), `${label} 拦截概率不一致`);
      assert.ok(approxEqual(p.landed, ref.landed, 1e-6), `${label} 本地沉降概率不一致`);
      assert.ok(approxEqual(p.otherLoss['out-of-bounds'] ?? 0, ref.otherLoss['out-of-bounds'] ?? 0, 1e-6), `${label} 越界概率不一致`);
      // 归一：四类终态合计为 1。
      const sum = p.landed + p.transit + p.dividerBlocked + Object.values(p.otherLoss).reduce((s, v) => s + v, 0);
      assert.ok(approxEqual(sum, 1, 1e-12), `${label} 终态概率和 ${sum} != 1`);
    }
    // 东风与西风在同一核上中心对称：越界核尾的“方向”翻转，而总越界概率的分布应镜像。
    const east = handKernelTable(0, 1.0);
    const west = handKernelTable(180, 1.0);
    let mirrorErr = 0;
    for (const o of west.offsets) {
      const w = east.byDelta.get(`${-o.dx},${-o.dy}`) ?? 0;
      mirrorErr = Math.max(mirrorErr, Math.abs(w - o.w));
    }
    assert.ok(mirrorErr < 1e-12, `0°/180° 核镜像误差 ${mirrorErr}`);
    // 东风下游在 B 侧（x>=splitX），西风下游在 A 侧（x<splitX）。
    const eastPlan = handCrossBoundaryProbabilities(handGrid, src, { angleDeg: 0, radius: 1.0, channels: { CH1: true } });
    const westPlan = handCrossBoundaryProbabilities(handGrid, src, { angleDeg: 180, radius: 1.0, channels: { CH1: true } });
    assert.ok(eastPlan.transit > 0 && westPlan.dividerBlocked > 0, '东风有跨界在途，西风有分界拦截');
    console.log(`  [wind-enum] 东 在途=${eastPlan.transit.toFixed(4)} 越界=${(eastPlan.otherLoss['out-of-bounds'] ?? 0).toFixed(4)}；西 越界=${(westPlan.otherLoss['out-of-bounds'] ?? 0).toFixed(4)}`);
  });
});

// 落点统计格：绕开生产扩散实现，用独立手算模型逐格对照生产引擎，并定位失败位置。
test('落点统计格独立核实：手算逐格对照生产引擎，失败时给出具体位置', async () => {
  const sc = await loadScenario(WIND);
  const grid = buildGrid(sc);
  const kv = await loadKnownValues('wind-reversal-around-seeding');
  let state, records, handRunResult;
  await preserveOnFailure('wind-reversal-stats-grid', async () => {
    ({ state, records } = runScript(sc, sc.demoScript));
    handRunResult = handRun(sc, sc.demoScript);
    for (let i = 0; i < records.length; i++) {
      const diff = handDiffStats(records[i], handRunResult.records[i], grid, 1e-9);
      if (!diff.equal) {
        const first = diff.rows[0];
        throw new Error(`R${i + 1} 首个不一致位置：格 (${first.x},${first.y}) ${JSON.stringify(first.diffs)}；另 ${diff.rows.length} 处`);
      }
      // 再与独立手算真值文件逐格对齐。
      for (const [id, v] of Object.entries(kv.rounds[i].roundGrid)) {
        assert.ok(approxEqual(records[i].roundGrid[id] ?? 0, v, 1e-6), `R${i + 1} 格 ${id} ${records[i].roundGrid[id] ?? 0} != 真值 ${v}`);
      }
    }
    // 失败位置：故意给生产记录一格加 3，locator 必须指出该格。
    const tampered = structuredClone(records[1]);
    tampered.statsGrid['1,1'].landed += 3;
    const probe = handDiffStats(tampered, records[1], grid, 1e-9);
    assert.equal(probe.equal, false, '篡改后必须检出差异');
    assert.equal(probe.rows[0].cellId, '1,1', `失败位置应指向 (1,1)，实际 ${probe.rows[0].cellId}`);
    console.log(`  [stats-grid] 3 轮逐格与手算一致；失败定位探针命中 (1,1)`);
  }, () => ({ state, records, extra: { hand: handRunResult?.records } }));
});

// 固定风序列 + 自带种子核算越界数，保留一次反向扩散。
test('固定风序列 + 自带种子核算越界数（逐轮 + 累计），并保留一次反向扩散的落点差', async () => {
  const sc = await loadScenario(WIND);
  const kv = await loadKnownValues('wind-reversal-around-seeding');
  const fw = kv.fixedWindSequence;
  let state, records;
  await preserveOnFailure('wind-fixed-sequence-oob', async () => {
    const script = {
      seed: fw.seed,
      steps: fw.angles.map((angleDeg) => ({ patch: { method: 'individual', angleDeg, radius: sc.defaults.radius, channels: { CH1: true } } })),
    };
    ({ state, records } = runScript(sc, script));
    // 逐轮越界增量与手算真值一致（byReason 为累计，逐轮增量按相邻累计差核对）。
    let prevCum = 0;
    for (let i = 0; i < records.length; i++) {
      const cum = records[i].ledger.byReason['out-of-bounds'] ?? 0;
      const delta = cum - prevCum;
      prevCum = cum;
      assert.ok(approxEqual(delta, fw.perRound[i].outOfBoundsDelta, 1e-9),
        `FW R${i + 1} 越界增量 ${delta} != 手算 ${fw.perRound[i].outOfBoundsDelta}`);
      assert.ok(approxEqual(cum, fw.perRound[i].outOfBoundsCumulative, 1e-9),
        `FW R${i + 1} 累计越界 ${cum} != 手算 ${fw.perRound[i].outOfBoundsCumulative}`);
    }
    // 累计越界数 = 手算总量（state.lostByReason 为累计，直接对照）。
    const cumulativeOob = state.lostByReason['out-of-bounds'] ?? 0;
    assert.ok(approxEqual(cumulativeOob, fw.totalOutOfBounds, 1e-9), `累计越界 ${cumulativeOob} != 手算 ${fw.totalOutOfBounds}`);
    assert.ok(state.lostByReason['out-of-bounds'] !== undefined);

    // 反向扩散：FW R2（180°）相对 FW R1（0°）为一次反向扩散。
    // 只看“本轮播种直接沉降”（via='dispersal'），排除上一潮在途投递到 B 侧的落点，
    // 才能干净地读出风向反转本身的方向。
    const r1 = records[fw.reverseRound - 2];
    const r2 = records[fw.reverseRound - 1];
    assert.equal(r1.input.angleDeg, 0);
    assert.equal(r2.input.angleDeg, 180);
    const dispersalByRound = (round) => {
      const byCell = {};
      for (const ev of state.landings.filter((e) => e.round === round && e.via === 'dispersal')) {
        byCell[ev.cellId] = (byCell[ev.cellId] ?? 0) + ev.amount;
      }
      return byCell;
    };
    const d1 = dispersalByRound(r1.round);
    const d2 = dispersalByRound(r2.round);
    const sideSum = (map, pred) => Object.keys(map).filter((id) => pred(Number(id.split(',')[0]))).reduce((s, id) => s + map[id], 0);
    const eastA = sideSum(d1, (x) => x < 2); // 东风直接沉降在 A 侧（上游）
    const westA = sideSum(d2, (x) => x < 2); // 西风直接沉降在 A 侧（下游）
    const eastB = sideSum(d1, (x) => x >= 2); // 东风直接沉降进 B 侧（少量）
    const westB = sideSum(d2, (x) => x >= 2); // 西风直接沉降进 B 侧（少量）
    assert.ok(westA > eastA, `西风应把直接沉降拉回并集中在 A 侧：A 侧 西=${westA} 东=${eastA}`);
    assert.ok(westA > westB, `西风直接沉降下游应在 A 侧而非 B 侧：A=${westA} B=${westB}`);
    assert.ok(eastA > eastB, `东风直接沉降应集中在 A 侧（未过通道的部分）：A=${eastA} B=${eastB}`);
    assert.ok(r1.ledger.inTransit > 0, '东风有跨界在途（去向是通道，而非 B 侧直接沉降）');

    // 归因：用落点统计格说明这次反向扩散的方向翻转。
    const a = explainRoundChange(sc, r1, r2);
    assert.ok(a.changedInputs.some((c) => c.key === 'angleDeg' && c.before === 0 && c.after === 180));
    const downstream = a.cells.filter((c) => c.x < 2 && c.delta > 0);
    assert.ok(downstream.length >= 3, `西风下游 A 侧应多格增加，实际 ${downstream.length}`);
    console.log(`  [fixed-wind] 逐轮越界增量 ${fw.perRound.map((p) => p.outOfBoundsDelta).join('/')} 累计=${cumulativeOob}；反向扩散 A侧Δ=${westA - eastA}`);
  }, () => ({ state, records }));
});

// 变动已知真值，用落点统计格验证断言灵敏度：把某轮某格真值 +1，逐格真值断言必须失败并保留工件。
test('已知真值变动后断言灵敏：篡改一格真值，逐格断言失败并保留触发工件', async () => {
  const sc = await loadScenario(WIND);
  const name = 'wind-reversal-knowntruth-sensitive';
  await preserveOnFailure(name, async () => {
    const kv = await loadKnownValues('wind-reversal-around-seeding');
    const mutated = structuredClone(kv);
    // 变动 R2 的格 (2,1) 真值 +1（这是 B 侧一个真实落点较多的格）。
    mutated.rounds[1].roundGrid['2,1'] = (mutated.rounds[1].roundGrid['2,1'] ?? 0) + 1;
    const { records } = runScript(sc, sc.demoScript);
    const want = mutated.rounds[1].roundGrid['2,1'];
    const got = records[1].roundGrid['2,1'] ?? 0;
    assert.ok(approxEqual(got, want, 1e-9), `真值被改动后逐格断言应失败：格 (2,1) 实际 ${got} 期望(改) ${want}`);
  }, async () => {
    const { records } = runScript(sc, sc.demoScript);
    return { records, extra: { mutatedCell: '2,1', mutatedRound: 2 } };
  }).then(
    () => { throw new Error('该用例应失败以验证断言灵敏度'); },
    (err) => {
      assert.match(String(err.message), /逐格断言应失败|应失败/);
      console.log('  [knowntruth-sensitivity] 篡改一格真值后断言按预期失败，工件已保留');
    }
  );
});
