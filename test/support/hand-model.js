// 独立手算模型（验收专用，不 import src/core 的任何仿真/路由/抽样实现）。
//
// 目的：为小网格提供一条与生产实现完全分离的第二条计算路径，用来独立验收：
//   - 播散核概率归一（每个种源的终态权重和 = 1）；
//   - 跨界概率（经开放通道进入在途 vs 被分界拦截）；
//   - 越界/不透水流失计数；
//   - 休眠唤醒次序（年龄 + 当季栖地条件）；
//   - 落点统计格（逐格沉降/出苗/休眠）。
//
// 本文件有意逐项重写：网格解析、风偏核、线段穿界判定、路由、守恒台账与季节推进。
// 它与生产实现共享同一数学模型，但不共享代码，也不读取生产事件流。

export const HAND_LOSS = Object.freeze({
  OUT_OF_BOUNDS: 'out-of-bounds',
  IMPERMEABLE: 'impermeable',
  DIVIDER_BLOCKED: 'divider-blocked',
  EDGE_CELL_CLOSED: 'edge-cell-closed',
});

const TERRAIN = { '.': 'soil', S: 'soil', E: 'soil', '~': 'water', '#': 'rock' };

const keyOf = (x, y) => `${x},${y}`;

/* ---------------- 网格解析 ---------------- */

export function buildHandGrid(scenario) {
  const g = scenario.grid;
  const cols = g.cols;
  const rows = g.rows;
  const splitX = g.splitX == null ? null : g.splitX;
  const cells = new Map();
  const cellList = [];

  for (let y = 0; y < rows; y++) {
    const row = g.layout[y];
    for (let x = 0; x < cols; x++) {
      const ch = row[x];
      const terrain = TERRAIN[ch];
      if (!terrain) throw new Error(`手算模型未知布局字符 ${ch}`);
      const override = g.habitatOverrides?.[keyOf(x, y)] ?? {};
      const cell = {
        id: keyOf(x, y),
        x,
        y,
        char: ch,
        terrain,
        source: ch === 'S',
        closed: ch === 'E',
        edge: x === 0 || y === 0 || x === cols - 1 || y === rows - 1,
        side: splitX == null ? null : x < splitX ? 'A' : 'B',
        channelId: null,
        moistureFactor: override.moistureFactor ?? 1,
        tempOffset: override.tempOffset ?? 0,
        label: override.label ?? null,
      };
      cells.set(cell.id, cell);
      cellList.push(cell);
    }
  }

  const channelByRow = new Map();
  for (const c of g.channels ?? []) {
    const aMouth = splitX == null ? null : cells.get(keyOf(splitX - 1, c.row));
    const bMouth = splitX == null ? null : cells.get(keyOf(splitX, c.row));
    if (aMouth) aMouth.channelId = c.id;
    if (bMouth) bMouth.channelId = c.id;
    channelByRow.set(c.row, { id: c.id, row: c.row, open: c.open !== false, aMouthId: aMouth?.id ?? null, bMouthId: bMouth?.id ?? null });
  }

  return {
    cols,
    rows,
    splitX,
    cells,
    cellList,
    channelByRow,
    sources: cellList.filter((c) => c.source),
  };
}

export function cellAtHand(grid, x, y) {
  if (x < 0 || y < 0 || x >= grid.cols || y >= grid.rows) return null;
  return grid.cells.get(keyOf(x, y)) ?? null;
}

/* ---------------- 风偏核（独立重写并重新归一） ---------------- */

export function handKernelOffsets(angleDeg, radius) {
  const R = Math.max(0, Number(radius) || 0);
  if (R === 0) return [{ dx: 0, dy: 0, w: 1 }];

  const rad = (Number(angleDeg) * Math.PI) / 180;
  const wx = Math.cos(rad);
  const wy = Math.sin(rad);
  const sigmaAlong = Math.max(0.35, R * 1.15);
  const sigmaLat = Math.max(0.22, R * 0.62);
  const drift = R * 0.9;
  const K = Math.ceil(R * 3 + 2);

  const raw = [];
  let sum = 0;
  for (let dy = -K; dy <= K; dy++) {
    for (let dx = -K; dx <= K; dx++) {
      const along = dx * wx + dy * wy;
      const lateral = -dx * wy + dy * wx;
      const z = ((along - drift) ** 2) / (2 * sigmaAlong ** 2) + lateral ** 2 / (2 * sigmaLat ** 2);
      const w = Math.exp(-z);
      raw.push({ dx, dy, w });
      sum += w;
    }
  }
  for (const o of raw) o.w /= sum;
  return raw;
}

// 方便“手算表”核对：返回每个位移的概率，并附带归一前和。
export function handKernelTable(angleDeg, radius) {
  const offsets = handKernelOffsets(angleDeg, radius);
  const sum = offsets.reduce((s, o) => s + o.w, 0);
  const byDelta = new Map(offsets.map((o) => [`${o.dx},${o.dy}`, o.w]));
  return { offsets, sum, byDelta };
}

/* ---------------- 线段穿界与路由（独立重写） ---------------- */

function handFirstCrossing(src, tx, ty, grid) {
  const sx = src.x + 0.5;
  const sy = src.y + 0.5;
  const ex = tx + 0.5;
  const ey = ty + 0.5;
  const crossings = [];
  const addV = (xline, type) => {
    if ((xline > sx && xline < ex) || (xline < sx && xline > ex)) {
      const t = (xline - sx) / (ex - sx);
      crossings.push({ t, type, line: xline, y: sy + t * (ey - sy) });
    }
  };
  const addH = (yline, type) => {
    if ((yline > sy && yline < ey) || (yline < sy && yline > ey)) {
      const t = (yline - sy) / (ey - sy);
      crossings.push({ t, type, line: yline, x: sx + t * (ex - sx) });
    }
  };
  addV(0, 'outer');
  addV(grid.cols, 'outer');
  if (grid.splitX != null) addV(grid.splitX, 'divider');
  addH(0, 'outer');
  addH(grid.rows, 'outer');
  crossings.sort((a, b) => a.t - b.t);
  return crossings[0] ?? null;
}

export function handRoute(grid, src, dx, dy, channelOpen = {}, edgeCellsOpen = false) {
  const tx = src.x + dx;
  const ty = src.y + dy;
  const crossing = handFirstCrossing(src, tx, ty, grid);

  if (crossing && crossing.type === 'divider') {
    const row = Math.min(grid.rows - 1, Math.max(0, Math.floor(crossing.y)));
    const ch = grid.channelByRow.get(row);
    if (ch && channelOpen[ch.id] !== false) {
      return { kind: 'transit', channelId: ch.id, target: { x: tx, y: ty }, crossing };
    }
    return { kind: 'loss', reason: HAND_LOSS.DIVIDER_BLOCKED, crossing };
  }
  if (crossing && crossing.type === 'outer') {
    return { kind: 'loss', reason: HAND_LOSS.OUT_OF_BOUNDS, crossing };
  }
  const target = cellAtHand(grid, tx, ty);
  if (!target) return { kind: 'loss', reason: HAND_LOSS.OUT_OF_BOUNDS, target: { x: tx, y: ty } };
  if (target.terrain !== 'soil') return { kind: 'loss', reason: HAND_LOSS.IMPERMEABLE, cellId: target.id, target: { x: tx, y: ty } };
  if (target.closed && !edgeCellsOpen) return { kind: 'loss', reason: HAND_LOSS.EDGE_CELL_CLOSED, cellId: target.id, target: { x: tx, y: ty } };
  return { kind: 'cell', cellId: target.id, target: { x: tx, y: ty } };
}

// 手算版种源规划：枚举每个位移，聚合到 cell / transit / loss 终态。
export function handPlanSource(grid, source, cfg) {
  const open = cfg.channels ?? {};
  const edgeOpen = cfg.edgeCellsOpen === true;
  const offsets = handKernelOffsets(cfg.angleDeg, cfg.radius);
  const terminals = new Map();
  const outcomes = [];
  const bump = (key, base, w) => {
    const cur = terminals.get(key);
    if (cur) cur.weight += w;
    else terminals.set(key, { ...base, weight: w });
  };
  for (const o of offsets) {
    const route = handRoute(grid, source, o.dx, o.dy, open, edgeOpen);
    outcomes.push({ dx: o.dx, dy: o.dy, w: o.w, route });
    if (route.kind === 'cell') bump(`cell:${route.cellId}`, { kind: 'cell', cellId: route.cellId }, o.w);
    else if (route.kind === 'transit') bump(`transit:${route.channelId}:${route.target.x},${route.target.y}`, { kind: 'transit', channelId: route.channelId, target: route.target }, o.w);
    else bump(`loss:${route.reason}`, { kind: 'loss', reason: route.reason }, o.w);
  }
  const totalWeight = [...terminals.values()].reduce((s, t) => s + t.weight, 0);
  return { sourceId: source.id, outcomes, terminals: [...terminals.values()], totalWeight };
}

// 跨界概率：返回 (a) 经开放通道进入在途的概率 (b) 被分界拦截的概率 (c) 越界/不透水等流失概率。
export function handCrossBoundaryProbabilities(grid, source, cfg) {
  const plan = handPlanSource(grid, source, cfg);
  let transit = 0;
  let dividerBlocked = 0;
  const otherLoss = {};
  let landed = 0;
  for (const t of plan.terminals) {
    if (t.kind === 'transit') transit += t.weight;
    else if (t.kind === 'cell') landed += t.weight;
    else if (t.reason === HAND_LOSS.DIVIDER_BLOCKED) dividerBlocked += t.weight;
    else otherLoss[t.reason] = (otherLoss[t.reason] ?? 0) + t.weight;
  }
  return { transit, dividerBlocked, otherLoss, landed, total: plan.totalWeight };
}

/* ---------------- 栖地条件 ---------------- */

export function handHabitat(cell, season) {
  const moisture = Math.min(1, Math.max(0, season.moisture * cell.moistureFactor));
  const tempC = season.tempC + cell.tempOffset;
  const r = season.germination;
  const germReady = moisture >= r.moistureMin && tempC >= r.tempMin && tempC <= r.tempMax;
  return { moisture, tempC, germReady };
}

/* ---------------- 自带种子：独立重写的确定性抽样 ---------------- */

function hashFnv1a(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32Hand(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function handRngForSource(scenarioId, seed, round, sourceId) {
  const next = mulberry32Hand(hashFnv1a(`${scenarioId}|${seed}|r${round}|${sourceId}`));
  return {
    next,
    categorical(weights) {
      const total = weights.reduce((s, w) => s + w, 0);
      let r = next() * total;
      for (let i = 0; i < weights.length; i++) {
        r -= weights[i];
        if (r < 0) return i;
      }
      return weights.length - 1;
    },
  };
}

/* ---------------- 完整手算运行 ---------------- */

function pct(n) {
  return Math.abs(n - Math.round(n)) < 1e-9 ? Math.round(n) : Number(n.toFixed(9));
}

export function handCreateState(scenario, { seed } = {}) {
  const cfg = {
    method: scenario.defaults?.method ?? 'individual',
    angleDeg: scenario.defaults?.angleDeg ?? 0,
    radius: scenario.defaults?.radius ?? 1.2,
    channels: Object.fromEntries((scenario.grid?.channels ?? []).map((c) => [c.id, c.open !== false])),
    edgeCellsOpen: scenario.grid?.edgeCellsOpen === true,
    productionOverride: scenario.defaults?.production ?? null,
  };
  return {
    scenarioId: scenario.id,
    seed: seed ?? scenario.seed ?? 20261204,
    round: 0,
    seasonIndex: 0,
    cfg,
    totals: { produced: 0, settled: 0, emerged: 0, lost: 0 },
    cellLedger: {},
    cohorts: [],
    transit: [],
    landings: [],
    losses: [],
    germinations: [],
    producedBySide: { A: 0, B: 0 },
    lostByReason: {},
    idSeq: 0,
    records: [],
  };
}

function handMergeCfg(state, scenario, patch = {}) {
  const cfg = {
    ...state.cfg,
    ...patch,
    channels: { ...state.cfg.channels, ...(patch.channels ?? {}) },
  };
  cfg.angleDeg = Number(cfg.angleDeg);
  cfg.radius = Number(cfg.radius);
  if (!Number.isFinite(cfg.angleDeg) || !Number.isFinite(cfg.radius) || cfg.radius < 0) throw new Error('手算模型：非法风向或半径');
  if (cfg.productionOverride != null) cfg.productionOverride = Math.max(0, Math.round(Number(cfg.productionOverride)));
  return cfg;
}

function handProductionFor(scenario, source, cfg) {
  if (cfg.productionOverride != null) return cfg.productionOverride;
  const explicit = scenario.sources?.find((s) => s.x === source.x && s.y === source.y)?.production;
  return explicit ?? scenario.defaults?.production ?? scenario.sourceProduction ?? 100;
}

function handAddLoss(state, reason, amount, ctx = {}) {
  state.totals.lost += amount;
  state.lostByReason[reason] = (state.lostByReason[reason] ?? 0) + amount;
  state.losses.push({ round: state.round, reason, amount, sourceId: ctx.sourceId ?? null, sourceSide: ctx.sourceSide ?? null, cellId: ctx.cellId ?? null, target: ctx.target ?? null, channelId: ctx.channelId ?? null });
}

function handAddLanding(state, cell, amount, ctx = {}) {
  if (!state.cellLedger[cell.id]) state.cellLedger[cell.id] = { landed: 0, emerged: 0 };
  state.cellLedger[cell.id].landed += amount;
  state.totals.settled += amount;
  state.landings.push({ round: state.round, cellId: cell.id, x: cell.x, y: cell.y, side: cell.side, amount, sourceId: ctx.sourceId ?? null, sourceSide: ctx.sourceSide ?? null, via: ctx.via ?? 'dispersal', channelId: ctx.channelId ?? null });
}

function handNextId(state, prefix) {
  state.idSeq += 1;
  return `${prefix}-r${state.round}-${state.idSeq}`;
}

function handApplyRoute(state, grid, route, amount, ctx, roundCellAmount) {
  if (route.kind === 'cell') {
    const cell = grid.cells.get(route.cellId);
    handAddLanding(state, cell, amount, ctx);
    roundCellAmount.set(cell.id, (roundCellAmount.get(cell.id) ?? 0) + amount);
    return;
  }
  if (route.kind === 'loss') {
    handAddLoss(state, route.reason, amount, { ...ctx, cellId: route.cellId ?? null, target: route.target ?? null, channelId: route.channelId ?? null });
    return;
  }
  if (route.kind === 'transit') {
    state.transit.push({ id: handNextId(state, 'tr'), channelId: route.channelId, fromSide: ctx.sourceSide ?? null, target: route.target ?? null, count: amount, bornRound: state.round, bornSeason: state.seasonIndex });
    return;
  }
  throw new Error(`手算模型未知路由 ${route.kind}`);
}

function handStatsGrid(state, grid) {
  const dormantByCell = new Map();
  for (const c of state.cohorts) dormantByCell.set(c.cellId, (dormantByCell.get(c.cellId) ?? 0) + c.count);
  const out = {};
  for (const cell of grid.cellList) {
    const led = state.cellLedger[cell.id] ?? { landed: 0, emerged: 0 };
    out[cell.id] = { cellId: cell.id, x: cell.x, y: cell.y, side: cell.side, terrain: cell.terrain, landed: pct(led.landed), emerged: pct(led.emerged), dormant: pct(dormantByCell.get(cell.id) ?? 0) };
  }
  return out;
}

function handSideStats(state, grid) {
  const res = { A: { produced: 0, settled: 0, emerged: 0, dormant: 0, lost: 0, inTransit: 0 }, B: { produced: 0, settled: 0, emerged: 0, dormant: 0, lost: 0, inTransit: 0 } };
  for (const cell of grid.cellList) {
    if (!cell.side || !res[cell.side]) continue;
    const led = state.cellLedger[cell.id] ?? { landed: 0, emerged: 0 };
    res[cell.side].settled += led.landed;
    res[cell.side].emerged += led.emerged;
  }
  for (const c of state.cohorts) if (c.side && res[c.side]) res[c.side].dormant += c.count;
  for (const e of state.losses) if (e.sourceSide && res[e.sourceSide]) res[e.sourceSide].lost += e.amount;
  for (const t of state.transit) if (t.fromSide && res[t.fromSide]) res[t.fromSide].inTransit += t.count;
  res.A.produced = state.producedBySide.A;
  res.B.produced = state.producedBySide.B;
  return res;
}

export function handLedger(state) {
  const settled = Object.values(state.cellLedger).reduce((s, c) => s + c.landed, 0);
  const dormant = state.cohorts.reduce((s, c) => s + c.count, 0);
  const inTransit = state.transit.reduce((s, t) => s + t.count, 0);
  const emerged = state.totals.emerged;
  const lost = state.totals.lost;
  const produced = state.totals.produced;
  return {
    produced,
    settled,
    emerged,
    dormant,
    lost,
    inTransit,
    residual: produced - (settled + lost + inTransit),
    settledResidual: settled - (emerged + dormant),
    byReason: { ...state.lostByReason },
  };
}

// 推进一轮手算：顺序与生产实现一致（增龄 → 在途投递 → 播散 → 新队列 → 发芽 → 快照）。
export function handStep(state, scenario, patch = {}) {
  const grid = buildHandGrid(scenario);
  const cfg = handMergeCfg(state, scenario, patch);
  state.cfg = cfg;
  state.round += 1;
  const seasonIndex = (state.round - 1) % scenario.seasons.length;
  const season = { ...scenario.seasons[seasonIndex], index: seasonIndex };
  state.seasonIndex = seasonIndex;

  for (const c of state.cohorts) c.age += 1;

  const roundCellAmount = new Map();
  let deliveredTransit = 0;
  let frozenTransit = 0;

  const remaining = [];
  for (const t of state.transit) {
    if (cfg.channels[t.channelId] === false) {
      remaining.push(t);
      frozenTransit += t.count;
      continue;
    }
    const targetCell = t.target ? grid.cells.get(keyOf(t.target.x, t.target.y)) : null;
    let route;
    if (!targetCell) route = { kind: 'loss', reason: HAND_LOSS.OUT_OF_BOUNDS, target: t.target };
    else if (targetCell.terrain !== 'soil') route = { kind: 'loss', reason: HAND_LOSS.IMPERMEABLE, cellId: targetCell.id, target: t.target };
    else if (targetCell.closed && !cfg.edgeCellsOpen) route = { kind: 'loss', reason: HAND_LOSS.EDGE_CELL_CLOSED, cellId: targetCell.id, target: t.target };
    else route = { kind: 'cell', cellId: targetCell.id };
    handApplyRoute(state, grid, route, t.count, { sourceSide: t.fromSide, via: `transit:${t.channelId}`, channelId: t.channelId }, roundCellAmount);
    deliveredTransit += t.count;
  }
  state.transit = remaining;

  const producedBefore = state.totals.produced;
  let sampledSeeds = 0;
  for (const source of grid.sources) {
    const count = Math.max(0, Math.round(handProductionFor(scenario, source, cfg)));
    if (count === 0) continue;
    state.totals.produced += count;
    if (source.side) state.producedBySide[source.side] += count;
    const plan = handPlanSource(grid, source, cfg);
    if (cfg.method === 'individual') {
      const rng = handRngForSource(scenario.id, state.seed, state.round, source.id);
      const weights = plan.outcomes.map((o) => o.w);
      for (let i = 0; i < count; i++) {
        const idx = rng.categorical(weights);
        handApplyRoute(state, grid, plan.outcomes[idx].route, 1, { sourceId: source.id, sourceSide: source.side }, roundCellAmount);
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
        handApplyRoute(state, grid, route, amount, { sourceId: source.id, sourceSide: source.side }, roundCellAmount);
      }
    }
  }

  for (const [cellId, amount] of roundCellAmount) {
    const cell = grid.cells.get(cellId);
    state.cohorts.push({ id: handNextId(state, 'coh'), side: cell.side, cellId, count: amount, age: 0, minAge: scenario.dormancy?.minAgeSeasons ?? 0, bornRound: state.round, bornSeason: seasonIndex, germ: { ...season.germination }, lastCheck: null });
  }

  const germinations = [];
  const surviving = [];
  for (const cohort of state.cohorts) {
    const cell = grid.cells.get(cohort.cellId);
    const hab = handHabitat(cell, season);
    cohort.lastCheck = { round: state.round, seasonIndex, moisture: Number(hab.moisture.toFixed(4)), tempC: Number(hab.tempC.toFixed(2)), germReady: hab.germReady, age: cohort.age };
    if (cohort.age >= cohort.minAge && hab.germReady && cohort.count > 0) {
      state.cellLedger[cohort.cellId].emerged += cohort.count;
      state.totals.emerged += cohort.count;
      const rec = { round: state.round, cohortId: cohort.id, cellId: cohort.cellId, side: cohort.side, count: cohort.count, seasonIndex, ageAtGermination: cohort.age };
      state.germinations.push(rec);
      germinations.push(rec);
    } else {
      surviving.push(cohort);
    }
  }
  state.cohorts = surviving;

  const roundGrid = {};
  for (const [cellId, amount] of roundCellAmount) roundGrid[cellId] = pct(amount);

  const ledger = handLedger(state);
  const record = {
    round: state.round,
    seasonIndex,
    seasonName: season.name,
    input: JSON.parse(JSON.stringify(cfg)),
    producedDelta: state.totals.produced - producedBefore,
    deliveredTransit,
    frozenTransit,
    sampledSeeds,
    germinations,
    roundGrid,
    statsGrid: handStatsGrid(state, grid),
    sideTotals: handSideStats(state, grid),
    cohorts: state.cohorts.map((c) => ({ id: c.id, cellId: c.cellId, side: c.side, count: pct(c.count), age: c.age, minAge: c.minAge, bornRound: c.bornRound, bornSeason: c.bornSeason, germ: { ...c.germ }, lastCheck: c.lastCheck ? { ...c.lastCheck } : null })),
    transit: state.transit.map((t) => ({ id: t.id, channelId: t.channelId, fromSide: t.fromSide, target: t.target ? { ...t.target } : null, count: pct(t.count), bornRound: t.bornRound, bornSeason: t.bornSeason })),
    ledger,
    totals: { ...state.totals },
    lostByReason: { ...state.lostByReason },
  };
  state.records.push(record);
  return record;
}

export function handRun(scenario, script, { seed } = {}) {
  const state = handCreateState(scenario, { seed: script?.seed ?? seed ?? scenario.seed });
  const records = [];
  for (const stepPatch of script?.steps ?? []) records.push(handStep(state, scenario, stepPatch.patch ?? stepPatch));
  return { state, records };
}

/* ---------------- 手算失败定位 ---------------- */

// 逐格比较两条独立路径的落点统计格；返回首个不一致位置，用于“失败位置”验收。
export function handDiffStats(left, right, grid, tol = 1e-7) {
  const rows = [];
  for (const cell of grid.cellList) {
    const l = left.statsGrid?.[cell.id] ?? { landed: 0, emerged: 0, dormant: 0 };
    const r = right.statsGrid?.[cell.id] ?? { landed: 0, emerged: 0, dormant: 0 };
    const diffs = {};
    for (const k of ['landed', 'emerged', 'dormant']) {
      const d = (l[k] ?? 0) - (r[k] ?? 0);
      if (Math.abs(d) > tol * Math.max(1, Math.abs(l[k]), Math.abs(r[k]))) diffs[k] = { left: l[k], right: r[k], delta: d };
    }
    if (Object.keys(diffs).length) rows.push({ cellId: cell.id, x: cell.x, y: cell.y, diffs });
  }
  return { equal: rows.length === 0, rows };
}
