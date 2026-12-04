#!/usr/bin/env node
// 生成 scenarios/reference-values.json：
// 对每个内置场景按其 demoScript 跑固定种子脚本，输出逐季落点统计格、两侧台账与最终休眠/在途；
// 对主场景额外生成“守恒分摊”办法的参考运行与边缘格概率校验报告。
// 用法：node scripts/generate-reference.mjs

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadScenarioByRel, SCENARIOS_DIR } from '../src/node/scenario-store.js';
import { runScript } from '../src/core/sim.js';
import { projectRun } from '../src/core/reference.js';
import { verifyEdgeProbabilities } from '../src/core/verify.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.join(SCENARIOS_DIR, 'reference-values.json');

const scenarioFiles = [
  'reversible-wind-field.json',
  'channel-transit-two-sides.json',
  'impermeable-boundary-no-bounce.json',
  'radius-zero-edge-cells.json',
  'editable/reversible-wind-field.editable.json',
  'tide-channel-dormancy.json',
  'wind-reversal-around-seeding.json',
];

const reference = {
  meta: {
    generatedBy: 'scripts/generate-reference.mjs',
    engine: 'seed-dispersal-level/core@1',
    note: '所有参考数值由固定种子与场景 demoScript 确定性生成；测试复测时按同一投影逐格比对。',
    projection: 'src/core/reference.js projectRun，数值保留 6 位小数',
  },
  scenarios: {},
};

for (const rel of scenarioFiles) {
  const scenario = await loadScenarioByRel(rel);
  const script = scenario.demoScript ?? { seed: scenario.seed, steps: [] };
  const { state, records } = runScript(scenario, script);
  reference.scenarios[scenario.id] = {
    inputFile: rel,
    individual: projectRun(scenario, state, records),
  };

  if (scenario.id === 'reversible-wind-field') {
    const allocationScript = {
      seed: script.seed,
      steps: script.steps.map((s) => ({ name: s.name, patch: { ...s.patch, method: 'allocation' } })),
    };
    const alloc = runScript(scenario, allocationScript);
    reference.scenarios[scenario.id].allocation = projectRun(scenario, alloc.state, alloc.records);

    const edge = verifyEdgeProbabilities(scenario, { samples: 40000, tolerance: 0.02 });
    reference.scenarios[scenario.id].edgeProbabilityCheck = {
      samples: edge.samples,
      seed: edge.seed,
      tolerance: edge.tolerance,
      maxEdgeDiff: Math.round(edge.maxEdgeDiff * 1e6) / 1e6,
      pass: edge.pass,
      edgeRows: edge.edgeRows.map((r) => ({
        cellId: r.cellId,
        x: r.x,
        y: r.y,
        predicted: r6(r.predicted),
        observed: r6(r.observed),
        diff: r6(r.diff),
      })),
    };
  }
  console.log(`[reference] ${scenario.id}: ${records.length} 轮, 最终台账`, records.at(-1).ledger);
}

await writeFile(outPath, JSON.stringify(reference, null, 2) + '\n', 'utf8');
console.log(`[reference] 写入 ${outPath}`);

function r6(v) {
  return Math.round(v * 1e6) / 1e6;
}
