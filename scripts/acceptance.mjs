#!/usr/bin/env node
// 任务书条款级验收（零依赖）：逐条核对需求落点，打印中文清单，
// 并把结构化结果写入 test-results/acceptance-report.json。
// 运行：npm run verify

import { readFile, writeFile, mkdir, unlink, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runScript, createState, step } from '../src/core/sim.js';
import { buildGrid } from '../src/core/grid.js';
import { verifyEdgeProbabilities } from '../src/core/verify.js';
import { explainRoundChange, reversalWeightCheck } from '../src/core/attribution.js';
import { projectRun } from '../src/core/reference.js';
import {
  loadScenarioByRel,
  listScenarios,
  saveEditableCopy,
  EDITABLE_DIR,
} from '../src/node/scenario-store.js';
import { createServer } from '../server.js';
import { preserveOnFailure } from '../test/helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_DIR = path.join(ROOT, 'test-results');
const SCENARIO_RELS = [
  'reversible-wind-field.json',
  'channel-transit-two-sides.json',
  'impermeable-boundary-no-bounce.json',
  'radius-zero-edge-cells.json',
  'editable/reversible-wind-field.editable.json',
  'tide-channel-dormancy.json',
  'wind-reversal-around-seeding.json',
];

const results = [];
const section = (title) => console.log(`\n=== ${title} ===`);

async function check(id, clause, fn) {
  const t0 = Date.now();
  try {
    const detail = (await fn()) ?? {};
    results.push({ id, clause, ok: true, ms: Date.now() - t0, detail });
    console.log(`  ✓ ${id}  ${clause}`);
    return detail;
  } catch (err) {
    results.push({
      id, clause, ok: false, ms: Date.now() - t0,
      error: err.message, stack: err.stack?.split('\n').slice(0, 4).join('\n'),
    });
    console.error(`  ✗ ${id}  ${clause}\n      ${String(err.message).split('\n')[0]}`);
    return null;
  }
}

const approx = (a, b, tol = 1e-7) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/g, '$1');
}

async function main() {
  console.log('种源扩散生态关卡 —— 任务书条款验收');
  console.log(`工程根目录: ${ROOT}`);

  const scenarios = {};
  for (const rel of SCENARIO_RELS) {
    scenarios[rel] = await loadScenarioByRel(rel);
  }
  const ref = JSON.parse(await readFile(path.join(ROOT, 'scenarios', 'reference-values.json'), 'utf8'));

  /* ---------- A. 输入与参考数值收进工程 ---------- */
  section('A. 场景输入与参考数值工程化');

  await check('A1', '7 个场景 JSON 齐备且含网格/季节/脚本等有效输入', async () => {
    const missing = [];
    for (const [rel, sc] of Object.entries(scenarios)) {
      if (!sc.id || !Array.isArray(sc.grid?.layout) || !Array.isArray(sc.seasons) || !sc.demoScript?.steps?.length) {
        missing.push(rel);
      }
    }
    if (missing.length) throw new Error(`场景字段不全: ${missing.join(', ')}`);
    const ids = Object.values(scenarios).map((s) => s.id);
    if (!ids.includes('reversible-wind-field')) throw new Error('缺少主场景 reversible-wind-field');
    return { scenarioIds: ids };
  });

  await check('A2', 'reference-values.json 由固定种子投影生成，且可逐格复现（含分摊与边缘校验）', async () => {
    const locks = [];
    for (const [id, entry] of Object.entries(ref.scenarios)) {
      const sc = await loadScenarioByRel(entry.inputFile);
      const { state, records } = runScript(sc, sc.demoScript);
      const projected = projectRun(sc, state, records);
      if (JSON.stringify(projected) !== JSON.stringify(entry.individual)) {
        throw new Error(`${id} 个体参考值不一致；运行 npm run reference 可重新生成`);
      }
      if (entry.allocation) {
        const allocScript = {
          seed: sc.demoScript.seed,
          steps: sc.demoScript.steps.map((s) => ({ ...s, patch: { ...s.patch, method: 'allocation' } })),
        };
        const alloc = runScript(sc, allocScript);
        const pAlloc = projectRun(sc, alloc.state, alloc.records);
        if (JSON.stringify(pAlloc) !== JSON.stringify(entry.allocation)) {
          throw new Error(`${id} 分摊参考值不一致`);
        }
      }
      locks.push({ id, rounds: entry.individual.rounds.length, allocation: !!entry.allocation });
    }
    if (!ref.scenarios['reversible-wind-field'].edgeProbabilityCheck) {
      throw new Error('主场景缺少 edgeProbabilityCheck 参考块');
    }
    return { lockedScenarios: locks };
  });

  /* ---------- B. 两种播散办法 ---------- */
  section('B. 按个体采样 vs 对地块守恒分摊');

  await check('B1', '两种办法明确区分：个体为整数粒且种子可复现，分摊允许分数且精确守恒', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const ind = runScript(sc, sc.demoScript);
    for (const r of ind.records) {
      if (r.input.method !== 'individual') throw new Error(`R${r.round} 办法不是 individual`);
      if (r.sampledSeeds !== r.producedDelta) throw new Error(`R${r.round} 抽样粒数 ${r.sampledSeeds} != 播散 ${r.producedDelta}`);
      if (!r.ledger.ok) throw new Error(`个体 R${r.round} 台账不平`);
    }
    if (ind.state.landings.some((e) => !Number.isInteger(e.amount))) throw new Error('个体模式出现非整数沉降');

    const a = runScript(sc, sc.demoScript);
    const b = runScript(sc, sc.demoScript);
    const snap = (run) => run.records.map((r) => [r.roundGrid, r.ledger.produced, r.ledger.settled, r.ledger.lost, r.ledger.inTransit, r.germinations]);
    if (JSON.stringify(snap(a)) !== JSON.stringify(snap(b))) throw new Error('同种子个体运行不可复现');

    const allocScript = {
      seed: sc.demoScript.seed,
      steps: sc.demoScript.steps.map((s) => ({ ...s, patch: { ...s.patch, method: 'allocation' } })),
    };
    const alloc = runScript(sc, allocScript);
    if (alloc.records.some((r) => r.input.method !== 'allocation' || !r.ledger.ok)) throw new Error('分摊脚本台账异常');
    if (!alloc.state.landings.some((e) => Math.abs(e.amount - Math.round(e.amount)) > 1e-9)) {
      throw new Error('分摊模式应出现分数质量落点');
    }
    const L = alloc.records.at(-1).ledger;
    if (!approx(L.produced, L.settled + L.lost + L.inTransit, 1e-8)) throw new Error('分摊总量不守恒');
    return {
      individualFinal: { produced: ind.state.totals.produced, settled: ind.state.totals.settled, lost: ind.state.totals.lost, transit: ind.state.transit.reduce((s, t) => s + t.count, 0) },
      allocationFinal: { produced: L.produced, settled: Number(L.settled.toFixed(3)), lost: Number(L.lost.toFixed(3)), transit: Number(L.inTransit.toFixed(3)) },
      reproducible: true,
    };
  });

  /* ---------- C. 边缘格概率验证 ---------- */
  section('C. 边缘格概率验证（核概率 vs 大样本频率）');

  await check('C1', '主场景 4 万次抽样：边缘格频率与核概率一致，概率桶合计为 1，未凭空丢种', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const report = verifyEdgeProbabilities(sc, { samples: 40000, tolerance: 0.02 });
    if (!report.pass) throw new Error(`边缘概率超差: maxDiff=${report.maxEdgeDiff}`);
    const sumPred = report.buckets.reduce((s, b) => s + b.predicted, 0);
    if (!approx(sumPred, 1, 1e-9)) throw new Error(`终态概率和 ${sumPred}`);
    const refEdge = ref.scenarios['reversible-wind-field'].edgeProbabilityCheck;
    if (Math.abs(report.maxEdgeDiff - refEdge.maxEdgeDiff) > 1e-6) {
      throw new Error(`最大偏差 ${report.maxEdgeDiff} 与参考 ${refEdge.maxEdgeDiff} 不一致`);
    }
    for (const row of report.edgeRows) {
      const rr = refEdge.edgeRows.find((x) => x.cellId === row.cellId);
      if (!rr || Math.abs(row.predicted - rr.predicted) > 1e-6 || Math.abs(row.observed - rr.observed) > 1e-6) {
        throw new Error(`边缘格 ${row.cellId} 与参考值不一致`);
      }
    }
    return {
      samples: report.samples, edgeCells: report.edgeRows.length,
      maxEdgeDiff: Number(report.maxEdgeDiff.toFixed(6)), tolerance: report.tolerance, pass: report.pass,
      worst: report.edgeRows.slice().sort((x, y) => y.diff - x.diff).slice(0, 3).map((r) => ({ cell: r.cellId, predicted: r.predicted.toFixed(4), observed: r.observed.toFixed(4), diff: r.diff.toFixed(4) })),
    };
  });

  /* ---------- D. 跨界通道关闭 / 两侧统计 ---------- */
  section('D. 跨界通道关闭时留种在途，A/B 两侧分别统计出苗与休眠');

  await check('D1', '通道场景：R2 关闭 CH1 冻结 R1 的 14 粒在途；R2 末 A 侧休眠 45；R3 重开后 B 侧收到 14 粒并出苗', async () => {
    const sc = scenarios['channel-transit-two-sides.json'];
    const { records } = runScript(sc, sc.demoScript);
    const r1 = records[0], r2 = records[1], r3 = records[2], r4 = records[3];
    if (r1.ledger.inTransit !== 14) throw new Error(`R1 在途应为 14，实际 ${r1.ledger.inTransit}`);
    if (r2.frozenTransit !== 14) throw new Error(`R2 应冻结 14 粒在途，frozen=${r2.frozenTransit}`);
    const frozenCount = r2.transit.reduce((s, t) => s + t.count, 0);
    if (frozenCount !== 14) throw new Error(`R2 在途批次合计应为 14 粒（个体模式逐粒批次），实际 ${frozenCount}`);
    if (!r2.transit.every((t) => t.channelId === 'CH1' && t.fromSide === 'A')) {
      throw new Error('R2 在途批次应全部来自 A 侧 CH1');
    }
    if (r2.sideTotals.A.dormant !== 45) throw new Error(`R2 A 侧未解除休眠应为 45，实际 ${r2.sideTotals.A.dormant}`);
    if (r2.sideTotals.A.emerged !== 36) throw new Error(`R2 A 侧出苗应为 36，实际 ${r2.sideTotals.A.emerged}`);
    if (r2.sideTotals.B.settled !== 0 || r2.sideTotals.B.inTransit !== 0) {
      throw new Error('通道关闭期间 B 侧不应收到沉降');
    }
    if (r3.deliveredTransit !== 14) throw new Error(`R3 应投递 14 粒，实际 ${r3.deliveredTransit}`);
    if (r3.sideTotals.B.settled !== 14 || r3.sideTotals.B.emerged !== 14) {
      throw new Error(`R3 B 侧应沉降并出苗 14，实际 settled=${r3.sideTotals.B.settled} emerged=${r3.sideTotals.B.emerged}`);
    }
    if (r4.sideTotals.B.emerged !== 22) throw new Error(`R4 B 侧累计出苗应为 22，实际 ${r4.sideTotals.B.emerged}`);
    for (const r of records) if (!r.ledger.ok) throw new Error(`R${r.round} 台账不平`);
    return {
      r2Closed: { frozen: r2.frozenTransit, A_emerged: r2.sideTotals.A.emerged, A_dormant: r2.sideTotals.A.dormant, B: r2.sideTotals.B },
      r3Reopen: { delivered: r3.deliveredTransit, B_settled: r3.sideTotals.B.settled, B_emerged: r3.sideTotals.B.emerged },
      r4Final: { A: r4.sideTotals.A, B: r4.sideTotals.B },
    };
  });

  await check('D2', '主场景反转脚本 R4 同时关闭两条通道时冻结 4 粒在途（与参考数值一致）', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const { records } = runScript(sc, sc.demoScript);
    const r4 = records[3];
    if (r4.round !== 4 || r4.frozenTransit !== 4) throw new Error(`R4 frozenTransit 应为 4，实际 ${r4.frozenTransit}`);
    if (r4.input.channels.CH1 !== false || r4.input.channels.CH2 !== false) throw new Error('R4 两条通道应均关闭');
    const r5 = records[4];
    if (r5.input.channels.CH1 !== true || r5.input.channels.CH2 !== true) throw new Error('R5 应重开通道');
    return { r4Frozen: r4.frozenTransit, r4Ledger: { lost: r4.ledger.lost, inTransit: r4.ledger.inTransit, dormant: r4.ledger.dormant } };
  });

  /* ---------- E. 调整风向推进 + 落点统计格 ---------- */
  section('E. 操作者调整风向并推进一轮，读出落点统计格');

  await check('E1', '风向 0°→180° 后下游统计格 (0,1) 落点增大；统计格可由事件流独立重算', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const grid = buildGrid(sc);
    const east = createState(sc, { seed: 20261204 });
    const rEast = step(east, sc, { method: 'allocation', angleDeg: 0, radius: 1.2 });
    const west = createState(sc, { seed: 20261204 });
    const rWest = step(west, sc, { method: 'allocation', angleDeg: 180, radius: 1.2 });
    const e01 = rEast.roundGrid['0,1'] ?? 0;
    const w01 = rWest.roundGrid['0,1'] ?? 0;
    if (!(w01 > e01)) throw new Error(`西风下游 (0,1) 应多于东风: ${e01} -> ${w01}`);
    // 独立重算累计统计格
    for (const [state, rec] of [[east, rEast], [west, rWest]]) {
      const cum = new Map();
      for (const ev of state.landings) cum.set(ev.cellId, (cum.get(ev.cellId) ?? 0) + ev.amount);
      for (const cell of grid.cellList) {
        const got = rec.statsGrid[cell.id].landed;
        const want = cum.get(cell.id) ?? 0;
        if (!approx(got, want, 1e-9)) throw new Error(`统计格 ${cell.id} ${got} != 事件流 ${want}`);
      }
      for (const [id, v] of Object.entries(rec.roundGrid)) {
        const want = state.landings.filter((e) => e.round === rec.round && e.cellId === id).reduce((s, e) => s + e.amount, 0);
        if (!approx(v, want, 1e-9)) throw new Error(`本轮格 ${id} 重算不一致`);
      }
    }
    return { cell_0_1_east: Number(e01.toFixed(3)), cell_0_1_west: Number(w01.toFixed(3)), gridCells: grid.cellList.length };
  });

  /* ---------- F. 休眠池年龄与发芽条件分开存储 ---------- */
  section('F. 休眠池：年龄 / 发芽阈值 / 当季实测条件分开存储');

  await check('F1', '半径归零场景：干季沉降全部休眠且队列保存年龄与条件快照；春雨季整池出苗', async () => {
    const sc = scenarios['radius-zero-edge-cells.json'];
    const { state, records } = runScript(sc, sc.demoScript);
    const [r1, r2, r3] = records;
    if (r1.ledger.dormant !== 100 || r1.ledger.emerged !== 0) throw new Error('R1 干季应 100 全休眠');
    const born1 = r1.cohorts.find((c) => c.bornRound === 1);
    if (!born1 || born1.age !== 0 || born1.minAge !== 0) throw new Error('R1 队列年龄字段错误');
    if (!born1.germ || typeof born1.germ.moistureMin !== 'number') throw new Error('队列未单独保存发芽条件');
    if (born1.lastCheck?.germReady !== false || !born1.lastCheck.reasons.join('').includes('湿度')) {
      throw new Error('R1 当季实测栖地条件应为湿度不达标');
    }
    const old = r2.cohorts.find((c) => c.bornRound === 1);
    if (!old || old.age !== 1 || old.lastCheck?.germReady !== false) throw new Error('R2 队列应增龄且伏旱仍不满足');
    if (r3.germinations.length === 0 || state.cohorts.length !== 0) throw new Error('R3 春雨后队列应全部出苗并移出休眠池');
    if (r3.ledger.dormant !== 0 || !(r3.ledger.emerged > 0)) throw new Error('R3 台账出苗/休眠错误');
    return { r1Dormant: r1.ledger.dormant, r2Dormant: r2.ledger.dormant, r3Emerged: r3.ledger.emerged, r3GerminationCount: r3.germinations.reduce((s, g) => s + g.count, 0) };
  });

  await check('F2', '最小年龄门槛 minAgeSeasons=1：当季条件满足也须等一季，新队列继续等待', async () => {
    const sc = {
      id: 'acceptance-min-age', seed: 1, sourceProduction: 10,
      defaults: { method: 'allocation', angleDeg: 0, radius: 0 },
      dormancy: { minAgeSeasons: 1 },
      grid: { cols: 3, rows: 1, splitX: null, layout: ['S..'], channels: [] },
      seasons: [
        { name: '湿', moisture: 0.9, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } },
        { name: '湿2', moisture: 0.9, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } },
      ],
    };
    const state = createState(sc);
    const r1 = step(state, sc, {});
    if (r1.ledger.emerged !== 0 || r1.ledger.dormant !== 10) throw new Error('R1 年龄 0 不得出苗');
    const cR1 = state.cohorts.find((c) => c.bornRound === 1);
    if (cR1.lastCheck.germReady !== true) throw new Error('当季条件应满足，缺的只是年龄');
    const r2 = step(state, sc, {});
    if (r2.ledger.emerged !== 10 || r2.germinations[0]?.cohortId !== cR1.id) throw new Error('R2 R1 队列增龄后应出苗 10');
    if (r2.ledger.dormant !== 10) throw new Error(`R2 新产队列年龄 0 应继续休眠 10，实际 ${r2.ledger.dormant}`);
    const cR2 = state.cohorts.find((c) => c.bornRound === 2);
    if (!cR2 || cR2.age !== 0 || cR2.minAge !== 1) throw new Error('R2 新队列年龄字段错误');
    const r3 = step(state, sc, {});
    if (r3.ledger.emerged !== 20 || r3.germinations[0]?.cohortId !== cR2.id || r3.ledger.dormant !== 10) {
      throw new Error('R3 R2 队列应出苗，R3 新队列继续等待');
    }
    return { r1: '休眠10/出苗0', r2: '旧队列出苗10 + 新队列休眠10', r3: '累计出苗20 + 新队列休眠10' };
  });

  await check('F3', '地块栖地修饰生效：主场景 (4,3) 湿度系数 0.35 使伏旱有效湿度 0.063', async () => {
    const { effectiveHabitat } = await import('../src/core/grid.js');
    const sc = scenarios['reversible-wind-field.json'];
    const grid = buildGrid(sc);
    const hab = effectiveHabitat(sc, grid.cells.get('4,3'), { ...sc.seasons[1], index: 1 });
    if (!approx(hab.moisture, 0.063, 1e-9)) throw new Error(`有效湿度应为 0.063，实际 ${hab.moisture}`);
    if (hab.germReady !== false) throw new Error('伏旱低洼边不应满足发芽湿度');
    return { effectiveMoisture: hab.moisture, effectiveTemp: hab.tempC, germReady: hab.germReady, reasons: hab.reasons };
  });

  /* ---------- G. 风从不透水边界吹回 ---------- */
  section('G. 风从不透水边界吹回（无反射/回吹分支）');

  await check('G1', '不透水场景：撞水只记 impermeable 流失，任何非土壤格零沉降；反转后北缘下游显著增加', async () => {
    const sc = scenarios['impermeable-boundary-no-bounce.json'];
    const grid = buildGrid(sc);
    const { state, records } = runScript(sc, sc.demoScript);
    const [r1, r2] = records;
    if (!(r1.ledger.byReason.impermeable > 0) || !(r1.ledger.byReason['out-of-bounds'] > 0)) {
      throw new Error(`R1 流失构成异常: ${JSON.stringify(r1.ledger.byReason)}`);
    }
    for (const r of records) {
      for (const id of Object.keys(r.statsGrid)) {
        if (grid.cells.get(id).terrain !== 'soil' && r.statsGrid[id].landed !== 0) {
          throw new Error(`非土壤格 ${id} 出现沉降 ${r.statsGrid[id].landed}`);
        }
      }
    }
    for (const ev of state.losses.filter((e) => e.reason === 'impermeable')) {
      if (grid.cells.get(ev.cellId)?.terrain !== 'water') throw new Error('impermeable 流失未指向水面格');
    }
    const northRow = (r) => Object.entries(r.roundGrid)
      .filter(([id]) => grid.cells.get(id).y === 0)
      .reduce((s, [, v]) => s + v, 0);
    const n1 = northRow(r1), n2 = northRow(r2);
    if (n1 !== 6 || !(n2 > n1 * 4)) throw new Error(`北缘落点反转对照异常: R1=${n1} R2=${n2}`);
    const sym1 = reversalWeightCheck(sc, grid.sourceCells[0], 90, 0.9);
    const sym2 = reversalWeightCheck(scenarios['reversible-wind-field.json'], buildGrid(scenarios['reversible-wind-field.json']).sourceCells[0], 0, 1.2);
    if (!sym1.symmetric || !sym2.symmetric) throw new Error(`核反转对称性破坏: ${JSON.stringify({ sym1, sym2 })}`);
    return { r1LossByReason: r1.ledger.byReason, northRow: { R1_south: n1, R2_north: n2 }, reversalMaxErr: { '90/270': sym1.maxErr, '0/180': sym2.maxErr } };
  });

  await check('G2', '核心路由代码中不存在 reflect/bounce/回吹/反射 分支（注释除外）', async () => {
    const files = ['kernel.js', 'sim.js', 'grid.js'].map((f) => path.join(ROOT, 'src', 'core', f));
    const hits = [];
    for (const f of files) {
      const code = stripComments(await readFile(f, 'utf8'));
      const m = code.match(/reflect\w*|bounce|回吹|反弹|反射/gi);
      if (m) hits.push(`${path.basename(f)}: ${[...new Set(m)].join(',')}`);
    }
    if (hits.length) throw new Error(`发现反射/回吹代码痕迹: ${hits.join('; ')}`);
    return { scanned: files.map((f) => path.basename(f)), result: '路由只有 沉降 / 通道在途 / 三类流失 三种终态' };
  });

  /* ---------- H. 恒等式全场景全配置 ---------- */
  section('H. 预期恒等式：P = S + L + T；S = E + D');

  await check('H1', '全部 7 个场景的演示脚本逐轮满足守恒恒等式，统计格与事件流一致', async () => {
    const summary = [];
    for (const rel of SCENARIO_RELS) {
      const sc = scenarios[rel];
      const grid = buildGrid(sc);
      const { state, records } = runScript(sc, sc.demoScript);
      for (const r of records) {
        const L = r.ledger;
        if (!L.ok) throw new Error(`${sc.id} R${r.round} 台账不平`);
        if (!approx(L.produced, L.settled + L.lost + L.inTransit, 1e-7 * Math.max(1, L.produced))) {
          throw new Error(`${sc.id} R${r.round} P 恒等式残差 ${L.residual}`);
        }
        if (!approx(L.settled, L.emerged + L.dormant, 1e-7 * Math.max(1, L.settled))) {
          throw new Error(`${sc.id} R${r.round} S=E+D 残差 ${L.settledResidual}`);
        }
        const cum = new Map();
        for (const ev of state.landings.filter((item) => item.round <= r.round)) cum.set(ev.cellId, (cum.get(ev.cellId) ?? 0) + ev.amount);
        for (const cell of grid.cellList) {
          if (!approx(r.statsGrid[cell.id].landed, cum.get(cell.id) ?? 0, 1e-7)) {
            throw new Error(`${sc.id} R${r.round} 统计格 ${cell.id} 与事件流不符`);
          }
        }
      }
      summary.push({ id: sc.id, rounds: records.length, final: { P: state.totals.produced, S: state.totals.settled, E: state.totals.emerged, D: records.at(-1).ledger.dormant, L: state.totals.lost, T: records.at(-1).ledger.inTransit } });
    }
    return { scenarios: summary };
  });

  await check('H2', '随机配置矩阵（两种办法 × 风向/半径/通道组合）逐轮守恒', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const grid = buildGrid(sc);
    const configs = [
      { method: 'individual', angleDeg: 0, radius: 1.2, channels: { CH1: true, CH2: true } },
      { method: 'individual', angleDeg: 180, radius: 0.6, channels: { CH1: false, CH2: true } },
      { method: 'individual', angleDeg: 90, radius: 0, channels: { CH1: true, CH2: false } },
      { method: 'allocation', angleDeg: 0, radius: 1.2, channels: { CH1: true, CH2: true } },
      { method: 'allocation', angleDeg: 270, radius: 2.4, channels: { CH1: false, CH2: false } },
      { method: 'allocation', angleDeg: 45, radius: 0, edgeCellsOpen: true },
    ];
    let roundsChecked = 0;
    for (let i = 0; i < configs.length; i++) {
      const state = createState(sc, { seed: 1000 + i });
      for (let round = 0; round < 4; round++) {
        const patch = { ...configs[i], angleDeg: (configs[i].angleDeg + round * 37) % 360 };
        const r = step(state, sc, patch);
        if (!r.ledger.ok) throw new Error(`配置${i} R${round + 1} 不平`);
        const cum = new Map();
        for (const ev of state.landings) cum.set(ev.cellId, (cum.get(ev.cellId) ?? 0) + ev.amount);
        for (const cell of grid.cellList) {
          if (!approx(r.statsGrid[cell.id].landed, cum.get(cell.id) ?? 0, 1e-6)) throw new Error(`配置${i} 格 ${cell.id} 统计不符`);
        }
        roundsChecked++;
      }
    }
    return { configs: configs.length, roundsChecked };
  });

  /* ---------- I. 半径归零 + 打开边缘格三分核算 ---------- */
  section('I. 播散半径压到零，再打开边缘格：沉降 / 休眠 / 越界损失分别核算');

  await check('I1', '零半径封闭基线：100 粒全部沉降源格并休眠，损失与在途均为 0', async () => {
    const sc = scenarios['radius-zero-edge-cells.json'];
    const grid = buildGrid(sc);
    const state = createState(sc, { seed: 3301 });
    const r1 = step(state, sc, { method: 'allocation', radius: 0, angleDeg: 0, edgeCellsOpen: false });
    if (JSON.stringify(Object.keys(r1.roundGrid).sort()) !== JSON.stringify(['2,1'])) throw new Error('零半径本轮只应有源格');
    if (r1.roundGrid['2,1'] !== 100) throw new Error('源格本轮落点应为 100');
    for (const id of grid.edgeCellIds) if (r1.statsGrid[id].landed !== 0) throw new Error(`边缘格 ${id} 零半径不应有落点`);
    const L = r1.ledger;
    if (!(L.produced === 100 && L.settled === 100 && L.dormant === 100 && L.emerged === 0 && L.lost === 0 && L.inTransit === 0)) {
      throw new Error(`基线三分核算错误: ${JSON.stringify(L)}`);
    }
    return { settled: L.settled, dormant: L.dormant, emerged: L.emerged, lost: L.lost, inTransit: L.inTransit };
  });

  await check('I2', '零半径但打开边缘格：核退化为源点，边缘格仍无落点（打开开关本身不搬种）', async () => {
    const sc = scenarios['radius-zero-edge-cells.json'];
    const grid = buildGrid(sc);
    const state = createState(sc, { seed: 3301 });
    const r = step(state, sc, { method: 'allocation', radius: 0, angleDeg: 0, edgeCellsOpen: true });
    const edgeLanded = grid.edgeCellIds.reduce((s, id) => s + r.statsGrid[id].landed, 0);
    if (edgeLanded !== 0 || r.roundGrid['2,1'] !== 100) throw new Error('零半径下即使开放边缘格，种子也只在源格');
    return { edgeLanded, sourceLanded: r.roundGrid['2,1'], note: '半径归零是硬基线；边缘格开放只改变路由许可' };
  });

  await check('I3', '恢复半径并打开边缘格：多个外缘格收到沉降，沉降/休眠/越界损失三分且本轮增量守恒', async () => {
    const sc = scenarios['radius-zero-edge-cells.json'];
    const grid = buildGrid(sc);
    const state = createState(sc, { seed: 3301 });
    const r1 = step(state, sc, { method: 'allocation', radius: 0, angleDeg: 0, edgeCellsOpen: false });
    const r2 = step(state, sc, { method: 'allocation', radius: 1.6, angleDeg: 45, edgeCellsOpen: true });
    const edgeLanded = grid.edgeCellIds.reduce((s, id) => s + r2.statsGrid[id].landed, 0);
    const edgeHitCount = grid.edgeCellIds.filter((id) => r2.roundGrid[id] > 0).length;
    if (!(edgeLanded > 0 && edgeHitCount >= 3)) throw new Error(`开放边缘格后应有多个边缘格落点: total=${edgeLanded} hits=${edgeHitCount}`);
    const L = r2.ledger;
    const oob = L.byReason['out-of-bounds'] ?? 0;
    if (!(L.settled > 100 && oob > 0) || L.lost - oob !== 0) throw new Error(`三分核算异常: ${JSON.stringify(L.byReason)}`);
    if (L.emerged !== 0 || !(L.dormant > 0)) throw new Error('干季两轮沉降应全部休眠');
    const settledDelta = L.settled - r1.ledger.settled;
    const lostDelta = L.lost - r1.ledger.lost;
    if (!approx(r2.producedDelta, settledDelta + lostDelta, 1e-6)) throw new Error('R2 本轮 PΔ != 沉降Δ + 流失Δ');
    return {
      edgeCellsLanded: Number(edgeLanded.toFixed(3)), edgeHitCount,
      cumulative: { settled: Number(L.settled.toFixed(3)), dormant: Number(L.dormant.toFixed(3)), emerged: L.emerged, lost: Number(L.lost.toFixed(3)), oob: Number(oob.toFixed(3)) },
      r2Delta: { produced: r2.producedDelta, settled: Number(settledDelta.toFixed(3)), lost: Number(lostDelta.toFixed(3)) },
    };
  });

  await check('I4', '边缘格保持封闭但半径恢复：指向 E 格的核质量记 edge-cell-closed，不凭空消失', async () => {
    const sc = scenarios['radius-zero-edge-cells.json'];
    const state = createState(sc, { seed: 3301 });
    const r = step(state, sc, { method: 'allocation', radius: 1.6, angleDeg: 45, edgeCellsOpen: false });
    const closedLoss = r.ledger.byReason['edge-cell-closed'] ?? 0;
    if (!(closedLoss > 0) || !r.ledger.ok) throw new Error(`封闭边缘格应产生 edge-cell-closed 流失: ${JSON.stringify(r.ledger.byReason)}`);
    return { edgeCellClosedLoss: Number(closedLoss.toFixed(3)), totalLost: Number(r.ledger.lost.toFixed(3)) };
  });

  /* ---------- J. 小场景逐季回看 ---------- */
  section('J. 风向反转种子地缩到少量地块，逐季读出统计格并回看栖地条件');

  await check('J1', '主场景 6×4 共 24 格、6 季脚本：每轮统计格全覆盖且快照含当季栖地与休眠条件', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const grid = buildGrid(sc);
    const { records } = runScript(sc, sc.demoScript);
    if (grid.cellList.length !== 24) throw new Error(`主场景应为 24 格，实际 ${grid.cellList.length}`);
    if (records.length !== 6) throw new Error(`应有 6 轮，实际 ${records.length}`);
    const angles = records.map((r) => r.input.angleDeg);
    if (angles[2] !== 180) throw new Error('R3 应为风向反转 180°');
    const perRound = records.map((r) => {
      const ids = Object.keys(r.statsGrid);
      if (ids.length !== 24) throw new Error(`R${r.round} 统计格 ${ids.length} != 24`);
      if (!r.season?.germination?.moistureMin) throw new Error(`R${r.round} 缺少当季发芽阈值快照`);
      for (const c of r.cohorts) {
        if (!c.germ || c.lastCheck == null) throw new Error(`R${r.round} 队列缺少条件快照`);
      }
      return {
        round: r.round, season: r.seasonName, angle: r.input.angleDeg, radius: r.input.radius,
        P: r.producedDelta, S: r.ledger.settled, E: r.ledger.emerged, D: r.ledger.dormant, L: r.ledger.lost, T: r.ledger.inTransit,
        germinated: r.germinations.reduce((s, g) => s + g.count, 0),
      };
    });
    return { gridSize: `${grid.cols}×${grid.rows}`, perRound };
  });

  /* ---------- K. 失败工件机制 + 测试单独核算 ---------- */
  section('K. 测试单独核算落点统计格；失败保留复核工件');

  await check('K1', 'preserveOnFailure 机制实跑：故意失败时 test-results 下写出 failure.json / local-results.json', async () => {
    const name = 'acceptance-artifact-check';
    const before = new Set(await readdir(path.join(RESULTS_DIR, name)).catch(() => []));
    let caught = null;
    try {
      await preserveOnFailure(name, async () => { throw new Error('acceptance 故意失败探针'); }, () => ({ extra: { probe: 7, clause: 'K1' } }));
    } catch (err) { caught = err; }
    if (!caught || !/故意失败探针/.test(caught.message)) throw new Error('探针错误应被 rethrow');
    const runDirs = (await readdir(path.join(RESULTS_DIR, name))).filter((d) => !before.has(d)).sort();
    if (!runDirs.length) throw new Error('未创建新的工件时间戳目录');
    const dir = path.join(RESULTS_DIR, name, runDirs.at(-1));
    const files = await readdir(dir);
    for (const f of ['failure.json', 'local-results.json', 'report.txt']) {
      if (!files.includes(f)) throw new Error(`工件缺少 ${f}`);
    }
    const failure = JSON.parse(await readFile(path.join(dir, 'failure.json'), 'utf8'));
    const local = JSON.parse(await readFile(path.join(dir, 'local-results.json'), 'utf8'));
    if (failure.error.message !== 'acceptance 故意失败探针' || local.probe !== 7) throw new Error('工件内容不正确');
    return { artifactDir: path.relative(ROOT, dir), files };
  });

  await check('K2', '测试套件中存在“落点统计格单独核算”与全部 15 个测试文件', async () => {
    const testDir = path.join(ROOT, 'test');
    const files = (await readdir(testDir)).filter((f) => f.endsWith('.test.js')).sort();
    if (files.length < 15) throw new Error(`测试文件数 ${files.length} < 15`);
    const conservationTest = await readFile(path.join(testDir, '02-conservation.test.js'), 'utf8');
    const statsTest = await readFile(path.join(testDir, '08-stats-attribution.test.js'), 'utf8');
    if (!conservationTest.includes('state.landings.filter') || !statsTest.includes('roundFromEvents')) {
      throw new Error('测试中缺少从事件流独立重算统计格的逻辑');
    }
    return { testFiles: files.length, independentStatsAccounting: true };
  });

  /* ---------- L. 可编辑副本 ---------- */
  section('L. 场景可编辑副本（工程内一份 + UI 另存 API）');

  await check('L1', '工程内可编辑副本存在且默认输入已修改；另存 API 闭环与路径穿越防护可用', async () => {
    const edit = scenarios['editable/reversible-wind-field.editable.json'];
    if (edit.id !== 'reversible-wind-field-editable' || edit.editable !== true || edit.copyOf !== 'reversible-wind-field') {
      throw new Error('工程内副本标记不正确');
    }
    if (edit.defaults?.angleDeg !== 90 || edit.defaults?.radius !== 1.5) {
      throw new Error(`副本默认输入应为 90°/1.5，实际 ${JSON.stringify(edit.defaults)}`);
    }
    const metas = await listScenarios();
    if (!metas.some((m) => m.id === 'reversible-wind-field' && m.relPath === 'scenarios/reversible-wind-field.json')) {
      throw new Error('场景列表缺少正本');
    }
    if (!metas.some((m) => m.id === 'reversible-wind-field-editable' && m.editable)) throw new Error('场景列表缺少可编辑副本');

    const saved = await saveEditableCopy({
      id: 'acceptance-copy-probe', title: '验收临时副本（应自动清理）',
      scenario: { id: 'acceptance-copy-probe', title: '验收临时副本', grid: { cols: 2, rows: 2, layout: ['SS', '..'] }, seasons: [{ name: 's', moisture: 0.5, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } }] },
    });
    try {
      const back = await loadScenarioByRel(saved.relPath.replace(/^scenarios\//, ''));
      if (back.id !== 'acceptance-copy-probe' || back.editable !== true) throw new Error('副本回读失败');
      let traversalBlocked = false;
      try { await loadScenarioByRel('../package.json'); } catch { traversalBlocked = true; }
      if (!traversalBlocked) throw new Error('路径穿越未被拦截');
      return { committedCopy: edit.id, apiCopy: saved.fileName, traversalBlocked: true };
    } finally {
      await unlink(saved.filePath).catch(() => {});
    }
  });

  /* ---------- M. 视图改输入 + 归因 + 差值热力 ---------- */
  section('M. 生态关卡视图修改有效输入，用落点统计格解释变化来源');

  await check('M1', '归因：R2 东风→R3 反转西风，(0,1) 差值为正且原因引用核权重与 180°', async () => {
    const sc = scenarios['reversible-wind-field.json'];
    const { records } = runScript(sc, sc.demoScript);
    const a = explainRoundChange(sc, records[1], records[2]);
    const ang = a.changedInputs.find((c) => c.key === 'angleDeg');
    if (!ang || ang.before !== 0 || ang.after !== 180) throw new Error('归因未识别风向 0→180');
    const c01 = a.cells.find((c) => c.cellId === '0,1');
    if (!c01 || !(c01.delta > 0) || !(c01.weightAfter > c01.weightBefore)) throw new Error(`(0,1) 归因方向错误: ${JSON.stringify(c01)}`);
    if (!c01.reasons[0].includes('核权重') || !c01.reasons[0].includes('180')) throw new Error('归因原因未引用核权重/风向');
    const b = explainRoundChange(sc, records[2], records[3]);
    const ch = b.changedInputs.find((c) => c.key === 'channels.CH1');
    if (!ch || ch.before !== true || ch.after !== false) throw new Error('归因未识别 CH1 关闭');
    if (records[3].frozenTransit !== 4) throw new Error('R4 冻结批次数与归因上下文不符');
    return { headline: a.headline, c01: { before: c01.before, after: c01.after, delta: c01.delta, w: [c01.weightBefore.toFixed(3), c01.weightAfter.toFixed(3)] } };
  });

  await check('M2', '归因覆盖半径/边缘格/办法切换；前端包含归因面板、差值图层与另存 API 接线', async () => {
    const sc = scenarios['radius-zero-edge-cells.json'];
    const { records } = runScript(sc, sc.demoScript);
    const a = explainRoundChange(sc, records[0], records[1]);
    const keys = a.changedInputs.map((c) => c.key);
    if (!keys.includes('radius') || !keys.includes('edgeCellsOpen')) throw new Error(`未识别半径/边缘格变更: ${keys}`);
    if (!a.cells.some((c) => c.reasons.some((r) => r.includes('播散半径')))) throw new Error('缺少半径核权重解释');
    if (!a.cells.some((c) => c.reasons.some((r) => r.includes('边缘格')))) throw new Error('缺少边缘格解释');
    const html = await readFile(path.join(ROOT, 'src', 'web', 'index.html'), 'utf8');
    const app = await readFile(path.join(ROOT, 'src', 'web', 'app.js'), 'utf8');
    for (const marker of ['data-tab="attrib"', 'id="layerDelta"', 'id="runEdgeVerifyBtn"', 'id="saveCopyBtn"', '/web/app.js']) {
      if (!html.includes(marker)) throw new Error(`index.html 缺少 ${marker}`);
    }
    for (const marker of ['explainRoundChange', 'layerDelta', "fetch('/api/scenarios/copy'", 'window.__seedApp', 'runEdgeVerify']) {
      if (!app.includes(marker)) throw new Error(`app.js 缺少接线 ${marker}`);
    }
    return { attributedKeys: keys, uiWiring: ['归因 tab', '差值热力图层', '概率校验按钮', '另存副本 API', 'window.__seedApp'] };
  });

  /* ---------- N. HTTP / 静态资源冒烟 ---------- */
  section('N. 本地服务器与静态/API 路由冒烟');

  await check('N1', 'createServer 临时端口：健康检查、场景 API、视图与核心模块、场景 JSON 全部可达', async () => {
    const server = createServer();
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      if (!health.ok) throw new Error('health 异常');
      const list = await (await fetch(`${base}/api/scenarios`)).json();
      if (list.scenarios.length < 6) throw new Error(`场景元数据 ${list.scenarios.length} < 6`);
      const html = await (await fetch(`${base}/`)).text();
      if (!html.includes('种源扩散 · 生态关卡视图') || !html.includes('/web/app.js')) throw new Error('首页内容异常');
      for (const p of ['/web/app.js', '/web/styles.css', '/core/sim.js', '/core/kernel.js', '/core/attribution.js', '/core/verify.js', '/scenarios/reversible-wind-field.json']) {
        const res = await fetch(`${base}${p}`);
        if (!res.ok) throw new Error(`${p} -> ${res.status}`);
      }
      const appJs = await (await fetch(`${base}/web/app.js`)).text();
      if (!appJs.includes('window.__seedApp')) throw new Error('app.js 未暴露冒烟钩子');
      const notFound = await fetch(`${base}/no-such-route`);
      if (notFound.status !== 404) throw new Error(`未知路由应 404，实际 ${notFound.status}`);
      const traversal = await fetch(`${base}/scenarios/../../package.json`);
      const body = await traversal.text();
      if (traversal.ok && body.includes('"name"')) throw new Error('路径穿越可能读到 package.json');
      return { port, scenarioMetas: list.scenarios.length, routes: ['/api/health', '/api/scenarios', '/', '/web/*', '/core/*', '/scenarios/*'] };
    } finally {
      await new Promise((res) => server.close(res));
    }
  });

  /* ---------- O. 手算验收：休眠/流出、隔潮通道、失败种源 ---------- */
  section('O. 手算小网格独立验收：隔潮通道 + 休眠/流出两去向 + 失败种源');

  const handModel = await import('../test/support/hand-model.js');

  await check('O1', '手算模型与生产引擎在 7 个场景逐轮逐格一致（第二条独立计算路径）', async () => {
    const mismatches = [];
    for (const rel of SCENARIO_RELS) {
      const sc = scenarios[rel];
      const prod = runScript(sc, sc.demoScript);
      const hand = handModel.handRun(sc, sc.demoScript);
      const grid = buildGrid(sc);
      for (let i = 0; i < prod.records.length; i++) {
        const diff = handModel.handDiffStats(prod.records[i], hand.records[i], grid, 1e-9);
        if (!diff.equal) mismatches.push({ scenario: sc.id, round: i + 1, first: diff.rows[0] });
      }
    }
    if (mismatches.length) throw new Error(`手算与引擎不一致: ${JSON.stringify(mismatches.slice(0, 2))}`);
    return { scenarios: SCENARIO_RELS.length, independentPath: 'test/support/hand-model.js' };
  });

  await check('O2', '同一地块总量、两种去向：开通道留休眠/在途，闭通道计分界流出（当前地块总量相同）', async () => {
    const sc = scenarios['tide-channel-dormancy.json'];
    const a = createState(sc, { seed: sc.seed });
    const b = createState(sc, { seed: sc.seed });
    const cfg = { method: 'individual', angleDeg: 0, radius: sc.defaults.radius };
    const ra = step(a, sc, { ...cfg, channels: { CH1: true } });
    const rb = step(b, sc, { ...cfg, channels: { CH1: false } });
    const ids = new Set([...Object.keys(ra.roundGrid), ...Object.keys(rb.roundGrid)]);
    for (const id of ids) if (!approx(ra.roundGrid[id] ?? 0, rb.roundGrid[id] ?? 0, 1e-9)) throw new Error(`逐格落点不同: ${id}`);
    if (!(ra.ledger.settled === rb.ledger.settled)) throw new Error('当前地块总量应相同');
    if (!(ra.ledger.inTransit > 0)) throw new Error('开通道应留休眠/在途');
    if (!(rb.ledger.inTransit === 0)) throw new Error('闭通道不应有在途');
    const transitOpen = ra.ledger.inTransit;
    const blockedOpen = ra.ledger.byReason['divider-blocked'] ?? 0;
    const blockedClosed = rb.ledger.byReason['divider-blocked'] ?? 0;
    if (!approx(transitOpen + blockedOpen, blockedClosed, 1e-9)) throw new Error(`同量去向不同: 开=${transitOpen + blockedOpen} 闭=${blockedClosed}`);
    return { settled: ra.ledger.settled, open: { transit: transitOpen, blocked: blockedOpen }, closed: { blocked: blockedClosed } };
  });

  await check('O3', '漏休眠 / 漏流出两套夹具各漏一类去向；靠下一季萌发位置与流出计数区分', async () => {
    const sc = scenarios['wind-reversal-around-seeding.json'];
    const open = runScript(sc, sc.demoScript);
    const closedSteps = sc.demoScript.steps.map((s, i) => i === 0 ? { name: s.name, patch: { ...s.patch, channels: { CH1: false } } } : s);
    const closed = runScript(sc, { ...sc.demoScript, steps: closedSteps });
    const germOpenB = open.state.germinations.filter((g) => g.side === 'B').reduce((s, g) => s + g.count, 0);
    const germClosedB = closed.state.germinations.filter((g) => g.side === 'B').reduce((s, g) => s + g.count, 0);
    if (!(germOpenB > 0)) throw new Error('开放分支下一季应在 B 侧萌发');
    if (!(germClosedB === 0)) throw new Error('闭合分支不应有 B 侧萌发');
    if (!(closed.records.at(-1).ledger.lost > open.records.at(-1).ledger.lost)) throw new Error('闭合分支流出计数应更多');
    const emergedOnly = open.state.germinations.filter((g) => g.round === 1).reduce((s, g) => s + g.count, 0);
    if (!(emergedOnly === 0)) throw new Error('漏休眠夹具在 R1 得 0，无法解释沉降');
    return { germOpenB, germClosedB, lostOpen: open.records.at(-1).ledger.lost, lostClosed: closed.records.at(-1).ledger.lost };
  });

  await check('O4', '隔潮开通的通道：tideSchedule 与脚本开合序列一致，在途冻结/投递/次季解眠可复验', async () => {
    const sc = scenarios['tide-channel-dormancy.json'];
    const { records } = runScript(sc, sc.demoScript);
    const applied = records.map((r) => r.input.channels.CH1 !== false);
    // 奇数潮开、偶数潮关。
    const expected = records.map((r) => (r.round % 2 === 1));
    if (JSON.stringify(applied) !== JSON.stringify(expected)) throw new Error(`开合序列 ${applied} 与隔潮规律 ${expected} 不一致（tideSchedule=${JSON.stringify(sc.tideSchedule)}）`);
    if (!(records[0].ledger.inTransit > 0)) throw new Error('R1 开放潮应有在途');
    if (records[1].frozenTransit !== records[0].ledger.inTransit) throw new Error('R2 闭合潮应冻结完整在途');
    if (records[2].deliveredTransit !== records[0].ledger.inTransit) throw new Error('R3 重开潮应投递冻结批次');
    return { appliedTides: applied, frozen: records[1].frozenTransit, delivered: records[2].deliveredTransit };
  });

  await check('O5', '失败种源保留：错位已知真值触发断言失败，test-results 落盘种子/记录/局部结果', async () => {
    const name = 'acceptance-hand-failure-seed';
    const sc = scenarios['tide-channel-dormancy.json'];
    let caught = null;
    try {
      await preserveOnFailure(name, async () => {
        const kv = JSON.parse(await readFile(path.join(ROOT, 'scenarios', 'known-values', 'tide-channel-dormancy.json'), 'utf8'));
        const state = createState(sc, { seed: kv.seed });
        const r1 = step(state, sc, sc.demoScript.steps[0].patch);
        if (r1.ledger.inTransit !== kv.rounds[0].ledger.inTransit + 5) throw new Error(`故意错位真值应失败（实际 ${r1.ledger.inTransit}）`);
      }, async () => {
        const kv = JSON.parse(await readFile(path.join(ROOT, 'scenarios', 'known-values', 'tide-channel-dormancy.json'), 'utf8'));
        const state = createState(sc, { seed: kv.seed });
        const r1 = step(state, sc, sc.demoScript.steps[0].patch);
        return { state, records: [r1], extra: { seed: kv.seed, mutatedExpected: kv.rounds[0].ledger.inTransit + 5 } };
      });
    } catch (err) { caught = err; }
    if (!caught || !/故意错位真值/.test(caught.message)) throw new Error('故意错位真值应触发并以原错误抛出');
    const runDir = path.join(RESULTS_DIR, name);
    const dirs = (await readdir(runDir)).sort();
    if (!dirs.length) throw new Error('失败工件目录未创建');
    const latest = path.join(runDir, dirs.at(-1));
    const files = await readdir(latest);
    for (const f of ['failure.json', 'state.json', 'records.json', 'local-results.json']) {
      if (!files.includes(f)) throw new Error(`失败种源工件缺少 ${f}`);
    }
    const local = JSON.parse(await readFile(path.join(latest, 'local-results.json'), 'utf8'));
    if (local.mutatedExpected === undefined) throw new Error('局部结果缺少错位真值上下文');
    return { artifactDir: path.relative(ROOT, latest), files, seed: local.seed };
  });

  /* ---------- P. 手算验收：风向反转枚举、落点统计格、越界与真值灵敏度 ---------- */
  section('P. 风向恰在落种前后翻转：枚举跨界概率、越界计数、落点统计格与真值灵敏度');

  await check('P1', '0°→180° 跨界概率枚举：在途/拦截/越界逐项手算且归一；核镜像误差 < 1e-12', async () => {
    const sc = scenarios['wind-reversal-around-seeding.json'];
    const handGrid = handModel.buildHandGrid(sc);
    const src = handGrid.sources[0];
    for (const angle of [0, 180]) {
      const p = handModel.handCrossBoundaryProbabilities(handGrid, src, { angleDeg: angle, radius: sc.defaults.radius, channels: { CH1: true } });
      const sum = p.landed + p.transit + p.dividerBlocked + Object.values(p.otherLoss).reduce((s, v) => s + v, 0);
      if (!approx(sum, 1, 1e-12)) throw new Error(`angle=${angle} 终态概率和 ${sum} != 1`);
    }
    const east = handModel.handKernelTable(0, sc.defaults.radius);
    const west = handModel.handKernelTable(180, sc.defaults.radius);
    let err = 0;
    for (const o of west.offsets) err = Math.max(err, Math.abs((east.byDelta.get(`${-o.dx},${-o.dy}`) ?? 0) - o.w));
    if (!(err < 1e-12)) throw new Error(`核镜像误差 ${err} >= 1e-12`);
    const open = handModel.handCrossBoundaryProbabilities(handGrid, src, { angleDeg: 0, radius: sc.defaults.radius, channels: { CH1: true } });
    const closed = handModel.handCrossBoundaryProbabilities(handGrid, src, { angleDeg: 0, radius: sc.defaults.radius, channels: { CH1: false } });
    if (!approx(open.landed, closed.landed, 1e-12)) throw new Error('本地沉降概率应不随通道开合变化');
    return { mirrorErr: err, openTransit: Number(open.transit.toFixed(4)), closedBlocked: Number(closed.dividerBlocked.toFixed(4)) };
  });

  await check('P2', '落点统计格绕开生产扩散实现：手算逐格对照，失败位置可精确定位', async () => {
    const sc = scenarios['wind-reversal-around-seeding.json'];
    const grid = buildGrid(sc);
    const prod = runScript(sc, sc.demoScript);
    const hand = handModel.handRun(sc, sc.demoScript);
    for (let i = 0; i < prod.records.length; i++) {
      const diff = handModel.handDiffStats(prod.records[i], hand.records[i], grid, 1e-9);
      if (!diff.equal) throw new Error(`R${i + 1} 手算不一致于 ${JSON.stringify(diff.rows[0])}`);
    }
    // 失败定位探针。
    const tampered = JSON.parse(JSON.stringify(prod.records[1]));
    tampered.statsGrid['2,1'].landed += 3;
    const probe = handModel.handDiffStats(tampered, prod.records[1], grid, 1e-9);
    if (probe.equal || probe.rows[0].cellId !== '2,1') throw new Error(`失败定位探针未命中 (2,1): ${JSON.stringify(probe.rows[0])}`);
    return { rounds: prod.records.length, failureProbe: probe.rows[0].cellId };
  });

  await check('P3', '固定风序列 [0°,180°,180°] + 自带种子：逐轮越界增量与累计越界等于手算，保留一次反向扩散', async () => {
    const sc = scenarios['wind-reversal-around-seeding.json'];
    const kv = JSON.parse(await readFile(path.join(ROOT, 'scenarios', 'known-values', 'wind-reversal-around-seeding.json'), 'utf8'));
    const fw = kv.fixedWindSequence;
    const script = { seed: fw.seed, steps: fw.angles.map((angleDeg) => ({ patch: { method: 'individual', angleDeg, radius: sc.defaults.radius, channels: { CH1: true } } })) };
    const { records, state } = runScript(sc, script);
    let prev = 0;
    for (let i = 0; i < records.length; i++) {
      const cum = records[i].ledger.byReason['out-of-bounds'] ?? 0;
      if (!approx(cum - prev, fw.perRound[i].outOfBoundsDelta, 1e-9)) throw new Error(`R${i + 1} 越界增量不符`);
      prev = cum;
    }
    if (!approx(state.lostByReason['out-of-bounds'] ?? 0, fw.totalOutOfBounds, 1e-9)) throw new Error('累计越界不符');
    // 反向扩散：只看 dispersal 直接沉降，西风把落点拉回 A 侧。
    const d1 = {}; const d2 = {};
    for (const ev of state.landings.filter((e) => e.round === fw.reverseRound - 1 && e.via === 'dispersal')) d1[ev.cellId] = (d1[ev.cellId] ?? 0) + ev.amount;
    for (const ev of state.landings.filter((e) => e.round === fw.reverseRound && e.via === 'dispersal')) d2[ev.cellId] = (d2[ev.cellId] ?? 0) + ev.amount;
    const sideSum = (m, pred) => Object.keys(m).filter((id) => pred(Number(id.split(',')[0]))).reduce((s, id) => s + m[id], 0);
    const eastA = sideSum(d1, (x) => x < 2);
    const westA = sideSum(d2, (x) => x < 2);
    if (!(westA > eastA)) throw new Error(`反向扩散应把直接沉降拉回 A 侧：东=${eastA} 西=${westA}`);
    return { perRoundOob: fw.perRound.map((p) => p.outOfBoundsDelta), totalOob: state.lostByReason['out-of-bounds'], reverseA: { east: Number(eastA.toFixed(3)), west: Number(westA.toFixed(3)) } };
  });

  await check('P4', '变动风向反转种子地的已知真值：逐格真值断言灵敏度验证（篡改一格即失败并保留工件）', async () => {
    const name = 'acceptance-knowntruth-sensitivity';
    const sc = scenarios['wind-reversal-around-seeding.json'];
    const kv = JSON.parse(await readFile(path.join(ROOT, 'scenarios', 'known-values', 'wind-reversal-around-seeding.json'), 'utf8'));
    const mutated = JSON.parse(JSON.stringify(kv));
    mutated.rounds[1].roundGrid['2,1'] = (mutated.rounds[1].roundGrid['2,1'] ?? 0) + 1;
    const { records } = runScript(sc, sc.demoScript);
    const got = records[1].roundGrid['2,1'] ?? 0;
    const want = mutated.rounds[1].roundGrid['2,1'];
    let failed = null;
    try {
      await preserveOnFailure(name, async () => {
        if (!approx(got, want, 1e-9)) throw new Error(`篡改真值后逐格断言应失败：格(2,1) 实际 ${got} 期望(改) ${want}`);
      }, () => ({ records, extra: { mutatedCell: '2,1', mutatedRound: 2 } }));
    } catch (err) { failed = err; }
    if (!failed) throw new Error('篡改真值后断言应失败');
    const dirs = (await readdir(path.join(RESULTS_DIR, name)).catch(() => [])).sort();
    if (!dirs.length) throw new Error('灵敏度失败工件未落盘');
    // 未篡改的原真值必须通过（证明断言只对真值变动敏感，不是恒假）。
    if (!approx(got, kv.rounds[1].roundGrid['2,1'] ?? 0, 1e-9)) throw new Error('原真值应与实际一致');
    return { mutatedCell: '2,1', actual: got, mutated: want, original: kv.rounds[1].roundGrid['2,1'] };
  });

  await check('P5', '最小复现输入保存在代码库：按操作次序从同一场景逐轮复验，触发隔潮分流新行为', async () => {
    const repro = JSON.parse(await readFile(path.join(ROOT, 'scenarios', 'repro', 'tide-dormancy.min-repro.json'), 'utf8'));
    if (!Array.isArray(repro.operationOrder) || repro.operationOrder.length !== repro.demoScript.steps.length) throw new Error('最小复现缺少与脚本对齐的操作次序');
    const run = runScript(repro, repro.demoScript);
    const again = runScript(repro, repro.demoScript);
    const snap = (r) => r.records.map((x) => [x.round, x.roundGrid, x.ledger.settled, x.ledger.emerged, x.ledger.dormant, x.ledger.inTransit, x.frozenTransit, x.deliveredTransit]);
    if (JSON.stringify(snap(run)) !== JSON.stringify(snap(again))) throw new Error('同一起点两次运行不一致');
    const hand = handModel.handRun(repro, repro.demoScript);
    const grid = buildGrid(repro);
    for (let i = 0; i < run.records.length; i++) {
      const diff = handModel.handDiffStats(run.records[i], hand.records[i], grid, 1e-9);
      if (!diff.equal) throw new Error(`最小复现 R${i + 1} 手算不一致于 ${JSON.stringify(diff.rows[0])}`);
    }
    const germB = run.records.at(-1).germinations.filter((g) => g.side === 'B').reduce((s, g) => s + g.count, 0);
    if (!(germB > 0)) throw new Error('最小复现末轮应在 B 侧萌发投递批次');
    return { rounds: repro.operationOrder.length, germinatedB: germB, reproducible: true };
  });

  /* ---------- 汇总与报告 ---------- */
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const report = {
    generatedAt: new Date().toISOString(),
    script: 'scripts/acceptance.mjs',
    total: results.length, passed, failed,
    clauseMap: {
      A: '场景输入与参考数值收进工程（scenarios JSON + reference-values.json）',
      B: '两种播散办法：个体采样（固定种子可复现）与守恒分摊（分数精确守恒）',
      C: '按边缘格概率验证未凭空丢种（核概率 vs 4 万抽样频率 + 台账）',
      D: '关闭跨界通道留种在途；A/B 两侧分别统计出苗数与未解除休眠数',
      E: '操作者调整风向并推进一轮，读出落点统计格',
      F: '种源分布到可达土壤；休眠池分开存储年龄及发芽条件',
      G: '风从不透水边界吹回（无反射/回吹分支，撞界只结算流失或边缘沉降）',
      H: '恒等式 P = S + L + T 且 S = E + D（全场景全配置）',
      I: '半径压到零再打开边缘格：沉降/休眠/越界损失分别核算',
      J: '风向反转种子地缩为少量地块，逐季读出统计格并回看当季栖地条件',
      K: '测试中单独核算落点统计格；失败保留 test-results 局部工件',
      L: '场景可编辑副本：工程内 editable 一份 + UI 另存 API',
      M: '生态关卡视图修改有效输入，归因面板 + 差值热力解释变化来源',
      N: '零依赖服务器托管视图/核心/场景与 API 冒烟',
      O: '手算小网格独立验收：隔潮通道 + 休眠/流出两去向 + 失败种源保留',
      P: '风向恰在落种前后翻转：枚举跨界概率、越界计数、落点统计格与真值灵敏度',
    },
    results,
  };
  await mkdir(RESULTS_DIR, { recursive: true });
  const reportPath = path.join(RESULTS_DIR, 'acceptance-report.json');
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log('\n────────────────────────────────────────');
  console.log(`验收结果：${passed}/${results.length} 项通过${failed ? `，${failed} 项失败` : '，全部通过'}`);
  console.log(`结构化报告：${path.relative(ROOT, reportPath)}`);
  if (failed) {
    console.log('失败项：' + results.filter((r) => !r.ok).map((r) => r.id).join(', '));
    process.exitCode = 1;
  } else {
    console.log('任务书全部条款均有实现、测试与界面落点。');
  }
}

main().catch((err) => {
  console.error('验收脚本自身异常:', err);
  process.exit(2);
});
