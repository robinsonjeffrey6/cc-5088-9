import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript } from '../src/core/sim.js';
import { buildGrid } from '../src/core/grid.js';
import { buildHandGrid, handRun, handDiffStats, handCrossBoundaryProbabilities } from './support/hand-model.js';
import {
  loadRepro,
  preserveOnFailure,
  approxEqual,
} from './helpers.js';

const REPRO = 'tide-dormancy.min-repro.json';

// 最小复现输入保存在代码库内，触发“隔潮开通 + 落种跨闭合前后”的新分流行为。
// 这里直接读取 scenarios/repro/ 的输入，按声明的操作次序推进，验证行为可复现。
test('最小复现输入在代码库内：按操作次序推进可触发隔潮分流新行为', async () => {
  const sc = await loadRepro(REPRO);
  let state, records;
  await preserveOnFailure('min-repro-triggers', async () => {
    // 输入自洽：网格、季节、通道、操作次序、脚本齐备。
    assert.ok(Array.isArray(sc.grid?.layout), '最小复现须含网格布局');
    assert.ok(sc.seasons.length >= 4, '至少需要 4 季支撑投递批次的次季萌发');
    assert.equal(sc.operationOrder.length, sc.demoScript.steps.length, '操作次序须与脚本步数一一对应');
    assert.equal(sc.grid.channels[0].id, 'CH1');

    ({ state, records } = runScript(sc, sc.demoScript));
    // 操作次序与脚本通道开合一致（隔一潮开通）。
    const declared = sc.operationOrder.map((o) => o.tide === 'open');
    const applied = records.map((r) => r.input.channels.CH1 !== false);
    assert.deepEqual(applied, declared, `脚本开合 ${applied} 与操作次序 ${declared} 不一致`);
    assert.deepEqual(applied, [true, false, true, false], '开合序列应为 开/闭/开/闭');

    // 新行为轨迹：R1 产生在途；R2 冻结在途并让 R1 队列次季解眠；R3 投递；R4 B 侧萌发。
    assert.ok(records[0].ledger.inTransit > 0, 'R1 应有在途批次');
    assert.equal(records[1].frozenTransit, records[0].ledger.inTransit, 'R2 应冻结 R1 完整在途');
    assert.ok(records[1].germinations.length > 0, 'R2 应让 R1 出生批次解眠');
    assert.equal(records[2].deliveredTransit, records[0].ledger.inTransit, 'R3 应投递冻结批次');
    const germB = records[3].germinations.filter((g) => g.side === 'B').reduce((s, g) => s + g.count, 0);
    assert.ok(germB > 0, `R4 应在 B 侧真正萌发投递批次，实际 ${germB}`);
    console.log(`  [min-repro] 开合=${applied.join('/')}；R1 在途=${records[0].ledger.inTransit} R4 B 侧萌发=${germB}`);
  }, () => ({ state, records }));
});

// 从同一个起点验证：同一份最小复现输入连续重跑两次，逐轮记录完全一致（确定性）。
test('从同一起点可复验：最小复现连续两次运行逐轮一致', async () => {
  const sc = await loadRepro(REPRO);
  const a = runScript(sc, sc.demoScript);
  const b = runScript(sc, sc.demoScript);
  const snap = (run) => run.records.map((r) => ({
    round: r.round,
    open: r.input.channels.CH1 !== false,
    roundGrid: r.roundGrid,
    ledger: { settled: r.ledger.settled, emerged: r.ledger.emerged, dormant: r.ledger.dormant, lost: r.ledger.lost, inTransit: r.ledger.inTransit },
    germinations: r.germinations,
    transit: r.transit,
    frozen: r.frozenTransit,
    delivered: r.deliveredTransit,
  }));
  assert.deepEqual(snap(a), snap(b), '同一起点两次运行应逐位一致');
});

// 绕过生产扩散实现：用手算模型核对最小复现的落点统计格；失败时给出位置。
test('最小复现落点统计格：独立手算逐格核对，失败位置可定位', async () => {
  const sc = await loadRepro(REPRO);
  const grid = buildGrid(sc);
  let state, records, hand;
  await preserveOnFailure('min-repro-stats-independent', async () => {
    ({ state, records } = runScript(sc, sc.demoScript));
    hand = handRun(sc, sc.demoScript);
    for (let i = 0; i < records.length; i++) {
      const diff = handDiffStats(records[i], hand.records[i], grid, 1e-9);
      if (!diff.equal) {
        const first = diff.rows[0];
        throw new Error(`R${i + 1} 落点统计格与手算不一致，首个位置格 (${first.x},${first.y}) ${JSON.stringify(first.diffs)}`);
      }
    }
    // 手算模型自身：跨界在开放潮保留在途概率、在闭合潮全部转拦截。
    const hg = buildHandGrid(sc);
    const open = handCrossBoundaryProbabilities(hg, hg.sources[0], { angleDeg: 0, radius: 0.9, channels: { CH1: true } });
    const closed = handCrossBoundaryProbabilities(hg, hg.sources[0], { angleDeg: 0, radius: 0.9, channels: { CH1: false } });
    assert.ok(open.transit > 0 && closed.transit === 0, '开放有在途概率、闭合无');
    assert.ok(approxEqual(open.landed, closed.landed, 1e-12), '本地沉降概率与开合无关');
        console.log(`  [min-repro-stats] ${records.length} 轮逐格与手算一致`);
  }, () => ({ state, records, extra: { hand: hand?.records } }));
});

// 守恒复核：播散总数 = 沉降 + 流失 + 在途（含一次风从不透水边界吹回）。
// 用单独的不透水网格内联构造，固定风序列把核尾吹进水界，只产生流失、无反射。
test('守恒复核：播散=沉降+流失+在途；风从不透水边界吹回时只计流失', async () => {
  const noBounce = {
    id: 'min-repro-no-bounce',
    seed: 61,
    sourceProduction: 200,
    defaults: { method: 'allocation', angleDeg: 90, radius: 0.6 },
    grid: { cols: 3, rows: 3, splitX: null, layout: ['~~~', '.S.', '~~~'], channels: [] },
    seasons: [{ name: '春', moisture: 0.8, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } }],
  };
  let state, records;
  await preserveOnFailure('min-repro-conservation-no-bounce', async () => {
    const sc = await loadRepro(REPRO);
    const grid = buildGrid(sc);
    ({ records, state } = runScript(sc, sc.demoScript));
    for (const r of records) {
      const L = r.ledger;
      assert.ok(L.ok, `R${r.round} 台账不平 ${JSON.stringify(L)}`);
      assert.ok(approxEqual(L.produced, L.settled + L.lost + L.inTransit, 1e-7), `R${r.round} P != S+L+T`);
      assert.ok(approxEqual(L.settled, L.emerged + L.dormant, 1e-7), `R${r.round} S != E+D`);
    }
    // 事件流独立重算累计格，与引擎统计格一致（含在途投递）。
    const cum = new Map();
    for (const ev of state.landings) cum.set(ev.cellId, (cum.get(ev.cellId) ?? 0) + ev.amount);
    for (const cell of grid.cellList) {
      const got = records.at(-1).statsGrid[cell.id].landed;
      assert.ok(approxEqual(got, cum.get(cell.id) ?? 0, 1e-7), `累计格 ${cell.id} ${got} != 事件流 ${cum.get(cell.id) ?? 0}`);
    }

    // 内联不透水边界：向南风把核尾吹进水/越界，只有流失，无反射沉降到非源行。
    const sim = await import('../src/core/sim.js');
    const nbState = sim.createState(noBounce, { seed: 61 });
    const nbGrid = buildGrid(noBounce);
    const nbR = sim.step(nbState, noBounce, { angleDeg: 90, radius: 0.6, method: 'allocation' });
    assert.ok(nbR.ledger.byReason['impermeable'] > 0, '应有不透水流失');
    assert.ok(nbR.ledger.byReason['out-of-bounds'] > 0, '应有越界流失');
    for (const id of Object.keys(nbR.roundGrid)) {
      assert.equal(nbGrid.cells.get(id).y, 1, `越界/不透水流失不得反射到非源行：格 ${id}`);
    }
    assert.ok(approxEqual(nbR.ledger.produced, nbR.ledger.settled + nbR.ledger.lost + nbR.ledger.inTransit, 1e-7));
    console.log(`  [conservation] 最小复现 ${records.length} 轮守恒；no-bounce 流失构成 ${JSON.stringify(nbR.ledger.byReason)}`);
  }, () => ({ state, records }));
});

// 事件流独立重算：不经过引擎 statsGrid，只用 landings 重算每轮落点格。
test('事件流独立重算最小复现的逐轮落点，与引擎本轮统计一致', async () => {
  const sc = await loadRepro(REPRO);
  const grid = buildGrid(sc);
  const { state, records } = runScript(sc, sc.demoScript);
  for (const r of records) {
    const perRound = {};
    for (const ev of state.landings.filter((e) => e.round === r.round)) perRound[ev.cellId] = (perRound[ev.cellId] ?? 0) + ev.amount;
    for (const cell of grid.cellList) {
      assert.ok(approxEqual(r.roundGrid[cell.id] ?? 0, perRound[cell.id] ?? 0, 1e-9), `R${r.round} 格 ${cell.id} 本轮 ${r.roundGrid[cell.id] ?? 0} != 事件流 ${perRound[cell.id] ?? 0}`);
    }
  }
});
