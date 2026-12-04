// Node 侧场景存取：扫描 scenarios/ 与 scenarios/editable/，保存用户另存的可编辑副本。
// 浏览器端通过 /api/scenarios 与 /scenarios/ 静态路径访问同样的 JSON。

import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(here, '..', '..');
export const SCENARIOS_DIR = path.join(PROJECT_ROOT, 'scenarios');
export const EDITABLE_DIR = path.join(SCENARIOS_DIR, 'editable');
export const REPRO_DIR = path.join(SCENARIOS_DIR, 'repro');

function slugify(name) {
  const base = String(name ?? 'editable-copy')
    .toLowerCase()
    .replace(/[^a-z0-9一-龥]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'editable-copy';
  return base;
}

export async function listScenarioFiles() {
  const out = [];
  const top = (await readdir(SCENARIOS_DIR).catch(() => []))
    .filter((f) => f.endsWith('.json'))
    .sort();
  for (const file of top) {
    out.push({ file, relPath: `scenarios/${file}`, editable: false });
  }
  if (existsSync(EDITABLE_DIR)) {
    const eds = (await readdir(EDITABLE_DIR)).filter((f) => f.endsWith('.json')).sort();
    for (const file of eds) {
      out.push({ file: `editable/${file}`, relPath: `scenarios/editable/${file}`, editable: true });
    }
  }
  if (existsSync(REPRO_DIR)) {
    const reps = (await readdir(REPRO_DIR)).filter((f) => f.endsWith('.json')).sort();
    for (const file of reps) {
      out.push({ file: `repro/${file}`, relPath: `scenarios/repro/${file}`, editable: false, repro: true });
    }
  }
  return out;
}

export async function loadScenarioByRel(relPath) {
  // 防路径穿越：只允许 scenarios 目录内的 .json
  const resolved = path.resolve(SCENARIOS_DIR, relPath);
  if (!resolved.startsWith(SCENARIOS_DIR + path.sep) || !resolved.endsWith('.json')) {
    throw new Error(`非法场景路径: ${relPath}`);
  }
  const raw = await readFile(resolved, 'utf8');
  return JSON.parse(raw);
}

export async function listScenarios() {
  const files = await listScenarioFiles();
  const metas = [];
  for (const f of files) {
    try {
      const sc = await loadScenarioByRel(f.relPath.replace(/^scenarios\//, ''));
      metas.push({
        id: sc.id,
        title: sc.title,
        subtitle: sc.subtitle ?? '',
        file: f.file,
        relPath: f.relPath,
        editable: f.editable || sc.editable === true,
        repro: f.repro === true,
        copyOf: sc.copyOf ?? null,
        seed: sc.seed ?? null,
        rounds: sc.demoScript?.steps?.length ?? 0,
      });
    } catch (err) {
      metas.push({ file: f.file, relPath: f.relPath, error: String(err.message ?? err) });
    }
  }
  return metas;
}

export async function saveEditableCopy({ id, title, scenario }) {
  await mkdir(EDITABLE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const baseId = slugify(id || scenario?.id || 'editable-copy');
  const fileName = `${baseId}.${stamp}.copy.json`;
  const payload = {
    ...scenario,
    id: scenario?.id ?? baseId,
    title: title || scenario?.title || baseId,
    editable: true,
    copyOf: scenario?.copyOf ?? scenario?.id ?? null,
    savedAt: new Date().toISOString(),
  };
  const filePath = path.join(EDITABLE_DIR, fileName);
  await writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { ok: true, fileName, relPath: `scenarios/editable/${fileName}`, scenarioId: payload.id, filePath };
}
