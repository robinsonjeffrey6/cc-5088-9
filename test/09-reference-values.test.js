import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript } from '../src/core/sim.js';
import { projectRun } from '../src/core/reference.js';
import { loadScenario, loadReference, preserveOnFailure } from './helpers.js';

test('工程内参考数值可由固定种子脚本逐格复现（全部场景 + 分摊办法 + 边缘校验）', async () => {
  const ref = await loadReference();
  for (const [id, entry] of Object.entries(ref.scenarios)) {
    await preserveOnFailure(`reference-lock-${id}`, async () => {
      const sc = await loadScenario(entry.inputFile);
      const { state, records } = runScript(sc, sc.demoScript);
      const projected = projectRun(sc, state, records);
      assert.deepEqual(projected, entry.individual, `${id} 个体采样参考值不一致（如需更新请运行 npm run reference）`);

      if (entry.allocation) {
        const allocScript = {
          seed: sc.demoScript.seed,
          steps: sc.demoScript.steps.map((s) => ({ name: s.name, patch: { ...s.patch, method: 'allocation' } })),
        };
        const alloc = runScript(sc, allocScript);
        const projectedAlloc = projectRun(sc, alloc.state, alloc.records);
        assert.deepEqual(projectedAlloc, entry.allocation, `${id} 守恒分摊参考值不一致`);
      }
    });
  }

  const edge = ref.scenarios['reversible-wind-field'].edgeProbabilityCheck;
  assert.equal(edge.pass, true);
  assert.ok(edge.maxEdgeDiff <= edge.tolerance);
});
