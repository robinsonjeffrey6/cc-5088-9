// 参考数值投影：生成器与测试共用同一投影，保证“参考文件”和“复测结果”口径一致。
// 数值统一保留 6 位小数，避免浮点尾差污染参考比对。

import { ledgerCheck } from './sim.js';

export function r6(v) {
  if (typeof v !== 'number') return v;
  const n = Math.round(v * 1e6) / 1e6;
  return Object.is(n, -0) ? 0 : n;
}

function roundObj(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'number') out[k] = r6(v);
    else if (v && typeof v === 'object') out[k] = roundObj(v);
    else out[k] = v;
  }
  return out;
}

function nonzeroGrid(grid) {
  const out = {};
  for (const [id, v] of Object.entries(grid ?? {})) {
    if (Math.abs(v) > 1e-9) out[id] = r6(v);
  }
  return out;
}

export function projectRun(scenario, state, records) {
  return {
    scenarioId: scenario.id,
    seed: state.seed,
    rounds: records.map((r) => ({
      round: r.round,
      seasonIndex: r.seasonIndex,
      seasonName: r.seasonName,
      input: {
        method: r.input.method,
        angleDeg: r.input.angleDeg,
        radius: r.input.radius,
        channels: r.input.channels,
        edgeCellsOpen: r.input.edgeCellsOpen,
        productionOverride: r.input.productionOverride,
      },
      producedDelta: r6(r.producedDelta),
      deliveredTransit: r6(r.deliveredTransit),
      frozenTransit: r6(r.frozenTransit),
      germinationCount: r6(r.germinations.reduce((s, g) => s + g.count, 0)),
      germinations: r.germinations.map((g) => ({ cellId: g.cellId, side: g.side, count: r6(g.count) })),
      ledger: roundObj({
        ok: r.ledger.ok,
        produced: r.ledger.produced,
        settled: r.ledger.settled,
        emerged: r.ledger.emerged,
        dormant: r.ledger.dormant,
        lost: r.ledger.lost,
        inTransit: r.ledger.inTransit,
        residual: r.ledger.residual,
        settledResidual: r.ledger.settledResidual,
        byReason: r.ledger.byReason,
      }),
      sideTotals: roundObj(r.sideTotals),
      roundGrid: nonzeroGrid(r.roundGrid),
      statsGrid: Object.fromEntries(
        Object.entries(r.statsGrid).map(([id, g]) => [
          id,
          { landed: r6(g.landed), emerged: r6(g.emerged), dormant: r6(g.dormant) },
        ])
      ),
    })),
    final: {
      totals: roundObj(state.totals),
      lostByReason: roundObj(state.lostByReason),
      ledger: roundObj(ledgerCheck(state)),
      cellLedger: roundObj(state.cellLedger),
      cohorts: state.cohorts.map((c) => ({
        cellId: c.cellId,
        side: c.side,
        count: r6(c.count),
        age: c.age,
        minAge: c.minAge,
        bornRound: c.bornRound,
        bornSeason: c.bornSeason,
      })),
      transit: state.transit.map((t) => ({
        channelId: t.channelId,
        fromSide: t.fromSide,
        target: t.target,
        count: r6(t.count),
        bornRound: t.bornRound,
        bornSeason: t.bornSeason,
      })),
    },
  };
}
