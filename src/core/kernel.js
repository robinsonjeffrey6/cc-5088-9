// 风偏置离散播散核 + 边界/通道路由。
// 两种播散办法共用同一套权重：
//   - 按个体采样：每粒种子按权重做类别抽样（随机抽样，固定种子可复现）；
//   - 对地块守恒分摊：把源产量按权重分数分摊到各地块/桶（质量守恒，无抽样误差）。
// 路由只做“到达哪里”的判定，绝不产生反射/回吹结果。

import { cellAt, windVector } from './grid.js';

export const LOSS_REASON = {
  OUT_OF_BOUNDS: 'out-of-bounds', // 越出关卡外缘
  IMPERMEABLE: 'impermeable', // 落到水/岩石等不透水地块
  DIVIDER_BLOCKED: 'divider-blocked', // 内部分界无开放通道
  EDGE_CELL_CLOSED: 'edge-cell-closed', // 边缘格尚未开放
};

// 半径压到 0 时退化为源格单点（delta），这是零半径验收的基线。
export function kernelOffsetWeights(angleDeg, radius) {
  const R = Math.max(0, Number(radius) || 0);
  if (R === 0) return [{ dx: 0, dy: 0, w: 1 }];

  const wind = windVector(angleDeg);
  const sigmaAlong = Math.max(0.35, R * 1.15);
  const sigmaLat = Math.max(0.22, R * 0.62);
  const drift = R * 0.9;
  const K = Math.ceil(R * 3 + 2);

  const out = [];
  let sum = 0;
  for (let dy = -K; dy <= K; dy++) {
    for (let dx = -K; dx <= K; dx++) {
      const along = dx * wind.x + dy * wind.y; // 沿风向投影
      const lateral = -dx * wind.y + dy * wind.x; // 垂直风向投影
      const z =
        ((along - drift) ** 2) / (2 * sigmaAlong * sigmaAlong) +
        (lateral ** 2) / (2 * sigmaLat * sigmaLat);
      const w = Math.exp(-z);
      out.push({ dx, dy, w });
      sum += w;
    }
  }
  for (const o of out) o.w /= sum; // 截断支撑后重新归一：离散核定义，保证分摊守恒
  return out;
}

// 求线段从源格中心到位移终点之间穿过的第一条边界线。
function firstBoundaryCrossing(src, tx, ty, grid) {
  const sx = src.x + 0.5;
  const sy = src.y + 0.5;
  const ex = tx + 0.5;
  const ey = ty + 0.5;
  const crossings = [];

  const addVertical = (xline, type) => {
    if ((xline > sx && xline < ex) || (xline < sx && xline > ex)) {
      const t = (xline - sx) / (ex - sx);
      crossings.push({ t, type, line: xline, y: sy + t * (ey - sy) });
    }
  };
  const addHorizontal = (yline, type) => {
    if ((yline > sy && yline < ey) || (yline < sy && yline > ey)) {
      const t = (yline - sy) / (ey - sy);
      crossings.push({ t, type, line: yline, x: sx + t * (ex - sx) });
    }
  };
  addVertical(0, 'outer');
  addVertical(grid.cols, 'outer');
  if (grid.splitX != null) addVertical(grid.splitX, 'divider');
  addHorizontal(0, 'outer');
  addHorizontal(grid.rows, 'outer');

  crossings.sort((a, b) => a.t - b.t);
  return crossings[0] ?? null;
}

// 把一个整数位移路由为终态。返回对象的 kind：
//   cell   -> 落到可沉降土壤格
//   transit-> 经开放跨界通道进入途中批次（下一回合投递）
//   loss   -> 流失（带原因），不存在 reflect/回吹 分支
export function routeOffset(grid, src, dx, dy, channelOpen, edgeCellsOpen) {
  const tx = src.x + dx;
  const ty = src.y + dy;
  const crossing = firstBoundaryCrossing(src, tx, ty, grid);

  if (crossing && crossing.type === 'divider') {
    const row = Math.min(grid.rows - 1, Math.max(0, Math.floor(crossing.y)));
    const ch = grid.channelByRow.get(row);
    if (ch && channelOpen[ch.id] !== false) {
      return { kind: 'transit', channelId: ch.id, target: { x: tx, y: ty }, crossing };
    }
    return { kind: 'loss', reason: LOSS_REASON.DIVIDER_BLOCKED, crossing };
  }

  if (crossing && crossing.type === 'outer') {
    return { kind: 'loss', reason: LOSS_REASON.OUT_OF_BOUNDS, crossing };
  }

  const target = cellAt(grid, tx, ty);
  if (!target) return { kind: 'loss', reason: LOSS_REASON.OUT_OF_BOUNDS, target: { x: tx, y: ty } };
  if (target.terrain !== 'soil') {
    return { kind: 'loss', reason: LOSS_REASON.IMPERMEABLE, cellId: target.id, target: { x: tx, y: ty } };
  }
  if (target.closed && !edgeCellsOpen) {
    return { kind: 'loss', reason: LOSS_REASON.EDGE_CELL_CLOSED, cellId: target.id, target: { x: tx, y: ty } };
  }
  return { kind: 'cell', cellId: target.id, target: { x: tx, y: ty } };
}

// 为一个种源格规划整轮权重：每个偏移带权重与路由结果，按终态聚合。
// channelOpen: { [channelId]: boolean }；edgeCellsOpen: boolean。
export function planSource(grid, source, cfg) {
  const offsets = kernelOffsetWeights(cfg.angleDeg, cfg.radius);
  const channelOpen = cfg.channels ?? {};
  const edgeCellsOpen = cfg.edgeCellsOpen === true;
  const outcomes = [];
  const terminal = new Map(); // key -> 聚合终态

  const bump = (key, entry, w) => {
    const cur = terminal.get(key);
    if (cur) cur.weight += w;
    else terminal.set(key, { ...entry, weight: w });
  };

  for (const o of offsets) {
    const route = routeOffset(grid, source, o.dx, o.dy, channelOpen, edgeCellsOpen);
    const outcome = { dx: o.dx, dy: o.dy, weight: o.w, route };
    outcomes.push(outcome);

    if (route.kind === 'cell') {
      bump(`cell:${route.cellId}`, { kind: 'cell', cellId: route.cellId }, o.w);
    } else if (route.kind === 'transit') {
      const key = `transit:${route.channelId}:${route.target.x},${route.target.y}`;
      bump(key, { kind: 'transit', channelId: route.channelId, target: route.target }, o.w);
    } else {
      const key = `loss:${route.reason}`;
      bump(key, { kind: 'loss', reason: route.reason }, o.w);
    }
  }

  let totalWeight = 0;
  for (const t of terminal.values()) totalWeight += t.weight;
  return { sourceId: source.id, outcomes, terminals: [...terminal.values()], totalWeight };
}

// 边缘格预测概率（路由后）：返回每个外缘土壤格的核概率，以及流失桶概率。
export function edgeCellProbabilities(grid, source, cfg) {
  const plan = planSource(grid, source, cfg);
  const byCell = new Map();
  const loss = {};
  let transit = 0;
  for (const t of plan.terminals) {
    if (t.kind === 'cell') {
      const cell = grid.cells.get(t.cellId);
      if (cell?.edge) byCell.set(t.cellId, t.weight);
    } else if (t.kind === 'loss') {
      loss[t.reason] = (loss[t.reason] ?? 0) + t.weight;
    } else if (t.kind === 'transit') {
      transit += t.weight;
    }
  }
  return { edgeCells: byCell, loss, transit, total: plan.totalWeight };
}
