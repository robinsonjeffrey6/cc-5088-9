// 生态关卡视图前端：纯原生 ESM，所有仿真与核算逻辑来自 /core，本文件只负责渲染与交互。

import { createState, step } from '/core/sim.js';
import { buildGrid, effectiveHabitat, directionLabel } from '/core/grid.js';
import { explainRoundChange } from '/core/attribution.js';
import { verifyEdgeProbabilities } from '/core/verify.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const App = {
  scenarioMetas: [],
  scenario: null,
  grid: null,
  sim: null,
  records: [],
  viewIndex: -1,
  selectedCellId: null,
  tab: 'ledger',
  playing: false,
  stopPlay: false,
  edgeReport: null,
  edgeReportKey: null,
  copyTargetMeta: null,
};

const CS = 76; // 每格像素（SVG 单位）

function fmt(v, digits = 1) {
  if (v == null || Number.isNaN(v)) return '0';
  if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
  return Number(v).toFixed(digits);
}

function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${kind === 'error' ? 'error' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.className = 'toast'), 3200);
}

function viewRecord() {
  return App.viewIndex >= 0 ? App.records[App.viewIndex] ?? null : null;
}

/* ---------------- 场景加载 ---------------- */

async function init() {
  bindStaticControls();
  try {
    const res = await fetch('/api/scenarios');
    const data = await res.json();
    App.scenarioMetas = data.scenarios.filter((s) => !s.error);
    const select = $('#scenarioSelect');
    select.innerHTML = '';
    for (const meta of App.scenarioMetas) {
      const opt = document.createElement('option');
      opt.value = meta.relPath;
      opt.textContent = `${meta.title}${meta.editable ? '（可编辑副本）' : ''}${meta.repro ? '（最小复现）' : ''}`;
      select.appendChild(opt);
    }
    const params = new URLSearchParams(location.search);
    const want = params.get('scenario') || 'reversible-wind-field';
    const meta = App.scenarioMetas.find((m) => m.id === want) ?? App.scenarioMetas.find((m) => m.id === 'reversible-wind-field') ?? App.scenarioMetas[0];
    select.value = meta.relPath;
    await loadScenario(meta);
  } catch (err) {
    toast(`初始化失败：${err.message}（请通过 npm start 启动本地服务器）`, 'error');
  }
}

async function loadScenario(meta) {
  const res = await fetch(`/${meta.relPath}`);
  if (!res.ok) throw new Error(`场景文件加载失败 ${meta.relPath}`);
  const scenario = await res.json();
  App.scenario = scenario;
  App.grid = buildGrid(scenario);
  $('#seedInput').value = scenario.seed ?? 20261204;
  resetSim();
  buildChannelControls();
  syncControlsFromConfig(App.sim.config);
  App.selectedCellId = null;
  App.edgeReport = null;
  App.edgeReportKey = null;
  renderAll();
  setTab('ledger');
  // 默认直接打开“风向会反转的种子地”的台账视图
  toast(`已打开场景：${scenario.title}`);
}

function resetSim() {
  const seed = Number($('#seedInput').value) || App.scenario.seed || 1;
  App.sim = createState(App.scenario, { seed });
  App.records = App.sim.history;
  App.viewIndex = -1;
}

function buildChannelControls() {
  const box = $('#channelControls');
  box.innerHTML = '';
  for (const ch of App.grid.channels) {
    const row = document.createElement('div');
    row.className = 'channel-row';
    row.innerHTML = `
      <div>
        <div class="ch-name">${ch.id} · ${ch.label ?? '跨界通道'}（第 ${ch.row + 1} 行）</div>
        <div class="ch-state">分隔 A / B 两侧，关闭后跨界种子滞留途中或被分界拦截</div>
      </div>
      <label class="switch-row" style="margin:0">
        <input type="checkbox" data-channel="${ch.id}" ${ch.open ? 'checked' : ''} aria-label="通道 ${ch.id} 开放"/>
        <span>开放</span>
      </label>`;
    box.appendChild(row);
  }
  if (App.grid.channels.length === 0) {
    box.innerHTML = '<p class="hint">本场景没有内部分界通道。</p>';
  }
  const tide = App.scenario?.tideSchedule;
  if (tide) {
    const note = document.createElement('p');
    note.className = 'hint';
    const parityText = tide.openOnParity === 'odd' ? '奇数潮开通、偶数潮关闭' : '偶数潮开通、奇数潮关闭';
    const tail = tide.note ? ' · ' + String(tide.note).replace(/。+$/, '') : '';
    note.textContent = `潮周期 ${tide.period}：${parityText}${tail}。手动推进时请在“推进一轮落种”前先按当前潮的开合勾选通道。`;
    box.appendChild(note);
  }
  $('#edgeOpenChk').checked = App.scenario.grid?.edgeCellsOpen === true;
}

function syncControlsFromConfig(cfg) {
  $$('#methodSeg button').forEach((b) => b.classList.toggle('active', b.dataset.method === cfg.method));
  updateMethodHint(cfg.method);
  const angle = ((Number(cfg.angleDeg) % 360) + 360) % 360;
  $('#angleRange').value = angle;
  $('#angleValue').textContent = `${Math.round(angle)}°`;
  $('#dirValue').textContent = directionLabel(angle);
  $('#dialArrow').setAttribute('transform', `rotate(${angle + 90} 46 46)`);
  $('#radiusRange').value = cfg.radius;
  $('#radiusValue').textContent = fmt(cfg.radius, 1);
  $('#productionInput').value = cfg.productionOverride ?? '';
  $$('#channelControls input[data-channel]').forEach((cb) => {
    cb.checked = cfg.channels[cb.dataset.channel] !== false;
  });
  $('#edgeOpenChk').checked = cfg.edgeCellsOpen === true;
}

function updateMethodHint(method) {
  $('#methodHint').textContent =
    method === 'individual'
      ? '按个体采样：每粒种子依核权重独立抽样，输出整数粒与随机波动；固定种子可逐位复现，边缘格概率用大样本对照。'
      : '守恒分摊：每个种源按核权重把产量分数分摊到各地块与流失桶，无抽样误差；任意时刻 播散总数=沉降+流失+在途。';
}

function gatherPatch() {
  const method = $('#methodSeg .active')?.dataset.method ?? 'individual';
  const angleDeg = Number($('#angleRange').value);
  const radius = Number($('#radiusRange').value);
  const prodRaw = $('#productionInput').value.trim();
  const productionOverride = prodRaw === '' ? null : Math.max(0, Math.round(Number(prodRaw) || 0));
  const channels = {};
  $$('#channelControls input[data-channel]').forEach((cb) => {
    channels[cb.dataset.channel] = cb.checked;
  });
  return { method, angleDeg, radius, productionOverride, channels, edgeCellsOpen: $('#edgeOpenChk').checked };
}

/* ---------------- 交互绑定 ---------------- */

function bindStaticControls() {
  $('#scenarioSelect').addEventListener('change', async (e) => {
    const meta = App.scenarioMetas.find((m) => m.relPath === e.target.value);
    if (meta) await loadScenario(meta).catch((err) => toast(err.message, 'error'));
  });

  $$('#methodSeg button').forEach((b) =>
    b.addEventListener('click', () => {
      $$('#methodSeg button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      updateMethodHint(b.dataset.method);
    })
  );

  $('#angleRange').addEventListener('input', () => {
    const a = Number($('#angleRange').value);
    $('#angleValue').textContent = `${a}°`;
    $('#dirValue').textContent = directionLabel(a);
    $('#dialArrow').setAttribute('transform', `rotate(${a + 90} 46 46)`);
    renderGrid();
  });
  $$('.preset-row [data-angle]').forEach((b) =>
    b.addEventListener('click', () => {
      $('#angleRange').value = b.dataset.angle;
      $('#angleRange').dispatchEvent(new Event('input'));
    })
  );
  $('#reverseBtn').addEventListener('click', () => {
    const next = (Number($('#angleRange').value) + 180) % 360;
    $('#angleRange').value = next;
    $('#angleRange').dispatchEvent(new Event('input'));
    toast(`风向已反转 180°：现在${directionLabel(next)}，点“推进一轮落种”查看统计格变化`);
  });

  $('#radiusRange').addEventListener('input', () => {
    $('#radiusValue').textContent = fmt(Number($('#radiusRange').value), 1);
    renderGrid();
  });
  $('#zeroRadiusBtn').addEventListener('click', () => {
    $('#radiusRange').value = 0;
    $('#radiusRange').dispatchEvent(new Event('input'));
    toast('播散半径已压到 0：核退化为源格单点');
  });
  $('#resetRadiusBtn').addEventListener('click', () => {
    $('#radiusRange').value = App.scenario.defaults?.radius ?? 1.2;
    $('#radiusRange').dispatchEvent(new Event('input'));
  });

  $('#stepBtn').addEventListener('click', () => doStep());
  $('#resetBtn').addEventListener('click', () => {
    resetSim();
    syncControlsFromConfig(App.sim.config);
    App.viewIndex = -1;
    renderAll();
    toast('本关已重置到第 0 轮');
  });
  $('#playBtn').addEventListener('click', () => playScript());
  $('#backLatestBtn').addEventListener('click', () => {
    App.viewIndex = App.records.length - 1;
    renderAll();
  });

  $('#gridSvg').addEventListener('click', (e) => {
    const g = e.target.closest('.cell-group');
    if (!g) return;
    App.selectedCellId = g.dataset.cell;
    setTab('cell');
    renderAll();
  });

  $$('#tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  $('#runEdgeVerifyBtn').addEventListener('click', () => runEdgeVerify());
  $('#saveCopyBtn').addEventListener('click', openCopyModal);
  $('#copyCancelBtn').addEventListener('click', () => $('#copyModal').classList.add('hidden'));
  $('#copyConfirmBtn').addEventListener('click', saveCopy);
  $('#copyModal').addEventListener('click', (e) => {
    if (e.target.id === 'copyModal') $('#copyModal').classList.add('hidden');
  });
}

function setTab(tab) {
  App.tab = tab;
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.tab === tab));
  if (tab === 'verify' && App.edgeReportKey !== App.scenario.id) runEdgeVerify();
}

async function doStep() {
  if (App.playing) return;
  const patch = gatherPatch();
  const rec = step(App.sim, App.scenario, patch);
  App.viewIndex = App.records.length - 1;
  syncControlsFromConfig(rec.input);
  renderAll();
  const L = rec.ledger;
  if (!L.ok) toast(`守恒核对异常：残差 ${L.residual}，请查看台账`, 'error');
  else toast(`第 ${rec.round} 轮（${rec.seasonName}）完成：沉降 ${fmt(L.settled)}、出苗 ${fmt(L.emerged)}、休眠 ${fmt(L.dormant)}、流失 ${fmt(L.lost)}、在途 ${fmt(L.inTransit)}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function playScript() {
  if (App.playing) {
    App.stopPlay = true;
    return;
  }
  const script = App.scenario.demoScript;
  if (!script?.steps?.length) return toast('该场景没有内置脚本，可手动逐轮推进', 'error');
  resetSim();
  syncControlsFromConfig(App.sim.config);
  App.playing = true;
  App.stopPlay = false;
  $('#playBtn').textContent = '■ 停止播放';
  $('#stepBtn').disabled = true;
  renderAll();
  for (const s of script.steps) {
    if (App.stopPlay) break;
    const rec = step(App.sim, App.scenario, s.patch ?? {});
    App.viewIndex = App.records.length - 1;
    syncControlsFromConfig(rec.input);
    renderAll();
    toast(`脚本 ${rec.round}/${script.steps.length}：${s.name ?? rec.seasonName}`);
    await sleep(1100);
  }
  App.playing = false;
  App.stopPlay = false;
  $('#playBtn').textContent = '▶ 播放场景脚本';
  $('#stepBtn').disabled = false;
  toast('脚本播放结束，可在台账中逐季回看');
}

/* ---------------- 可编辑副本 ---------------- */

function openCopyModal() {
  $('#copyTitleInput').value = `${App.scenario.title} · 编辑副本`;
  $('#copyModal').classList.remove('hidden');
  setTimeout(() => $('#copyTitleInput').focus(), 50);
}

async function saveCopy() {
  const title = $('#copyTitleInput').value.trim() || `${App.scenario.title} 副本`;
  const patch = gatherPatch();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const copy = structuredClone(App.scenario);
  copy.id = `${App.scenario.id}-edit-${stamp.replace(/[^0-9]/g, '')}`;
  copy.title = title;
  copy.editable = true;
  copy.copyOf = App.scenario.id;
  copy.savedAt = new Date().toISOString();
  copy.defaults = { method: patch.method, angleDeg: patch.angleDeg, radius: patch.radius, production: patch.productionOverride };
  try {
    const res = await fetch('/api/scenarios/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: copy.id, title, scenario: copy }),
    });
    const saved = await res.json();
    if (!res.ok || !saved.ok) throw new Error(saved.error || '保存失败');
    $('#copyModal').classList.add('hidden');
    const list = await (await fetch('/api/scenarios')).json();
    App.scenarioMetas = list.scenarios.filter((s) => !s.error);
    const select = $('#scenarioSelect');
    select.innerHTML = '';
    for (const meta of App.scenarioMetas) {
      const opt = document.createElement('option');
      opt.value = meta.relPath;
      opt.textContent = `${meta.title}${meta.editable ? '（可编辑副本）' : ''}${meta.repro ? '（最小复现）' : ''}`;
      select.appendChild(opt);
    }
    select.value = saved.relPath;
    const meta = App.scenarioMetas.find((m) => m.relPath === saved.relPath);
    await loadScenario(meta);
    toast(`已保存可编辑副本到工程：${saved.fileName}`);
  } catch (err) {
    toast(`保存副本失败：${err.message}`, 'error');
  }
}

/* ---------------- SVG 关卡渲染 ---------------- */

function heatColor(alpha) {
  return `rgba(47,125,70,${Math.min(0.72, 0.1 + alpha * 0.62)})`;
}

function renderGrid() {
  const svg = $('#gridSvg');
  if (!App.grid || !App.scenario) return;
  const grid = App.grid;
  const rec = viewRecord();
  const stats = rec?.statsGrid ?? null;
  const deltaMode = $('#layerDelta').checked && App.records.length >= 2 && App.viewIndex === App.records.length - 1;
  const prev = App.records.length >= 2 ? App.records[App.records.length - 2] : null;
  const cur = App.records.at(-1);

  let maxLand = 1e-9;
  let maxAbsDelta = 1e-9;
  for (const cell of grid.cellList) {
    const s = stats?.[cell.id];
    if (s) maxLand = Math.max(maxLand, s.landed);
  }
  if (deltaMode && prev && cur) {
    for (const id of new Set([...Object.keys(prev.roundGrid), ...Object.keys(cur.roundGrid)])) {
      maxAbsDelta = Math.max(maxAbsDelta, Math.abs((cur.roundGrid[id] ?? 0) - (prev.roundGrid[id] ?? 0)));
    }
  }
  const lossByCell = new Map();
  for (const e of App.sim.losses) {
    if (e.cellId) lossByCell.set(e.cellId, (lossByCell.get(e.cellId) ?? 0) + e.amount);
  }

  const W = grid.cols * CS;
  const H = grid.rows * CS;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = `
    <defs>
      <marker id="windHead" markerWidth="10" markerHeight="10" refX="7" refY="3" orient="auto" markerUnits="strokeWidth">
        <path d="M0,0 L7,3 L0,6 Z" fill="#14351f"/>
      </marker>
      <pattern id="hatch" width="8" height="8" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
        <rect width="8" height="8" fill="rgba(120,100,60,0.10)"/>
        <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(90,70,35,0.35)" stroke-width="2"/>
      </pattern>
    </defs>
    <rect x="0" y="0" width="${W}" height="${H}" fill="#e9e4d2"/>
  `;

  const NS = 'http://www.w3.org/2000/svg';
  const add = (tag, attrs = {}, parent = svg) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    parent.appendChild(node);
    return node;
  };

  // 地块
  for (const cell of grid.cellList) {
    const x = cell.x * CS;
    const y = cell.y * CS;
    const g = add('g', { class: `cell-group${App.selectedCellId === cell.id ? ' selected' : ''}`, 'data-cell': cell.id });
    const baseFill =
      cell.terrain === 'water' ? '#5b9bd5'
      : cell.terrain === 'rock' ? '#9aa5b8'
      : cell.source ? '#bcd99a'
      : cell.closed ? '#cdbf9c'
      : '#e3d3a3';
    add('rect', { class: 'cell-rect', x: x + 1.5, y: y + 1.5, width: CS - 3, height: CS - 3, rx: 9, fill: baseFill }, g);
    if (cell.closed) {
      add('rect', { x: x + 1.5, y: y + 1.5, width: CS - 3, height: CS - 3, rx: 9, fill: 'url(#hatch)' }, g);
    }

    const s = stats?.[cell.id];
    // 统计热力 / 差值着色
    if ($('#layerHeat').checked && s && cell.terrain === 'soil') {
      if (deltaMode && prev && cur) {
        const d = (cur.roundGrid[cell.id] ?? 0) - (prev.roundGrid[cell.id] ?? 0);
        if (Math.abs(d) > 1e-9) {
          add('rect', {
            x: x + 1.5, y: y + 1.5, width: CS - 3, height: CS - 3, rx: 9,
            fill: d > 0 ? `rgba(47,125,70,${0.14 + 0.5 * Math.abs(d) / maxAbsDelta})` : `rgba(196,84,80,${0.14 + 0.5 * Math.abs(d) / maxAbsDelta})`,
          }, g);
        }
      } else if (s.landed > 0) {
        add('rect', {
          x: x + 1.5, y: y + 1.5, width: CS - 3, height: CS - 3, rx: 9,
          fill: heatColor(s.landed / maxLand),
        }, g);
      }
    }

    add('text', { class: 'cell-coord', x: x + 7, y: y + 13 }, g).textContent = `${cell.x},${cell.y}`;
    if (cell.source) {
      add('text', { class: 'source-mark', x: x + CS - 9, y: y + 14 }, g).textContent = '种源';
    }

    const landed = s?.landed ?? 0;
    const lossHere = lossByCell.get(cell.id) ?? 0;
    if (cell.terrain !== 'soil') {
      if (lossHere > 0) {
        add('text', { class: 'cell-main', x: x + CS / 2, y: y + CS / 2 + 2, fill: '#7a1f1c' }, g).textContent = fmt(lossHere);
        add('text', { class: 'cell-badge', x: x + CS / 2, y: y + CS - 9, fill: '#7a1f1c' }, g).textContent = '流失';
      } else {
        add('text', { class: 'cell-main', x: x + CS / 2, y: y + CS / 2 + 4, fill: 'rgba(255,255,255,.85)', 'font-size': 20 }, g).textContent = cell.terrain === 'water' ? '水' : '岩';
      }
    } else if (landed > 0) {
      const t = add('text', { class: `cell-main${Math.abs(landed - Math.round(landed)) > 1e-6 ? ' frac' : ''}`, x: x + CS / 2, y: y + CS / 2 + 4 }, g);
      t.textContent = fmt(landed, landed >= 100 ? 0 : 1);
      if ($('#layerDormant').checked) {
        const em = s.emerged ?? 0;
        const dor = s.dormant ?? 0;
        if (em > 0) add('text', { class: 'cell-badge badge-emerge', x: x + CS * 0.32, y: y + CS - 8 }, g).textContent = `苗${fmt(em)}`;
        if (dor > 0) add('text', { class: 'cell-badge badge-dormant', x: x + CS * 0.72, y: y + CS - 8 }, g).textContent = `休${fmt(dor)}`;
      }
    } else if (cell.closed) {
      add('text', { class: 'cell-main', x: x + CS / 2, y: y + CS / 2 + 5, fill: '#6b5d3e', 'font-size': 13 }, g).textContent = '边缘格';
    }

    const title = document.createElementNS(NS, 'title');
    title.textContent = `地块 (${cell.x},${cell.y}) ${cell.terrain}${cell.source ? ' · 种源' : ''}｜累计落点 ${fmt(landed)}｜出苗 ${fmt(s?.emerged ?? 0)}｜休眠 ${fmt(s?.dormant ?? 0)}`;
    g.appendChild(title);
  }

  // 内部分界与通道门
  if (grid.splitX != null) {
    const lx = grid.splitX * CS;
    add('line', { x1: lx, y1: 0, x2: lx, y2: H, stroke: '#5a4a2f', 'stroke-width': 3, 'stroke-dasharray': '12 8', opacity: 0.75 });
    const channelCfg = rec?.input?.channels ?? App.sim.config.channels;
    for (const ch of grid.channels) {
      const cy = ch.row * CS + CS / 2;
      const open = channelCfg[ch.id] !== false;
      const gate = add('g', { transform: `translate(${lx} ${cy})` });
      add('rect', { x: -26, y: -15, width: 52, height: 30, rx: 8, fill: open ? '#2f7d46' : '#c75450', stroke: '#1d2b20', 'stroke-width': 1.5 }, gate);
      add('text', { class: 'gate-label', x: 0, y: 4, fill: '#fff' }, gate).textContent = `${ch.id}·${open ? '开' : '闭'}`;
    }
  }

  // 风向覆盖箭头（反映面板当前输入，而非历史轮次）
  const angle = Number($('#angleRange').value) || 0;
  const cx = W / 2;
  const cy = H / 2;
  const L = Math.min(W, H) * 0.34;
  const arrowG = add('g', { class: 'wind-overlay', transform: `rotate(${angle} ${cx} ${cy})` });
  add('line', { x1: cx - L, y1: cy, x2: cx + L * 0.75, y2: cy, stroke: '#14351f', 'stroke-width': 5, 'stroke-linecap': 'round', 'marker-end': 'url(#windHead)' }, arrowG);
  add('text', { x: cx + L * 0.2, y: cy - 12, 'font-size': 13, 'font-weight': 800, fill: '#14351f', 'text-anchor': 'middle' }, arrowG).textContent = `风向 ${Math.round(((angle % 360) + 360) % 360)}°`;
}

function renderLegend() {
  const delta = $('#layerDelta').checked;
  $('#legend').innerHTML = delta
    ? `<span>上轮→本轮差值</span><span class="legend-delta"></span><span>减 0 增</span>`
    : `<span>落点统计（累计）</span><span class="legend-bar"></span><span>低 → 高</span>`;
  const rec = viewRecord();
  $('#viewBadge').textContent = rec ? `第 ${rec.round} 轮 · ${rec.seasonName}` : '最新一轮';
  $('#backLatestBtn').classList.toggle('hidden', App.viewIndex === App.records.length - 1 || App.records.length === 0);
  $('#seasonReadout').textContent = rec ? `当前回看：第 ${rec.round} 轮 · ${rec.seasonName}` : '当前：第 0 轮 · 未开始';
}

/* ---------------- 右侧面板 ---------------- */

function renderAll() {
  renderGrid();
  renderLegend();
  renderLedger();
  renderSides();
  renderCell();
  renderAttrib();
  // 概率校验面板由 runEdgeVerify() 负责渲染（切到 verify tab 或点击按钮时触发）。
}

function kpi(label, value, cls = '', title = '') {
  return `<div class="kpi ${cls}" title="${title}"><div class="k-label">${label}</div><div class="k-value">${value}</div></div>`;
}

function renderLedger() {
  const rec = viewRecord();
  const panel = $('#ledgerPanel');
  if (!rec) {
    panel.innerHTML = `<p class="hint">还没有推进。点击左下“推进一轮落种”，这里会给出守恒台账：<br><br><b>播散总数 = 沉降 + 流失 + 在途</b><br><b>沉降 = 累计出苗 + 当前休眠</b></p>
      <div class="eq-box">场景输入与参考数值见 <code>scenarios/${App.scenario.id}.json</code> 与 <code>scenarios/reference-values.json</code>。</div>`;
    return;
  }
  const L = rec.ledger;
  const reasonChips = Object.entries(L.byReason ?? {})
    .filter(([, v]) => Math.abs(v) > 1e-9)
    .map(([k, v]) => `<span class="reason-chip">${reasonLabel(k)}：${fmt(v)}</span>`)
    .join('');
  const rows = App.records
    .map((r, i) => `<tr class="clickable ${i === App.viewIndex ? 'current' : ''}" data-view="${i}">
      <td>R${r.round} · ${r.seasonName}</td>
      <td>${fmt(r.producedDelta)}</td>
      <td>${fmt(r.ledger.settled)}</td>
      <td>${fmt(r.ledger.emerged)}</td>
      <td>${fmt(r.ledger.dormant)}</td>
      <td>${fmt(r.ledger.lost)}</td>
      <td>${fmt(r.ledger.inTransit)}</td>
      <td>${r.ledger.ok ? '✓' : '✗'}</td>
    </tr>`)
    .join('');
  panel.innerHTML = `
    <div class="kpi-grid">
      ${kpi('播散总数 P', fmt(L.produced))}
      ${kpi('沉降 S', fmt(L.settled))}
      ${kpi('累计出苗 E', fmt(L.emerged))}
      ${kpi('当前休眠 D', fmt(L.dormant), '')}
      ${kpi('流失 L', fmt(L.lost), 'loss')}
      ${kpi('在途 T', fmt(L.inTransit), 'transit')}
    </div>
    <div class="eq-box ${L.ok ? '' : 'bad'}">
      <div><span class="${L.ok ? 'eq-ok' : 'eq-bad'}">${L.ok ? '✓ 守恒核对通过' : '✗ 守恒残差异常'}</span>　P = S + L + T</div>
      <div>${fmt(L.produced)} = ${fmt(L.settled)} + ${fmt(L.lost)} + ${fmt(L.inTransit)}　<span style="color:var(--ink-soft)">残差 ${fmt(L.residual, 6)}</span></div>
      <div>沉降细分：S = E + D → ${fmt(L.settled)} = ${fmt(L.emerged)} + ${fmt(L.dormant)}　<span style="color:var(--ink-soft)">残差 ${fmt(L.settledResidual, 6)}</span></div>
      <div class="reason-list">${reasonChips || '<span class="reason-chip">暂无流失</span>'}</div>
    </div>
    <div class="section-title">逐季台账（点击行回看该轮统计格与栖地条件）</div>
    <table class="data">
      <thead><tr><th>轮次/季节</th><th>本轮播散</th><th>沉降</th><th>出苗</th><th>休眠</th><th>流失</th><th>在途</th><th>核对</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="hint">流失原因：out-of-bounds 越界；impermeable 落到水/岩；divider-blocked 分界无开放通道；edge-cell-closed 边缘格未开放。引擎不存在反射/回吹路径。</p>
  `;
  $$('tr[data-view]', panel).forEach((tr) =>
    tr.addEventListener('click', () => {
      App.viewIndex = Number(tr.dataset.view);
      renderAll();
    })
  );
}

function reasonLabel(r) {
  return {
    'out-of-bounds': '越界损失',
    impermeable: '不透水地块',
    'divider-blocked': '分界拦截',
    'edge-cell-closed': '边缘格封闭',
  }[r] ?? r;
}

function renderSides() {
  const rec = viewRecord();
  const panel = $('#sidesPanel');
  if (!rec) {
    panel.innerHTML = '<p class="hint">推进一轮后，这里分别统计 A/B 两侧的出苗数与尚未解除休眠的数量，以及在途批次和休眠池明细。</p>';
    return;
  }
  const t = rec.sideTotals;
  const sideRow = (s, name) => `
    <tr>
      <td><span class="tag ${s.side}">${name}</span></td>
      <td>${fmt(s.produced)}</td>
      <td>${fmt(s.settled)}</td>
      <td class="delta-pos">${fmt(s.emerged)}</td>
      <td style="color:#6d44c7;font-weight:700">${fmt(s.dormant)}</td>
      <td style="color:#b04a2f">${fmt(s.lost)}</td>
      <td style="color:#1f5a86">${fmt(s.inTransit)}</td>
    </tr>`;
  const cohortCards = (rec.cohorts ?? [])
    .map((c) => {
      const check = c.lastCheck;
      const ready = check?.germReady;
      return `<div class="cohort-card">
        <div class="coh-head"><span>地块 (${App.grid.cells.get(c.cellId)?.x},${App.grid.cells.get(c.cellId)?.y}) <span class="tag ${c.side ?? ''}">${c.side ?? '—'}</span></span>
        <span class="tag dorm">休眠 ${fmt(c.count)}</span></div>
        <div>年龄 <b>${c.age}</b> 季 / 要求 ≥ ${c.minAge} 季 · 生于 R${c.bornRound}（${App.scenario.seasons[c.bornSeason]?.name ?? c.bornSeason}）</div>
        <div>发芽条件快照：湿度 ≥ ${c.germ.moistureMin}，温度 ${c.germ.tempMin}~${c.germ.tempMax}°C</div>
        ${check ? `<div>当季实测：湿度 ${check.moisture}、温度 ${check.tempC}°C → <span class="${ready ? 'pass' : 'fail'}">${ready ? '条件满足' : '未满足：' + (check.reasons?.join('；') || '')}</span></div>` : ''}
      </div>`;
    })
    .join('');
  const transitCards = (rec.transit ?? [])
    .map((t) => `<div class="transit-card">
      <div class="tr-head"><span>通道 ${t.channelId} 在途批次</span><span class="tag B">${fmt(t.count)}</span></div>
      <div>来自 ${t.fromSide ?? '?'} 侧 · 目标格 (${t.target?.x},${t.target?.y}) · 生于 R${t.bornRound}</div>
      <div class="hint">下一轮推进时，若该通道仍开放则投递到目标侧；关闭则继续滞留。</div>
    </div>`)
    .join('');
  panel.innerHTML = `
    <div class="section-title">两侧统计（第 ${rec.round} 轮快照，累计）</div>
    <table class="data">
      <thead><tr><th>侧别</th><th>已播</th><th>沉降</th><th>出苗</th><th>未解除休眠</th><th>流失</th><th>在途</th></tr></thead>
      <tbody>${sideRow(t.A, 'A 侧·种源侧')}${sideRow(t.B, 'B 侧·对侧')}</tbody>
    </table>
    <div class="section-title">在途批次（关闭通道时保留）</div>
    <div class="mini-list">${transitCards || '<p class="hint">当前没有在途批次。</p>'}</div>
    <div class="section-title">休眠池（年龄与发芽条件分开存储）</div>
    <div class="mini-list">${cohortCards || '<p class="hint">当前没有休眠队列。</p>'}</div>
  `;
}

function renderCell() {
  const panel = $('#cellPanel');
  const rec = viewRecord();
  const id = App.selectedCellId;
  if (!id) {
    panel.innerHTML = `<p class="hint">在中间关卡视图点击任意地块（例如风向反转后新落种的边缘格），这里会显示：</p>
      <ul style="font-size:12.5px;line-height:1.8;color:var(--ink-soft);padding-left:18px">
        <li>该格落点统计：累计沉降 / 出苗 / 当前休眠；</li>
        <li>所回看轮次<b>当季起效的栖地条件</b>（湿度、温度与发芽阈值对照）；</li>
        <li>地形、所属侧、是否外缘格、通道口等属性。</li>
      </ul>
      <p class="hint">也可以先在“守恒台账”点击任意历史轮次，再点地块回看那一季。</p>`;
    return;
  }
  const cell = App.grid.cells.get(id);
  const s = rec?.statsGrid?.[id];
  const seasonObj = rec ? { ...rec.season, index: rec.seasonIndex } : App.scenario.seasons[0];
  const hab = effectiveHabitat(App.scenario, cell, seasonObj);
  const thisRound = rec?.roundGrid?.[id] ?? 0;
  const terrainName = { soil: '可沉降土壤', water: '不透水水面', rock: '岩石' }[cell.terrain];
  panel.innerHTML = `
    <div class="section-title" style="margin-top:0">地块 (${cell.x}, ${cell.y})</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
      <span class="tag ${cell.side ?? ''}">${cell.side ? cell.side + ' 侧' : '无分界'}</span>
      <span class="reason-chip">${terrainName}</span>
      ${cell.edge ? '<span class="reason-chip">外缘格</span>' : ''}
      ${cell.source ? '<span class="tag ready">种源格</span>' : ''}
      ${cell.channelId ? `<span class="tag B">通道口 ${cell.channelId}</span>` : ''}
      ${cell.closed ? '<span class="tag wait">初始封闭边缘格</span>' : ''}
    </div>
    <div class="kpi-grid">
      ${kpi('累计落点/沉降', fmt(s?.landed ?? 0))}
      ${kpi('本轮落点', fmt(thisRound))}
      ${kpi('累计出苗', fmt(s?.emerged ?? 0), '')}
      ${kpi('当前休眠', fmt(s?.dormant ?? 0), '')}
    </div>
    <div class="section-title">${rec ? `第 ${rec.round} 轮 · ${rec.seasonName} 当季栖地条件` : '当季栖地条件（未推进）'}</div>
    <div class="habitat-grid">
      <span class="h-name">有效湿度</span><span class="h-val">${hab.moisture.toFixed(2)}</span>
      <span class="${hab.moisture >= hab.moistureMin ? 'pass' : 'fail'}">${hab.moisture >= hab.moistureMin ? '达标' : '不足'}</span>
      <span class="h-name">有效温度</span><span class="h-val">${hab.tempC.toFixed(1)}°C</span>
      <span class="${hab.tempC >= hab.tempMin && hab.tempC <= hab.tempMax ? 'pass' : 'fail'}">${hab.tempC >= hab.tempMin && hab.tempC <= hab.tempMax ? '在区间' : '越界'}</span>
      <span class="h-name">发芽湿度下限</span><span class="h-val">≥ ${hab.moistureMin}</span><span></span>
      <span class="h-name">发芽温度区间</span><span class="h-val">${hab.tempMin}~${hab.tempMax}°C</span><span></span>
    </div>
    <div class="eq-box ${hab.germReady ? '' : 'bad'}" style="margin-top:10px">
      ${hab.germReady ? '<span class="eq-ok">✓ 当季条件满足，达到休眠年龄的队列可出苗</span>' : `<span class="eq-bad">✗ 当季不满足发芽条件</span>：${hab.reasons.join('；') || '未知'}`}
    </div>
    ${cell.label ? `<p class="hint">地块备注：${cell.label}</p>` : ''}
  `;
}

function renderAttrib() {
  const panel = $('#attribPanel');
  if (App.records.length < 2) {
    panel.innerHTML = '<p class="hint">至少推进两轮后，这里会把最近两轮的落点统计格逐格相减，并结合播散核权重解释：修改的输入（风向/半径/办法/通道/产量）究竟让哪些地块的落点增加或减少。</p>';
    return;
  }
  const prev = App.records[App.records.length - 2];
  const cur = App.records[App.records.length - 1];
  const a = explainRoundChange(App.scenario, prev, cur);
  const chips = a.changedInputs.map((c) => {
    const label = c.key.startsWith('channels.') ? `通道 ${c.key.split('.')[1]}` : { angleDeg: '风向', radius: '半径', method: '办法', productionOverride: '产量', edgeCellsOpen: '边缘格' }[c.key] ?? c.key;
    return `<span class="input-chip">${label}：${String(c.before)} → ${String(c.after)}</span>`;
  }).join('') || '<span class="input-chip">输入未变（差异来自随机抽样流）</span>';
  const rows = a.cells.slice(0, 12).map((c) => `
    <tr>
      <td>(${c.x},${c.y})${c.side ? ` <span class="tag ${c.side}">${c.side}</span>` : ''}</td>
      <td>${fmt(c.before)}</td>
      <td>${fmt(c.after)}</td>
      <td class="${c.delta >= 0 ? 'delta-pos' : 'delta-neg'}">${c.delta >= 0 ? '+' : ''}${fmt(c.delta)}</td>
      <td class="reason-cell">${c.reasons[0]}</td>
    </tr>`).join('');
  const summary = a.categorySummary.map((s) => `<li>${s}</li>`).join('');
  panel.innerHTML = `
    <div class="attrib-headline">${a.headline}</div>
    <div class="input-chips">${chips}</div>
    <div class="section-title">落点统计格逐格差值（最近两轮 · 按 |Δ| 排序）</div>
    <table class="data">
      <thead><tr><th>地块</th><th>上轮</th><th>本轮</th><th>Δ</th><th>变化来源（核权重/路由）</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="hint">本轮各格落点与上轮相同。</td></tr>'}</tbody>
    </table>
    <div class="section-title">台账类别变化</div>
    <ul style="font-size:12px;line-height:1.7;color:var(--ink-soft);padding-left:18px;margin:0">${summary}</ul>
    <p class="hint">勾选视图上方“与上轮差值”，关卡网格会以绿/红叠加每格 Δ，与本表一一对应。</p>
  `;
}

async function runEdgeVerify() {
  const panel = $('#verifyPanel');
  panel.innerHTML = '<p class="hint">正在进行 4 万次个体抽样对照……</p>';
  const patch = gatherPatch();
  try {
    const report = verifyEdgeProbabilities(App.scenario, {
      samples: 40000,
      seed: Number($('#seedInput').value) || App.scenario.seed,
      angleDeg: patch.angleDeg,
      radius: patch.radius,
      channels: patch.channels,
      edgeCellsOpen: patch.edgeCellsOpen,
      tolerance: 0.02,
    });
    App.edgeReport = report;
    App.edgeReportKey = App.scenario.id;
    const rows = report.edgeRows
      .map((r) => `<tr><td>(${r.x},${r.y})</td><td>${r.predicted.toFixed(4)}</td><td>${r.observed.toFixed(4)}</td><td class="${r.diff <= 0.02 ? 'pass' : 'fail'}">${r.diff.toFixed(4)}</td></tr>`)
      .join('');
    panel.innerHTML = `
      <div style="margin:6px 0 10px">
        <span class="verify-badge ${report.pass ? 'pass' : 'fail'}">${report.pass ? '✓ 边缘格概率校验通过' : '✗ 存在超差边缘格'}</span>
        <span class="hint" style="margin-left:8px">${report.samples} 次抽样 · 最大边缘偏差 ${report.maxEdgeDiff.toFixed(4)}（容差 ${report.tolerance}）</span>
      </div>
      <table class="data">
        <thead><tr><th>外缘格</th><th>核概率预测</th><th>抽样频率</th><th>绝对偏差</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint">预测概率来自与播散引擎相同的风偏核 + 边界/通道路由；抽样使用“按个体采样”同一类别分布。偏差在统计涨落内即说明边缘格去向可被概率解释，配合台账恒等式可证明未凭空丢种。</p>
    `;
  } catch (err) {
    panel.innerHTML = `<p class="hint" style="color:var(--red)">校验失败：${err.message}</p>`;
  }
}

init();

// 供无头浏览器冒烟与外部复核调用
window.__seedApp = {
  App,
  doStep: () => doStep(),
  gatherPatch,
  loadScenarioById: async (id) => {
    const meta = App.scenarioMetas.find((m) => m.id === id);
    if (meta) await loadScenario(meta);
    return meta;
  },
};
