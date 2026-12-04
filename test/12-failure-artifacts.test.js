import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { preserveOnFailure, RESULTS_DIR } from './helpers.js';

test('失败保留局部结果机制：检查失败时在 test-results 写入 failure.json 与 local-results.json', async () => {
  const name = 'artifact-selfcheck';
  const dir = path.join(RESULTS_DIR, name);
  await assert.rejects(
    preserveOnFailure(name, async () => {
      throw new Error('intentional failure for artifact pipeline self-check');
    }, () => ({ extra: { probe: 42, note: '这是一次故意失败，用于验证复核工件落盘' } })),
    /intentional failure/
  );
  const runs = await readdir(dir);
  assert.ok(runs.length >= 1, '应创建时间戳目录');
  const latest = runs.sort().at(-1);
  const files = await readdir(path.join(dir, latest));
  assert.ok(files.includes('failure.json'));
  assert.ok(files.includes('local-results.json'));
  assert.ok(files.includes('report.txt'));
  const failure = JSON.parse(await readFile(path.join(dir, latest, 'failure.json'), 'utf8'));
  assert.equal(failure.error.message, 'intentional failure for artifact pipeline self-check');
  const local = JSON.parse(await readFile(path.join(dir, latest, 'local-results.json'), 'utf8'));
  assert.equal(local.probe, 42);
});
