import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyEdgeProbabilities } from '../src/core/verify.js';
import { loadScenario, loadReference, preserveOnFailure } from './helpers.js';

test('按边缘格概率验证：4 万次个体抽样与核概率一致，未凭空丢种', async () => {
  const sc = await loadScenario('reversible-wind-field.json');
  const report = await preserveOnFailure('edge-probability-canonical', async () => {
    const r = verifyEdgeProbabilities(sc, { samples: 40000, tolerance: 0.02 });
    assert.ok(r.pass, `边缘概率超差: ${JSON.stringify(r.edgeRows.filter((x) => x.diff > 0.02))}`);
    assert.ok(r.maxEdgeDiff < 0.02, `最大边缘偏差 ${r.maxEdgeDiff}`);
    // 所有终态概率（边缘格 + 流失桶 + 通道）合计为 1
    const sum = r.buckets.reduce((s, b) => s + b.predicted, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `终态概率和 ${sum}`);
    return r;
  });
  // 与工程内参考数值锁定（同种子同实现；参考文件保留 6 位小数）
  const ref = await loadReference();
  const refEdge = ref.scenarios['reversible-wind-field'].edgeProbabilityCheck;
  assert.equal(report.samples, refEdge.samples);
  assert.ok(Math.abs(report.maxEdgeDiff - refEdge.maxEdgeDiff) < 1e-6,
    `maxEdgeDiff ${report.maxEdgeDiff} vs 参考 ${refEdge.maxEdgeDiff}`);
  for (const row of report.edgeRows) {
    const refRow = refEdge.edgeRows.find((r) => r.cellId === row.cellId);
    assert.ok(refRow, `参考值缺少边缘格 ${row.cellId}`);
    assert.ok(Math.abs(row.predicted - refRow.predicted) < 1e-6);
    assert.ok(Math.abs(row.observed - refRow.observed) < 1e-6);
  }
});

test('专用小网格上的边缘格概率：零半径时仅源格有概率', async () => {
  const sc = await loadScenario('radius-zero-edge-cells.json');
  const r = verifyEdgeProbabilities(sc, {
    samples: 8000,
    radius: 0,
    angleDeg: 0,
    edgeCellsOpen: false,
    tolerance: 0.005,
  });
  const sourceRow = r.edgeRows.find((x) => x.cellId === '2,1');
  // 源格不是外缘格，所以 edgeRows 中没有它；改为检查所有边缘格预测概率为 0
  assert.ok(r.edgeRows.every((x) => x.predicted === 0), '零半径不应有边缘格概率');
  assert.ok(r.buckets.some((b) => b.key === 'cell:2,1' && Math.abs(b.predicted - 1) < 1e-12));
  assert.equal(sourceRow, undefined);
});
