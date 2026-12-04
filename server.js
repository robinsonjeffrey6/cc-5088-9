// 零依赖本地服务器：托管生态关卡视图、核心模块与场景 JSON，并提供可编辑副本保存 API。
// 启动：npm start  ->  http://localhost:8123/

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listScenarios,
  saveEditableCopy,
  SCENARIOS_DIR,
  PROJECT_ROOT,
} from './src/node/scenario-store.js';

const WEB_DIR = path.join(PROJECT_ROOT, 'src', 'web');
const CORE_DIR = path.join(PROJECT_ROOT, 'src', 'core');
const NODE_DIR = path.join(PROJECT_ROOT, 'src', 'node');
const ALLOWED_ROOTS = [WEB_DIR, CORE_DIR, NODE_DIR, SCENARIOS_DIR];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function resolveStatic(p) {
  let filePath;
  if (p === '/' || p === '/index.html') filePath = path.join(WEB_DIR, 'index.html');
  else if (p.startsWith('/web/')) filePath = path.join(WEB_DIR, p.slice('/web/'.length));
  else if (p.startsWith('/core/')) filePath = path.join(CORE_DIR, p.slice('/core/'.length));
  else if (p.startsWith('/node/')) filePath = path.join(NODE_DIR, p.slice('/node/'.length));
  else if (p.startsWith('/scenarios/')) filePath = path.join(SCENARIOS_DIR, p.slice('/scenarios/'.length));
  else return null;
  const resolved = path.resolve(filePath);
  const allowed = ALLOWED_ROOTS.some((root) => resolved === root || resolved.startsWith(root + path.sep));
  return allowed ? resolved : null;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = decodeURIComponent(url.pathname);

      if (p === '/api/health') {
        return sendJson(res, 200, { ok: true, app: 'seed-source-dispersal-level', time: new Date().toISOString() });
      }

      if (p === '/api/scenarios' && req.method === 'GET') {
        return sendJson(res, 200, { scenarios: await listScenarios() });
      }

      if (p === '/api/scenarios/copy' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body?.scenario || typeof body.scenario !== 'object') {
          return sendJson(res, 400, { ok: false, error: '缺少 scenario 对象' });
        }
        const saved = await saveEditableCopy({ id: body.id, title: body.title, scenario: body.scenario });
        return sendJson(res, 201, saved);
      }

      if (p === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      const filePath = resolveStatic(p);
      if (filePath) {
        const data = await readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
        return res.end(data);
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Not found: ${p}`);
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      sendJson(res, 500, { ok: false, error: String(err.message ?? err) });
    }
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const isMain = invokedPath && invokedPath === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT ?? 8123);
  createServer().listen(port, () => {
    console.log(`种源扩散生态关卡视图已启动: http://localhost:${port}/`);
  });
}
