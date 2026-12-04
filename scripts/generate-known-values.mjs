// 生成 scenarios/known-values/*.json：只用手算模型（test/support/hand-model.js）计算真值，
// 不调用生产引擎。真值是“独立手算”的落点统计格与跨界/流出概率，测试时读它来核对生产实现。

import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScenarioByRel } from '/workspace/src/node/scenario-store.js';
import {
  handRun,
  handCrossBoundaryProbabilities,
  buildHandGrid,
} from '/workspace/test/support/hand-model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'scenarios', 'known-values');
const r6 = (v) => (Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : Number(v.toFixed(6)));

function nonzero(grid) {
  const out = {};
  for (const [id, v] of Object.entries(grid ?? {})) if (Math.abs(v) > 1e-9) out[id] = r6(v);
  return out;
}

function summaryRound(r) {
  return {
    round: r.round,
    seasonIndex: r.seasonIndex,
    seasonName: r.seasonName,
    angleDeg: r.input.angleDeg,
    channels: { ...r.input.channels },
    producedDelta: r6(r.producedDelta),
    ledger: {
      produced: r6(r.ledger.produced),
      settled: r6(r.ledger.settled),
      emerged: r6(r.ledger.emerged),
      dormant: r6(r.ledger.dormant),
      lost: r6(r.ledger.lost),
      inTransit: r6(r.ledger.inTransit),
      byReason: Object.fromEntries(Object.entries(r.ledger.byReason).map(([k, v]) => [k, r6(v)])),
    },
    roundGrid: nonzero(r.roundGrid),
    germinations: r.germinations.map((g) => ({ cellId: g.cellId, side: g.side, count: r6(g.count) })),
    germinationByBornRound: groupByBornRound(r),
    cohorts: r.cohorts.map((c) => ({ cellId: c.cellId, side: c.side, count: r6(c.count), age: c.age, bornRound: c.bornRound })),
    transit: r.transit.map((t) => ({ channelId: t.channelId, fromSide: t.fromSide, count: r6(t.count), target: t.target })),
    sideTotals: Object.fromEntries(
      Object.entries(r.sideTotals).map(([side, s]) => [side, Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'side').map(([k, v]) => [k, r6(v)]))])
    ),
  };
}

function groupByBornRound(r) {
  const byRound = {};
  for (const g of r.germinations) {
    const key = String(Number(g.cohortId.split('-r')[1].split('-')[0]));
    byRound[key] = (byRound[key] ?? 0) + g.count;
  }
  return Object.fromEntries(Object.entries(byRound).map(([k, v]) => [k, r6(v)]));
}

const SCENARIOS = [
  {
    rel: 'tide-channel-dormancy.json',
    crossConfigs: [
      { label: 'open', angleDeg: 0, radius: 1.2, channels: { CH1: true } },
      { label: 'closed', angleDeg: 0, radius: 1.2, channels: { CH1: false } },
    ],
  },
  {
    rel: 'wind-reversal-around-seeding.json',
    crossConfigs: [
      { label: 'angleBefore', angleDeg: 0, radius: 1.0, channels: { CH1: true } },
      { label: 'angleAfter', angleDeg: 180, radius: 1.0, channels: { CH1: true } },
      { label: 'closed', angleDeg: 0, radius: 1.0, channels: { CH1: false } },
    ],
    // 固定风序列 [0°,180°,180°] + 自带种子 440022：逐轮越界数与一次反向扩散。
    fixedWindSequence: { angles: [0, 180, 180], seed: 440022, reverseRound: 2, reverseAngle: 180 },
  },
  {
    rel: 'reversible-wind-field.json',
    crossConfigs: [
      { label: 'angleBefore', angleDeg: 0, radius: 1.2, channels: { CH1: true, CH2: true } },
      { label: 'angleAfter', angleDeg: 180, radius: 1.2, channels: { CH1: true, CH2: true } },
    ],
  },
];

await mkdir(OUT_DIR, { recursive: true });
for (const entry of SCENARIOS) {
  const sc = await loadScenarioByRel(entry.rel);
  const { state, records } = handRun(sc, sc.demoScript);
  const grid = buildHandGrid(sc);
  const source = grid.sources[0];
  const crossBoundary = {};
  for (const cfg of entry.crossConfigs) {
    const p = handCrossBoundaryProbabilities(grid, source, cfg);
    crossBoundary[cfg.label] = {
      config: cfg,
      transit: r6(p.transit),
      dividerBlocked: r6(p.dividerBlocked),
      otherLoss: Object.fromEntries(Object.entries(p.otherLoss).map(([k, v]) => [k, r6(v)])),
      landed: r6(p.landed),
      total: r6(p.total),
    };
  }

  let fixedWindSequence = null;
  if (entry.fixedWindSequence) {
    const spec = entry.fixedWindSequence;
    const fwScript = {
      seed: spec.seed,
      steps: spec.angles.map((angleDeg, i) => ({
        name: `FW${i + 1}`,
        patch: { method: 'individual', angleDeg, radius: sc.defaults.radius, channels: { CH1: true } },
      })),
    };
    const fw = handRun(sc, fwScript);
    // ledger.byReason 是累计值：逐轮增量用相邻累计差还原。
    let prevOob = 0;
    let prevBlocked = 0;
    const perRound = fw.records.map((r) => {
      const oobCum = r.ledger.byReason['out-of-bounds'] ?? 0;
      const blockedCum = r.ledger.byReason['divider-blocked'] ?? 0;
      const row = {
        round: r.round,
        angleDeg: r.input.angleDeg,
        outOfBoundsCumulative: r6(oobCum),
        outOfBoundsDelta: r6(oobCum - prevOob),
        dividerBlockedCumulative: r6(blockedCum),
        dividerBlockedDelta: r6(blockedCum - prevBlocked),
        lost: r6(r.ledger.lost),
        inTransit: r6(r.ledger.inTransit),
        deliveredTransit: r6(r.deliveredTransit),
        roundGrid: nonzero(r.roundGrid),
      };
      prevOob = oobCum;
      prevBlocked = blockedCum;
      return row;
    });
    fixedWindSequence = {
      angles: spec.angles,
      seed: spec.seed,
      reverseRound: spec.reverseRound,
      reverseAngle: spec.reverseAngle,
      perRound,
      totalOutOfBounds: r6(fw.state.lostByReason['out-of-bounds'] ?? 0),
    };
  }

  const doc = {
    meta: {
      id: sc.id,
      inputFile: entry.rel,
      source: '仅由 test/support/hand-model.js 手算模型生成；生产引擎不参与',
      note: '落点统计格为逐格沉降量；ledger 为累计值；概率为单个种源整轮终态权重。',
      rounding: '保留 6 位小数',
    },
    seed: sc.demoScript.seed,
    sourceId: source.id,
    crossBoundary,
    fixedWindSequence,
    rounds: records.map(summaryRound),
    final: {
      totals: { produced: r6(state.totals.produced), settled: r6(state.totals.settled), emerged: r6(state.totals.emerged), lost: r6(state.totals.lost) },
      dormant: r6(state.cohorts.reduce((s, c) => s + c.count, 0)),
      inTransit: r6(state.transit.reduce((s, t) => s + t.count, 0)),
      lostByReason: Object.fromEntries(Object.entries(state.lostByReason).map(([k, v]) => [k, r6(v)])),
    },
  };
  const outPath = path.join(OUT_DIR, `${sc.id}.json`);
  await writeFile(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log(`[known-values] ${sc.id}: ${records.length} 轮, 跨界桶 ${Object.keys(crossBoundary).join('/')} -> ${path.relative(ROOT, outPath)}`);
}
