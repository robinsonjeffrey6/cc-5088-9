// 边缘格概率验证：用大样本个体抽样的经验边缘格概率，对照核权重给出的路由概率，
// 并同时核对守恒台账，证明没有种子被凭空丢种。

import { buildGrid } from './grid.js';
import { planSource, edgeCellProbabilities } from './kernel.js';
import { createRng, hashString } from './rng.js';
import { ledgerCheck } from './sim.js';

// 对单个种源做 N 次独立个体抽样，统计终态频率并与核概率对照。
export function verifyEdgeProbabilities(scenario, opts = {}) {
  const grid = buildGrid(scenario);
  const source = opts.sourceId ? grid.cells.get(opts.sourceId) : grid.sourceCells[0];
  if (!source) throw new Error('边缘概率校验缺少种源格');
  const cfg = {
    angleDeg: opts.angleDeg ?? scenario.defaults?.angleDeg ?? 0,
    radius: opts.radius ?? scenario.defaults?.radius ?? 1.2,
    method: 'individual',
    channels: opts.channels ?? scenario.defaultConfig?.channels ?? Object.fromEntries((scenario.grid.channels ?? []).map((c) => [c.id, c.open !== false])),
    edgeCellsOpen: opts.edgeCellsOpen ?? scenario.grid.edgeCellsOpen ?? false,
  };
  const samples = opts.samples ?? 40000;
  const seed = opts.seed ?? scenario.seed ?? 20261204;

  const plan = planSource(grid, source, cfg);
  const predicted = new Map(); // terminal key -> probability
  for (const t of plan.terminals) {
    const key = terminalKey(t);
    predicted.set(key, (predicted.get(key) ?? 0) + t.weight);
  }

  const rng = createRng(hashString(`edge-verify|${scenario.id}|${source.id}|${seed}`));
  const weights = plan.outcomes.map((o) => o.weight);
  const observed = new Map();
  for (let i = 0; i < samples; i++) {
    const idx = rng.categorical(weights);
    const route = plan.outcomes[idx].route;
    const key = routeKey(route);
    observed.set(key, (observed.get(key) ?? 0) + 1);
  }

  const edgeRows = [];
  let maxEdgeDiff = 0;
  for (const [cellId, p] of edgeCellProbabilities(grid, source, cfg).edgeCells) {
    const obsCount = observed.get(`cell:${cellId}`) ?? 0;
    const observedP = obsCount / samples;
    const diff = Math.abs(observedP - p);
    maxEdgeDiff = Math.max(maxEdgeDiff, diff);
    const cell = grid.cells.get(cellId);
    edgeRows.push({ cellId, x: cell.x, y: cell.y, predicted: p, observed: observedP, observedCount: obsCount, diff });
  }
  edgeRows.sort((a, b) => b.predicted - a.predicted);

  const buckets = [];
  for (const [key, p] of predicted) {
    const observedP = (observed.get(key) ?? 0) / samples;
    buckets.push({ key, predicted: p, observed: observedP, diff: Math.abs(observedP - p) });
  }

  const tolerance = opts.tolerance ?? 0.02;
  const edgePass = edgeRows.every((r) => r.diff <= tolerance);
  const allPass = buckets.every((b) => b.diff <= Math.max(tolerance, 0.01));
  return {
    scenarioId: scenario.id,
    sourceId: source.id,
    cfg,
    samples,
    seed,
    tolerance,
    edgeRows,
    buckets,
    maxEdgeDiff,
    edgePass,
    allPass,
    pass: edgePass && allPass,
  };
}

function terminalKey(t) {
  if (t.kind === 'cell') return `cell:${t.cellId}`;
  if (t.kind === 'transit') return `transit:${t.channelId}:${t.target.x},${t.target.y}`;
  return `loss:${t.reason}`;
}

function routeKey(r) {
  if (r.kind === 'cell') return `cell:${r.cellId}`;
  if (r.kind === 'transit') return `transit:${r.channelId}:${r.target.x},${r.target.y}`;
  return `loss:${r.reason}`;
}

// 对一次完整脚本运行做台账核对，返回所有轮次的核对结果。
export function verifyRun(records, state) {
  const checks = records.map((r) => r.ledger);
  const final = ledgerCheck(state);
  return { allBalanced: checks.every((c) => c.ok) && final.ok, perRound: checks, final };
}
