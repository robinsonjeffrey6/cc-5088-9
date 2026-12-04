import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  kernelOffsetWeights,
  planSource,
  routeOffset,
  LOSS_REASON,
} from '../src/core/kernel.js';
import { buildGrid } from '../src/core/grid.js';
import { reversalWeightCheck } from '../src/core/attribution.js';
import { createRng, roundRng } from '../src/core/rng.js';
import { loadScenario, preserveOnFailure } from './helpers.js';

test('零半径核退化为源格单点，权重为 1', async () => {
  await preserveOnFailure('kernel-zero-radius', async () => {
    const sc = await loadScenario('radius-zero-edge-cells.json');
    const grid = buildGrid(sc);
    const src = grid.cells.get('2,1');
    const offsets = kernelOffsetWeights(37, 0);
    assert.deepEqual(offsets, [{ dx: 0, dy: 0, w: 1 }]);
    const plan = planSource(grid, src, { angleDeg: 37, radius: 0, channels: {} });
    assert.equal(plan.terminals.length, 1);
    assert.equal(plan.terminals[0].kind, 'cell');
    assert.equal(plan.terminals[0].cellId, '2,1');
    assert.equal(plan.terminals[0].weight, 1);
  });
});

test('核权重归一且风向反转 180° 后权重图严格中心对称', async () => {
  await preserveOnFailure('kernel-reversal-symmetry', async () => {
    const sc = await loadScenario('reversible-wind-field.json');
    const grid = buildGrid(sc);
    for (const radius of [0.4, 1.2, 2.5]) {
      for (const angle of [0, 35, 90, 210]) {
        const w = kernelOffsetWeights(angle, radius);
        const sum = w.reduce((s, o) => s + o.w, 0);
        assert.ok(Math.abs(sum - 1) < 1e-12, `权重和应为 1，实际 ${sum}`);
        assert.ok(w.every((o) => o.w >= 0 && o.w <= 1));
        const check = reversalWeightCheck(sc, grid.sourceCells[0], angle, radius);
        assert.ok(check.symmetric, `angle=${angle} R=${radius} 反转不对称 maxErr=${check.maxErr}`);
      }
    }
  });
});

test('固定种子的随机流可复现', () => {
  const a = roundRng('scene', 42, 1);
  const b = roundRng('scene', 42, 1);
  const seqA = Array.from({ length: 50 }, () => a.next());
  const seqB = Array.from({ length: 50 }, () => b.next());
  assert.deepEqual(seqA, seqB);
  const r1 = createRng(1);
  const r2 = createRng(1);
  const weights = [0.1, 0.6, 0.3];
  const picksA = Array.from({ length: 200 }, () => r1.categorical(weights));
  const picksB = Array.from({ length: 200 }, () => r2.categorical(weights));
  assert.deepEqual(picksA, picksB);
});

test('路由不存在反射/回吹分支：直撞水界只给流失终态', async () => {
  await preserveOnFailure('route-no-reflection', async () => {
    const sc = await loadScenario('impermeable-boundary-no-bounce.json');
    const grid = buildGrid(sc);
    const src = grid.cells.get('3,1');
    // 正南偏移一格 -> (3,2) 水面
    const hitWater = routeOffset(grid, src, 0, 1, {}, false);
    assert.equal(hitWater.kind, 'loss');
    assert.equal(hitWater.reason, LOSS_REASON.IMPERMEABLE);
    assert.equal(hitWater.cellId, '3,2');
    // 正南两格 -> 越过外缘
    const out = routeOffset(grid, src, 0, 2, {}, false);
    assert.equal(out.kind, 'loss');
    assert.equal(out.reason, LOSS_REASON.OUT_OF_BOUNDS);
    // 所有支撑偏移的路由终态坐标都等于位移目标，绝不出现镜像坐标
    const offsets = kernelOffsetWeights(90, 0.9);
    for (const o of offsets) {
      const r = routeOffset(grid, src, o.dx, o.dy, {}, false);
      if (r.kind === 'cell') {
        const cell = grid.cells.get(r.cellId);
        assert.equal(cell.x, src.x + o.dx);
        assert.equal(cell.y, src.y + o.dy);
      } else if (r.kind === 'loss' && r.cellId) {
        const cell = grid.cells.get(r.cellId);
        assert.equal(cell.x, src.x + o.dx);
        assert.equal(cell.y, src.y + o.dy);
      }
    }
  });
});

test('无通道时分界穿越一律拦截，开放通道时进入 transit', async () => {
  await preserveOnFailure('route-channel-gate', async () => {
    const sc = await loadScenario('channel-transit-two-sides.json');
    const grid = buildGrid(sc);
    const src = grid.cells.get('1,1');
    // 向东偏移 2 格：目标 (3,1) 正是 CH1 的 B 侧口，线段在 x=3 处 y=1 穿过 CH1 行
    const closed = routeOffset(grid, src, 2, 0, { CH1: false }, false);
    assert.equal(closed.kind, 'loss');
    assert.equal(closed.reason, LOSS_REASON.DIVIDER_BLOCKED);
    const open = routeOffset(grid, src, 2, 0, { CH1: true }, false);
    assert.equal(open.kind, 'transit');
    assert.equal(open.channelId, 'CH1');
  });
});
