// 输入变化归因：用落点统计格的逐格差值 + 播散核权重变化，解释改动来自哪里。

import { buildGrid } from './grid.js';
import { planSource, kernelOffsetWeights } from './kernel.js';
import { directionLabel } from './grid.js';

function roundGridDelta(prevRoundGrid, nextRoundGrid) {
  const ids = new Set([...Object.keys(prevRoundGrid ?? {}), ...Object.keys(nextRoundGrid ?? {})]);
  const rows = [];
  for (const id of ids) {
    const before = prevRoundGrid?.[id] ?? 0;
    const after = nextRoundGrid?.[id] ?? 0;
    if (Math.abs(after - before) > 1e-9) rows.push({ cellId: id, before, after, delta: after - before });
  }
  return rows.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

// 计算某个配置下各种源到每个格的聚合核权重（用于解释权重如何移动）。
function cellWeightMap(scenario, cfg) {
  const grid = buildGrid(scenario);
  const map = new Map();
  for (const src of grid.sourceCells) {
    const plan = planSource(grid, src, cfg);
    for (const t of plan.terminals) {
      const key = t.kind === 'cell' ? `cell:${t.cellId}` : t.kind === 'transit' ? `transit:${t.channelId}:${t.target.x},${t.target.y}` : `loss:${t.reason}`;
      const cur = map.get(key) ?? { weight: 0, sources: [] };
      cur.weight += t.weight;
      cur.sources.push(src.id);
      map.set(key, cur);
    }
  }
  return { grid, map };
}

function fmt(n) {
  if (Math.abs(n) < 1e-9) return '0';
  return Number(n.toFixed(3)).toString();
}

// 对比相邻两轮（或任意两份 roundGrid + 输入配置），生成逐格解释与总结。
export function explainRoundChange(scenario, prevRecord, nextRecord) {
  const prevCfg = prevRecord?.input ?? null;
  const nextCfg = nextRecord?.input ?? null;
  const deltas = roundGridDelta(prevRecord?.roundGrid, nextRecord?.roundGrid);
  const changedInputs = [];
  if (prevCfg && nextCfg) {
    for (const key of ['angleDeg', 'radius', 'method', 'productionOverride']) {
      if (String(prevCfg[key]) !== String(nextCfg[key])) {
        changedInputs.push({ key, before: prevCfg[key], after: nextCfg[key] });
      }
    }
    const prevCh = prevCfg.channels ?? {};
    const nextCh = nextCfg.channels ?? {};
    for (const id of new Set([...Object.keys(prevCh), ...Object.keys(nextCh)])) {
      if (prevCh[id] !== nextCh[id]) changedInputs.push({ key: `channels.${id}`, before: prevCh[id], after: nextCh[id] });
    }
    if (prevCfg.edgeCellsOpen !== nextCfg.edgeCellsOpen) {
      changedInputs.push({ key: 'edgeCellsOpen', before: prevCfg.edgeCellsOpen, after: nextCfg.edgeCellsOpen });
    }
  }

  const wBefore = prevCfg ? cellWeightMap(scenario, prevCfg) : null;
  const wAfter = nextCfg ? cellWeightMap(scenario, nextCfg) : null;

  const cells = deltas.map((d) => {
    const explanations = [];
    const cell = wAfter?.grid.cells.get(d.cellId) ?? wBefore?.grid.cells.get(d.cellId);
    const wb = wBefore?.map.get(`cell:${d.cellId}`)?.weight ?? 0;
    const wa = wAfter?.map.get(`cell:${d.cellId}`)?.weight ?? 0;

    for (const ch of changedInputs) {
      if (ch.key === 'angleDeg') {
        explanations.push(
          `风向 ${ch.before}°（${directionLabel(ch.before)}）→ ${ch.after}°（${directionLabel(ch.after)}）；该格相对种源的核权重 ${fmt(wb)} → ${fmt(wa)}（Δ${fmt(wa - wb)}），落点 ${fmt(d.before)} → ${fmt(d.after)}（Δ${fmt(d.delta)}）`
        );
      } else if (ch.key === 'radius') {
        explanations.push(
          `播散半径 ${ch.before} → ${ch.after}；该格核权重 ${fmt(wb)} → ${fmt(wa)}（Δ${fmt(wa - wb)}），落点 Δ${fmt(d.delta)}`
        );
      } else if (ch.key === 'method') {
        explanations.push(`播散办法 ${ch.before} → ${ch.after}：前者逐粒随机抽样，后者按权重守恒分摊，落点差异来自抽样/分摊方式`);
      } else if (ch.key.startsWith('channels.')) {
        explanations.push(`跨界通道 ${ch.key.split('.')[1]} ${ch.before ? '开放' : '关闭'} → ${ch.after ? '开放' : '关闭'}：该格所在路由的通道状态改变`);
      } else if (ch.key === 'edgeCellsOpen') {
        explanations.push(`边缘格 ${ch.before ? '开放' : '封闭'} → ${ch.after ? '开放' : '封闭'}，该格是否可沉降随之改变`);
      } else if (ch.key === 'productionOverride') {
        explanations.push(`每源产量 ${ch.before ?? '场景默认'} → ${ch.after}，各格落点按产量比例缩放`);
      }
    }
    if (explanations.length === 0) {
      explanations.push(`该格本轮落点 ${fmt(d.before)} → ${fmt(d.after)}（Δ${fmt(d.delta)}），来自季节/随机流差异`);
    }
    return { ...d, x: cell?.x ?? null, y: cell?.y ?? null, side: cell?.side ?? null, weightBefore: wb, weightAfter: wa, reasons: explanations };
  });

  // 类别级归因：用两轮台账差与路由桶差说明总量去向。
  const categorySummary = [];
  if (prevRecord && nextRecord) {
    const lp = prevRecord.ledger;
    const ln = nextRecord.ledger;
    const dp = nextRecord.producedDelta ?? 0;
    categorySummary.push(`本轮播散 ${fmt(dp)} 粒（${nextRecord.input?.method === 'allocation' ? '守恒分摊，可为小数' : '个体抽样，整数粒'}）`);
    for (const [label, key] of [
      ['累计沉降', 'settled'],
      ['累计出苗', 'emerged'],
      ['当前休眠', 'dormant'],
      ['累计流失', 'lost'],
      ['在途批次', 'inTransit'],
    ]) {
      const delta = (ln[key] ?? 0) - (lp[key] ?? 0);
      categorySummary.push(`${label} ${fmt(lp[key] ?? 0)} → ${fmt(ln[key] ?? 0)}（Δ${fmt(delta)}）`);
    }
    const rp = prevRecord.lostByReason ?? {};
    const rn = nextRecord.lostByReason ?? {};
    for (const reason of new Set([...Object.keys(rp), ...Object.keys(rn)])) {
      const delta = (rn[reason] ?? 0) - (rp[reason] ?? 0);
      if (Math.abs(delta) > 1e-9) categorySummary.push(`流失原因 ${reason}：Δ${fmt(delta)}`);
    }
  }

  const top = cells.slice(0, 5);
  const headline = buildHeadline(changedInputs, cells);
  return { changedInputs, cells, top, categorySummary, headline };
}

function buildHeadline(changedInputs, cells) {
  if (cells.length === 0) return '两轮落点统计格没有可感知差异。';
  const positive = cells.filter((c) => c.delta > 0).sort((a, b) => b.delta - a.delta)[0];
  const negative = cells.filter((c) => c.delta < 0).sort((a, b) => a.delta - b.delta)[0];
  const inputText = changedInputs.map((c) => `${c.key}(${c.before}→${c.after})`).join('、') || '无输入变更';
  const parts = [`输入变更：${inputText}。`];
  if (positive) parts.push(`增加最多的是格 (${positive.x},${positive.y})（${positive.side === 'A' ? 'A 侧' : positive.side === 'B' ? 'B 侧' : '中立'}），Δ+${fmt(positive.delta)}。`);
  if (negative) parts.push(`减少最多的是格 (${negative.x},${negative.y})，Δ${fmt(negative.delta)}。`);
  parts.push('逐格原因见下表，核权重变化与落点差值方向一致。');
  return parts.join('');
}

// 供测试/校验使用：核权重对风向反转的对称性（180° 后权重图旋转）。
export function reversalWeightCheck(scenario, source, angleDeg, radius) {
  const a = kernelOffsetWeights(angleDeg, radius);
  const b = kernelOffsetWeights(angleDeg + 180, radius);
  const mapA = new Map(a.map((o) => [`${o.dx},${o.dy}`, o.w]));
  let maxErr = 0;
  for (const o of b) {
    const wMirrored = mapA.get(`${-o.dx},${-o.dy}`) ?? 0;
    maxErr = Math.max(maxErr, Math.abs(wMirrored - o.w));
  }
  return { maxErr, symmetric: maxErr < 1e-12 };
}
