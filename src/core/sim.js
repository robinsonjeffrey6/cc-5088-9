// 种源扩散仿真引擎（纯 JS，Node 与浏览器共用）。
//
// 一轮（= 一个季节）的结算顺序：
//   1. 既有休眠队列年龄 +1；
//   2. 投递上一轮留在跨界通道中的在途批次（通道仍开放才投递，关闭则继续滞留）；
//   3. 种源按所选办法播散：个体采样 / 守恒分摊；路由到土壤格、流失桶或新在途批次；
//   4. 本轮所有沉降按地块聚合为新休眠队列（年龄 0，单独保存发芽条件快照）；
//   5. 按当季栖地条件与休眠年龄判定发芽，出苗数计入两侧台账；
//   6. 生成落点统计格快照与守恒核对。
//
// 恒等式（任意时刻）：
//   播散总数 produced = 沉降 settled + 流失 lost + 在途 inTransit
//   沉降 settled = 累计出苗 emerged + 当前休眠 dormant

import { buildGrid, cellKey, effectiveHabitat } from './grid.js';
import { planSource, LOSS_REASON } from './kernel.js';
import { createRng, hashString } from './rng.js';

export const METHOD = {
  INDIVIDUAL: 'individual', // 按个体采样播散（随机抽样，固定种子可复现）
  ALLOCATION: 'allocation', // 对地块作守恒分摊（分数质量，精确守恒）
};

function newId(state, prefix) {
  state.idSeq = (state.idSeq ?? 0) + 1;
  return `${prefix}-r${state.round}-${state.idSeq}`;
}

export function defaultConfig(scenario) {
  return {
    method: scenario.defaults?.method ?? METHOD.INDIVIDUAL,
    angleDeg: scenario.defaults?.angleDeg ?? 0,
    radius: scenario.defaults?.radius ?? 1.2,
    channels: Object.fromEntries((scenario.grid?.channels ?? []).map((c) => [c.id, c.open !== false])),
    edgeCellsOpen: scenario.grid?.edgeCellsOpen === true,
    productionOverride: scenario.defaults?.production ?? null,
  };
}

export function createState(scenario, options = {}) {
  if (!scenario.seasons?.length) throw new Error(`场景 ${scenario.id}: 至少需要一个季节条件`);
  return {
    scenarioId: scenario.id,
    seed: options.seed ?? scenario.seed ?? 20261204,
    round: 0,
    config: defaultConfig(scenario),
    totals: { produced: 0, settled: 0, emerged: 0, lost: 0 },
    producedBySide: { A: 0, B: 0 },
    lostByReason: {},
    cellLedger: {}, // cellId -> { landed, emerged }
    cohorts: [], // 休眠池队列：{id, side, cellId, count, age, minAge, bornRound, bornSeason, germ, lastCheck}
    transit: [], // 在途批次：{id, channelId, fromSide, target, count, bornRound, bornSeason}
    landings: [], // 沉降事件流（用于独立重算落点统计格）
    losses: [], // 流失事件流
    germinations: [], // 发芽事件流
    history: [],
    idSeq: 0,
  };
}

export function normalizePatch(state, scenario, patch) {
  const cfg = {
    ...state.config,
    ...patch,
    channels: { ...state.config.channels, ...(patch.channels ?? {}) },
  };
  cfg.angleDeg = Number(cfg.angleDeg);
  cfg.radius = Number(cfg.radius);
  if (!Number.isFinite(cfg.angleDeg) || !Number.isFinite(cfg.radius) || cfg.radius < 0) {
    throw new Error('风向角度必须是数字，播散半径必须是非负数字');
  }
  if (![METHOD.INDIVIDUAL, METHOD.ALLOCATION].includes(cfg.method)) {
    throw new Error(`未知播散办法: ${cfg.method}`);
  }
  if (cfg.productionOverride != null) {
    cfg.productionOverride = Math.max(0, Math.round(Number(cfg.productionOverride)));
  }
  return cfg;
}

function productionFor(scenario, source, cfg) {
  if (cfg.productionOverride != null) return cfg.productionOverride;
  const explicit = scenario.sources?.find((s) => s.x === source.x && s.y === source.y)?.production;
  return explicit ?? scenario.defaults?.production ?? scenario.sourceProduction ?? 100;
}

function addLoss(state, reason, amount, ctx) {
  state.totals.lost += amount;
  state.lostByReason[reason] = (state.lostByReason[reason] ?? 0) + amount;
  state.losses.push({
    round: state.round,
    reason,
    amount,
    sourceId: ctx.sourceId ?? null,
    sourceSide: ctx.sourceSide ?? null,
    cellId: ctx.cellId ?? null,
    target: ctx.target ?? null,
    channelId: ctx.channelId ?? null,
  });
}

function addLanding(state, cell, amount, ctx) {
  if (!state.cellLedger[cell.id]) state.cellLedger[cell.id] = { landed: 0, emerged: 0 };
  state.cellLedger[cell.id].landed += amount;
  state.totals.settled += amount;
  state.landings.push({
    round: state.round,
    cellId: cell.id,
    x: cell.x,
    y: cell.y,
    side: cell.side,
    amount,
    sourceId: ctx.sourceId ?? null,
    sourceSide: ctx.sourceSide ?? null,
    via: ctx.via ?? 'dispersal',
    channelId: ctx.channelId ?? null,
  });
}

// 把一个路由终态结算到状态上（cell / loss / transit 三种）。
function applyRoute(state, grid, route, amount, ctx, roundCellAmount) {
  if (route.kind === 'cell') {
    const cell = grid.cells.get(route.cellId);
    if (!cell) throw new Error(`路由指向不存在的格 ${route.cellId}`);
    addLanding(state, cell, amount, ctx);
    roundCellAmount.set(cell.id, (roundCellAmount.get(cell.id) ?? 0) + amount);
    return { settledCellId: cell.id };
  }
  if (route.kind === 'loss') {
    addLoss(state, route.reason, amount, {
      ...ctx,
      cellId: route.cellId ?? null,
      target: route.target ?? null,
      channelId: route.channelId ?? null,
    });
    return { lost: route.reason };
  }
  if (route.kind === 'transit') {
    state.transit.push({
      id: newId(state, 'tr'),
      channelId: route.channelId,
      fromSide: ctx.sourceSide ?? null,
      target: route.target ?? null,
      count: amount,
      bornRound: state.round,
      bornSeason: state.seasonIndex,
    });
    return { transit: route.channelId };
  }
  throw new Error(`未知路由终态: ${route.kind}`);
}

function sumCohorts(cohorts) {
  return cohorts.reduce((s, c) => s + c.count, 0);
}

export function dormantTotal(state) {
  return sumCohorts(state.cohorts);
}

export function transitTotal(state) {
  return state.transit.reduce((s, t) => s + t.count, 0);
}

// 守恒核对：播散总数 = 沉降 + 流失 + 在途；沉降 = 出苗 + 当前休眠。
export function ledgerCheck(state, tol = 1e-8) {
  const settled = Object.values(state.cellLedger).reduce((s, c) => s + c.landed, 0);
  const emerged = state.totals.emerged;
  const dormant = dormantTotal(state);
  const inTransit = transitTotal(state);
  const lost = state.totals.lost;
  const produced = state.totals.produced;
  const scale = Math.max(1, Math.abs(produced));
  const residual = produced - (settled + lost + inTransit);
  const settledResidual = settled - (emerged + dormant);
  return {
    ok: Math.abs(residual) <= tol * scale && Math.abs(settledResidual) <= tol * scale,
    produced,
    settled,
    emerged,
    dormant,
    lost,
    inTransit,
    residual,
    settledResidual,
    byReason: { ...state.lostByReason },
  };
}

// 落点统计格：每个地块的累计落点 / 出苗 / 当前休眠。
export function statsGrid(state, grid) {
  const dormantByCell = new Map();
  for (const c of state.cohorts) dormantByCell.set(c.cellId, (dormantByCell.get(c.cellId) ?? 0) + c.count);
  const out = {};
  for (const cell of grid.cellList) {
    const led = state.cellLedger[cell.id] ?? { landed: 0, emerged: 0 };
    out[cell.id] = {
      cellId: cell.id,
      x: cell.x,
      y: cell.y,
      side: cell.side,
      terrain: cell.terrain,
      edge: cell.edge,
      channelId: cell.channelId,
      closed: cell.closed,
      landed: led.landed,
      emerged: led.emerged,
      dormant: dormantByCell.get(cell.id) ?? 0,
    };
  }
  return out;
}

export function sideStats(state, grid) {
  const result = {
    A: { side: 'A', produced: 0, settled: 0, emerged: 0, dormant: 0, lost: 0, inTransit: 0 },
    B: { side: 'B', produced: 0, settled: 0, emerged: 0, dormant: 0, lost: 0, inTransit: 0 },
  };
  for (const cell of grid.cellList) {
    if (!cell.side || !result[cell.side]) continue;
    const led = state.cellLedger[cell.id] ?? { landed: 0, emerged: 0 };
    result[cell.side].settled += led.landed;
    result[cell.side].emerged += led.emerged;
  }
  for (const c of state.cohorts) {
    if (c.side && result[c.side]) result[c.side].dormant += c.count;
  }
  for (const e of state.losses) {
    if (e.sourceSide && result[e.sourceSide]) result[e.sourceSide].lost += e.amount;
  }
  for (const t of state.transit) {
    if (t.fromSide && result[t.fromSide]) result[t.fromSide].inTransit += t.count;
  }
  for (const side of ['A', 'B']) result[side].produced = state.producedBySide[side] ?? 0;
  return result;
}

// 推进一轮落种（一个季节）。patch 为操作者调整的输入。
export function step(state, scenario, patch = {}) {
  const grid = buildGrid(scenario);
  const cfg = normalizePatch(state, scenario, patch);
  state.config = cfg;

  state.round += 1;
  const seasonIndex = (state.round - 1) % scenario.seasons.length;
  const season = { ...scenario.seasons[seasonIndex], index: seasonIndex };
  state.seasonIndex = seasonIndex;

  // 1) 既有休眠队列经过一个季节，年龄 +1（年龄与发芽条件分开存储）。
  for (const c of state.cohorts) c.age += 1;

  const roundCellAmount = new Map();
  let deliveredCount = 0;
  let frozenCount = 0;

  // 2) 在途批次投递：通道关闭则原样滞留。
  const remainingTransit = [];
  for (const t of state.transit) {
    if (cfg.channels[t.channelId] === false) {
      remainingTransit.push(t);
      frozenCount += t.count;
      continue;
    }
    const targetCell = t.target ? grid.cells.get(cellKey(t.target.x, t.target.y)) : null;
    let route;
    if (!targetCell) route = { kind: 'loss', reason: LOSS_REASON.OUT_OF_BOUNDS, target: t.target };
    else if (targetCell.terrain !== 'soil')
      route = { kind: 'loss', reason: LOSS_REASON.IMPERMEABLE, cellId: targetCell.id, target: t.target };
    else if (targetCell.closed && !cfg.edgeCellsOpen)
      route = { kind: 'loss', reason: LOSS_REASON.EDGE_CELL_CLOSED, cellId: targetCell.id, target: t.target };
    else route = { kind: 'cell', cellId: targetCell.id };
    applyRoute(state, grid, route, t.count, { sourceId: null, sourceSide: t.fromSide, via: `transit:${t.channelId}`, channelId: t.channelId }, roundCellAmount);
    deliveredCount += t.count;
  }
  state.transit = remainingTransit;

  // 3) 种源播散。
  const producedBefore = state.totals.produced;
  let sampledSeeds = 0;
  for (const source of grid.sourceCells) {
    const count = Math.max(0, Math.round(productionFor(scenario, source, cfg)));
    if (count === 0) continue;
    state.totals.produced += count;
    if (source.side) state.producedBySide[source.side] = (state.producedBySide[source.side] ?? 0) + count;

    const plan = planSource(grid, source, cfg);

    if (cfg.method === METHOD.INDIVIDUAL) {
      const rng = createRng(hashString(`${scenario.id}|${state.seed}|r${state.round}|${source.id}`));
      const weights = plan.outcomes.map((o) => o.weight);
      for (let i = 0; i < count; i++) {
        const idx = rng.categorical(weights);
        applyRoute(state, grid, plan.outcomes[idx].route, 1, { sourceId: source.id, sourceSide: source.side }, roundCellAmount);
        sampledSeeds += 1;
      }
    } else {
      for (const term of plan.terminals) {
        const amount = count * term.weight;
        if (amount === 0) continue;
        const route = term.kind === 'cell'
          ? { kind: 'cell', cellId: term.cellId }
          : term.kind === 'transit'
            ? { kind: 'transit', channelId: term.channelId, target: term.target }
            : { kind: 'loss', reason: term.reason };
        applyRoute(state, grid, route, amount, { sourceId: source.id, sourceSide: source.side }, roundCellAmount);
      }
    }
  }

  // 4) 本轮所有沉降按地块聚合为新休眠队列（年龄 0，保存当季发芽条件快照）。
  for (const [cellId, amount] of roundCellAmount) {
    const cell = grid.cells.get(cellId);
    state.cohorts.push({
      id: newId(state, 'coh'),
      side: cell.side,
      cellId,
      count: amount,
      age: 0,
      minAge: scenario.dormancy?.minAgeSeasons ?? 0,
      bornRound: state.round,
      bornSeason: seasonIndex,
      germ: { ...season.germination },
      lastCheck: null,
    });
  }

  // 5) 发芽判定：年龄达标且当季栖地条件满足，则整队列出苗。
  const germinations = [];
  const surviving = [];
  for (const cohort of state.cohorts) {
    const cell = grid.cells.get(cohort.cellId);
    const hab = effectiveHabitat(scenario, cell, season);
    cohort.lastCheck = {
      round: state.round,
      seasonIndex,
      moisture: Number(hab.moisture.toFixed(4)),
      tempC: Number(hab.tempC.toFixed(2)),
      germReady: hab.germReady,
      age: cohort.age,
      reasons: hab.reasons,
    };
    const ageOk = cohort.age >= cohort.minAge;
    if (ageOk && hab.germReady && cohort.count > 0) {
      const g = cohort.count;
      state.cellLedger[cohort.cellId].emerged += g;
      state.totals.emerged += g;
      const rec = { round: state.round, cohortId: cohort.id, cellId: cohort.cellId, side: cohort.side, count: g, seasonIndex };
      state.germinations.push(rec);
      germinations.push(rec);
    } else {
      surviving.push(cohort);
    }
  }
  state.cohorts = surviving;

  // 6) 快照与核对。
  const roundGrid = {};
  for (const [cellId, amount] of roundCellAmount) roundGrid[cellId] = amount;

  const check = ledgerCheck(state);
  const record = {
    round: state.round,
    seasonIndex,
    seasonName: season.name,
    season: { name: season.name, moisture: season.moisture, tempC: season.tempC, germination: { ...season.germination } },
    input: JSON.parse(JSON.stringify(cfg)),
    producedDelta: state.totals.produced - producedBefore,
    deliveredTransit: deliveredCount,
    frozenTransit: frozenCount,
    sampledSeeds,
    germinations,
    roundGrid,
    statsGrid: statsGrid(state, grid),
    sideTotals: sideStats(state, grid),
    cohorts: state.cohorts.map((c) => ({
      id: c.id, cellId: c.cellId, side: c.side, count: c.count, age: c.age, minAge: c.minAge,
      bornRound: c.bornRound, bornSeason: c.bornSeason, germ: { ...c.germ }, lastCheck: c.lastCheck ? { ...c.lastCheck } : null,
    })),
    transit: state.transit.map((t) => ({
      id: t.id, channelId: t.channelId, fromSide: t.fromSide, target: t.target ? { ...t.target } : null,
      count: t.count, bornRound: t.bornRound, bornSeason: t.bornSeason,
    })),
    ledger: check,
    totals: { ...state.totals },
    lostByReason: { ...state.lostByReason },
  };
  state.history.push(record);
  return record;
}

// 按脚本（scenario.demoScript 或外部脚本）连续推进。
export function runScript(scenario, script, options = {}) {
  const state = createState(scenario, { seed: script.seed ?? options.seed ?? scenario.seed });
  const records = [];
  for (const stepPatch of script.steps ?? []) {
    records.push(step(state, scenario, stepPatch.patch ?? stepPatch));
  }
  return { state, records };
}
