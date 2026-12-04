// 测试共用工具：
//  - loadScenario / loadReference：读取工程内场景与参考数值；
//  - independentlyRecomputeStats：不经过引擎 statsGrid，直接从事件流独立重算落点统计格；
//  - preserveOnFailure：断言失败时把当时状态/记录/上下文写到 test-results/<name>/<time>/ 供复核。

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { loadScenarioByRel } from '../src/node/scenario-store.js';
import { buildGrid } from '../src/core/grid.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RESULTS_DIR = path.join(ROOT, 'test-results');

export async function loadScenario(rel = 'reversible-wind-field.json') {
  return loadScenarioByRel(rel);
}

export async function loadReference() {
  const raw = await readFile(path.join(ROOT, 'scenarios', 'reference-values.json'), 'utf8');
  return JSON.parse(raw);
}

export function gridOf(scenario) {
  return buildGrid(scenario);
}

// 独立核算：只信事件流，逐格汇总沉降，再与引擎 cellLedger / statsGrid 对照。
export function independentlyRecomputeStats(state) {
  const landedByCell = new Map();
  const amountByRoundCell = new Map();
  for (const ev of state.landings) {
    landedByCell.set(ev.cellId, (landedByCell.get(ev.cellId) ?? 0) + ev.amount);
    const k = `${ev.round}:${ev.cellId}`;
    amountByRoundCell.set(k, (amountByRoundCell.get(k) ?? 0) + ev.amount);
  }
  const lossByReason = new Map();
  for (const ev of state.losses) {
    lossByReason.set(ev.reason, (lossByReason.get(ev.reason) ?? 0) + ev.amount);
  }
  return { landedByCell, amountByRoundCell, lossByReason };
}

export function assertStatsGridMatchesEvents(state, grid, label = '') {
  const recomputed = independentlyRecomputeStats(state);
  for (const cell of grid.cellList) {
    const ledger = state.cellLedger[cell.id] ?? { landed: 0, emerged: 0 };
    const fromEvents = recomputed.landedByCell.get(cell.id) ?? 0;
    assert.ok(
      Math.abs(ledger.landed - fromEvents) <= 1e-7 * Math.max(1, ledger.landed),
      `${label} 格 ${cell.id} 台账落点 ${ledger.landed} 与事件流重算 ${fromEvents} 不一致`
    );
  }
  return recomputed;
}

function sanitize(name) {
  return String(name).replace(/[^a-zA-Z0-9一-龥._-]+/g, '_').slice(0, 80);
}

// 包装一个验收检查：失败时保留局部结果（状态、记录、上下文、错误栈）到 test-results。
// context 可以是对象，也可以是返回上下文的工厂函数（便于捕获测试内部的 state）。
export async function preserveOnFailure(name, fn, context = {}) {
  try {
    return await fn();
  } catch (err) {
    const ctx = typeof context === 'function' ? await context(err) : context;
    const dir = path.join(RESULTS_DIR, sanitize(name), new Date().toISOString().replace(/[:.]/g, '-'));
    await mkdir(dir, { recursive: true });
    const artifact = {
      name,
      at: new Date().toISOString(),
      error: { name: err?.name, message: err?.message, stack: err?.stack },
      context: safeJson(ctx),
    };
    await writeFile(path.join(dir, 'failure.json'), JSON.stringify(artifact, null, 2));
    if (ctx.state) {
      await writeFile(path.join(dir, 'state.json'), JSON.stringify(ctx.state, replacer, 2));
    }
    if (ctx.records) {
      await writeFile(path.join(dir, 'records.json'), JSON.stringify(ctx.records, replacer, 2));
    }
    if (ctx.extra) {
      await writeFile(path.join(dir, 'local-results.json'), JSON.stringify(ctx.extra, replacer, 2));
    }
    await writeFile(
      path.join(dir, 'report.txt'),
      [
        `验收项: ${name}`,
        `时间: ${artifact.at}`,
        '',
        '错误:',
        err?.stack ?? String(err),
        '',
        '已保留: failure.json / state.json / records.json / local-results.json',
      ].join('\n')
    );
    console.error(`[failure-artifacts] ${name} 失败，局部结果已保留: ${dir}`);
    throw err;
  }
}

function safeJson(obj) {
  try {
    return JSON.parse(JSON.stringify(obj, replacer));
  } catch {
    return { note: 'context 不可序列化' };
  }
}

function replacer(_key, value) {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
}

export function approxEqual(a, b, tol = 1e-6) {
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
}

// 深合并场景：用于把“操作次序/最小复现”叠加到基础场景上，得到可运行的小场景。
// 数组（layout / seasons / channels / demoScript 等）整体替换，普通对象逐键合并。
function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

export function mergeScenario(base, overrides = {}) {
  const merge = (a, b) => {
    if (!isPlainObject(b)) return b;
    const out = isPlainObject(a) ? { ...a } : {};
    for (const [k, v] of Object.entries(b)) out[k] = isPlainObject(v) ? merge(a?.[k], v) : v;
    return out;
  };
  return merge(structuredClone(base), overrides);
}

// 读取手算模型生成的已知真值（scenarios/known-values/<id>.json）。
export async function loadKnownValues(id) {
  const raw = await readFile(path.join(ROOT, 'scenarios', 'known-values', `${id}.json`), 'utf8');
  return JSON.parse(raw);
}

// 读取最小复现输入（scenarios/repro/<file>）。
export async function loadRepro(file) {
  const raw = await readFile(path.join(ROOT, 'scenarios', 'repro', file), 'utf8');
  return JSON.parse(raw);
}
