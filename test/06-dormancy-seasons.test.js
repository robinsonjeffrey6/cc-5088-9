import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, step } from '../src/core/sim.js';
import { effectiveHabitat } from '../src/core/grid.js';
import { loadScenario, preserveOnFailure, approxEqual } from './helpers.js';

test('休眠池分开存储年龄与发芽条件：旱季休眠、增龄、湿季解除', async () => {
  const sc = await loadScenario('radius-zero-edge-cells.json');
  let state, r1, r2, r3;
  await preserveOnFailure('dormancy-season-cycle', async () => {
    state = createState(sc, { seed: 3301 });

    // R1 干季 + 半径 0：100 粒全部留在源格并进入休眠
    r1 = step(state, sc, { method: 'allocation', radius: 0, angleDeg: 0, edgeCellsOpen: false });
    assert.equal(r1.ledger.dormant, 100);
    assert.equal(r1.ledger.emerged, 0);
    const c1 = state.cohorts.find((c) => c.bornRound === 1);
    assert.ok(c1, 'R1 应产生休眠队列');
    assert.equal(c1.age, 0);
    assert.equal(c1.minAge, 0);
    assert.ok(c1.germ && typeof c1.germ.moistureMin === 'number', '队列必须单独保存发芽条件');
    assert.equal(c1.lastCheck.germReady, false);
    assert.ok(c1.lastCheck.reasons.join('').includes('湿度'));

    // R2 仍干季：R1 队列增龄到 1 且仍不发芽；R2 新沉降队列年龄 0
    r2 = step(state, sc, { radius: 1.6, angleDeg: 45, edgeCellsOpen: true });
    const old = state.cohorts.find((c) => c.bornRound === 1);
    const young = state.cohorts.find((c) => c.bornRound === 2);
    assert.ok(old && old.age === 1, 'R1 队列经过 R2 应年龄 +1');
    assert.ok(old.lastCheck.seasonIndex === 1 && old.lastCheck.germReady === false);
    assert.ok(young && young.age === 0);
    assert.equal(r2.germinations.length, 0);

    // R3 春雨：所有队列条件满足，全部出苗
    r3 = step(state, sc, { radius: 1.6, edgeCellsOpen: true });
    assert.ok(r3.germinations.length > 0);
    assert.equal(state.cohorts.length, 0, '发芽后队列应移出休眠池');
    assert.equal(r3.ledger.dormant, 0);
    assert.ok(r3.ledger.emerged > 0);
    assert.ok(r3.ledger.ok);

    // 栖地条件按地块修饰生效：主场景 (4,3) 湿度系数 0.35
    const main = await loadScenario('reversible-wind-field.json');
    const cell = main.grid ? null : null;
    const grid = (await import('../src/core/grid.js')).buildGrid(main);
    const wetSeason = main.seasons[1]; // 伏旱 moisture 0.18
    const hab = effectiveHabitat(main, grid.cells.get('4,3'), { ...wetSeason, index: 1 });
    assert.ok(approxEqual(hab.moisture, 0.063, 1e-9), `低洼水蚀边实际湿度 ${hab.moisture}`);
    assert.equal(hab.germReady, false);
  }, () => ({ state, records: [r1, r2, r3] }));
});

test('最小年龄门槛：minAgeSeasons=1 时当季满足条件也须等一季', async () => {
  const sc = {
    id: 'min-age',
    seed: 1,
    sourceProduction: 10,
    defaults: { method: 'allocation', angleDeg: 0, radius: 0 },
    dormancy: { minAgeSeasons: 1 },
    grid: { cols: 3, rows: 1, splitX: null, layout: ['S..'], channels: [] },
    seasons: [
      { name: '湿', moisture: 0.9, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } },
      { name: '湿2', moisture: 0.9, tempC: 15, germination: { moistureMin: 0.4, tempMin: 5, tempMax: 28 } },
    ],
  };
  let state, r1, r2, r3;
  await preserveOnFailure('dormancy-min-age', async () => {
    state = createState(sc);
    r1 = step(state, sc, {});
    assert.equal(r1.ledger.emerged, 0, '年龄 0 < 要求 1，即使当季条件满足也不休眠解除');
    assert.equal(r1.ledger.dormant, 10);
    const cR1 = state.cohorts.find((c) => c.bornRound === 1);
    assert.ok(cR1 && cR1.count === 10 && cR1.age === 0 && cR1.minAge === 1);
    assert.equal(cR1.lastCheck.germReady, true, '当季栖地条件本身满足，缺的只是年龄');

    r2 = step(state, sc, {});
    // R1 队列经过一季增龄到 1，条件仍满足 → 该队列 10 粒全部出苗
    assert.equal(r2.ledger.emerged, 10, 'R1 队列增龄到 1 后应出苗 10');
    assert.equal(r2.germinations.length, 1);
    assert.equal(r2.germinations[0].cohortId, cR1.id);
    assert.equal(r2.germinations[0].count, 10);
    // 但 R2 当轮新产出的 10 粒形成年龄 0 的新队列，仍须再等一季
    assert.equal(r2.ledger.dormant, 10, 'R2 新沉降队列年龄 0，不能当季解除');
    const cR2 = state.cohorts.find((c) => c.bornRound === 2);
    assert.ok(cR2 && cR2.count === 10 && cR2.age === 0 && cR2.minAge === 1);
    assert.ok(r2.ledger.ok);

    r3 = step(state, sc, {}); // 季节循环回湿季，条件仍满足
    assert.equal(r3.ledger.emerged, 20, 'R2 队列增龄到 1 后出苗，累计 20');
    assert.equal(r3.germinations[0].cohortId, cR2.id);
    assert.equal(r3.germinations[0].count, 10);
    assert.equal(r3.ledger.dormant, 10, 'R3 新产队列继续等待');
    assert.ok(r3.ledger.ok);
  }, () => ({ state, records: [r1, r2, r3] }));
});
