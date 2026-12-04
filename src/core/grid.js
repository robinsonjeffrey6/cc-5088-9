// 生态关卡网格：地块、栖地修饰、内部分界与跨界通道、外缘格/边缘门。
// 坐标约定：x 向右（东），y 向下（南），角度 0°=东，90°=南，180°=西，270°=北。

export const TERRAIN = {
  SOIL: 'soil',
  WATER: 'water',
  ROCK: 'rock',
};

export function cellKey(x, y) {
  return `${x},${y}`;
}

const LAYOUT_CHAR = {
  '.': { terrain: TERRAIN.SOIL, source: false, closed: false },
  S: { terrain: TERRAIN.SOIL, source: true, closed: false },
  E: { terrain: TERRAIN.SOIL, source: false, closed: true }, // 初始封闭的边缘格
  '~': { terrain: TERRAIN.WATER, source: false, closed: false },
  '#': { terrain: TERRAIN.ROCK, source: false, closed: false },
};

export function buildGrid(scenario) {
  const g = scenario.grid;
  const cols = g.cols;
  const rows = g.rows;
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) {
    throw new Error(`场景 ${scenario.id}: grid.cols/rows 必须为正整数`);
  }
  const layout = g.layout;
  if (!Array.isArray(layout) || layout.length !== rows) {
    throw new Error(`场景 ${scenario.id}: layout 行数(${layout?.length}) 与 rows(${rows}) 不一致`);
  }

  const cells = new Map();
  const cellList = [];
  for (let y = 0; y < rows; y++) {
    const row = layout[y];
    if (typeof row !== 'string' || row.length !== cols) {
      throw new Error(`场景 ${scenario.id}: 第 ${y} 行长度应为 ${cols}，实际 ${row?.length}`);
    }
    for (let x = 0; x < cols; x++) {
      const ch = row[x];
      const spec = LAYOUT_CHAR[ch];
      if (!spec) throw new Error(`场景 ${scenario.id}: 未知布局字符 "${ch}" @(${x},${y})`);
      const id = cellKey(x, y);
      const isEdge = x === 0 || y === 0 || x === cols - 1 || y === rows - 1;
      const override = g.habitatOverrides?.[id] ?? {};
      const cell = {
        id,
        x,
        y,
        char: ch,
        terrain: spec.terrain,
        source: spec.source,
        closed: spec.closed,
        edge: isEdge,
        side: g.splitX == null ? null : x < g.splitX ? 'A' : 'B',
        channelId: null,
        gateId: null,
        moistureFactor: override.moistureFactor ?? 1,
        tempOffset: override.tempOffset ?? 0,
        label: override.label ?? null,
      };
      cells.set(id, cell);
      cellList.push(cell);
    }
  }

  const splitX = g.splitX == null ? null : g.splitX;
  if (splitX != null && (!Number.isInteger(splitX) || splitX <= 0 || splitX >= cols)) {
    throw new Error(`场景 ${scenario.id}: splitX 必须在 1..cols-1 之间`);
  }

  const channels = (g.channels ?? []).map((c) => {
    if (!Number.isInteger(c.row) || c.row < 0 || c.row >= rows) {
      throw new Error(`场景 ${scenario.id}: 通道 ${c.id} 的 row 越界`);
    }
    const aMouth = splitX == null ? null : cells.get(cellKey(splitX - 1, c.row));
    const bMouth = splitX == null ? null : cells.get(cellKey(splitX, c.row));
    if (splitX != null) {
      if (!aMouth || aMouth.terrain !== TERRAIN.SOIL) {
        throw new Error(`通道 ${c.id}: A 侧口 (${splitX - 1},${c.row}) 必须是土壤`);
      }
      if (!bMouth || bMouth.terrain !== TERRAIN.SOIL) {
        throw new Error(`通道 ${c.id}: B 侧口 (${splitX},${c.row}) 必须是土壤`);
      }
      aMouth.channelId = c.id;
      bMouth.channelId = c.id;
    }
    return { id: c.id, row: c.row, open: c.open !== false, aMouthId: aMouth?.id ?? null, bMouthId: bMouth?.id ?? null };
  });
  const channelByRow = new Map(channels.map((c) => [c.row, c]));

  const edgeGates = (g.edgeGates ?? []).map((eg) => {
    const cell = cells.get(cellKey(eg.x, eg.y));
    if (!cell) throw new Error(`边缘门 ${eg.id}: 单元格 (${eg.x},${eg.y}) 不存在`);
    if (!cell.edge) throw new Error(`边缘门 ${eg.id}: (${eg.x},${eg.y}) 不是外缘格`);
    cell.gateId = eg.id;
    return { id: eg.id, x: eg.x, y: eg.y, open: eg.open === true, cellId: cell.id };
  });

  const sourceCells = cellList.filter((c) => c.source);
  if (sourceCells.length === 0) throw new Error(`场景 ${scenario.id}: 至少需要一个 S 种源格`);

  return {
    cols,
    rows,
    splitX,
    cells,
    cellList,
    channels,
    channelByRow,
    edgeGates,
    gateById: new Map(edgeGates.map((g) => [g.id, g])),
    sourceCells,
    edgeCellIds: cellList.filter((c) => c.edge).map((c) => c.id),
  };
}

export function cellAt(grid, x, y) {
  if (x < 0 || y < 0 || x >= grid.cols || y >= grid.rows) return null;
  return grid.cells.get(cellKey(x, y)) ?? null;
}

// 当前季节在某地块上实际起效的栖地条件。
export function effectiveHabitat(scenario, cell, season) {
  const moisture = clamp01(season.moisture * cell.moistureFactor);
  const tempC = season.tempC + cell.tempOffset;
  const rule = season.germination;
  return {
    seasonIndex: season.index,
    seasonName: season.name,
    moisture,
    tempC,
    moistureMin: rule.moistureMin,
    tempMin: rule.tempMin,
    tempMax: rule.tempMax,
    germReady: moisture >= rule.moistureMin && tempC >= rule.tempMin && tempC <= rule.tempMax,
    reasons: [
      moisture >= rule.moistureMin ? null : `湿度 ${moisture.toFixed(2)} < 发芽下限 ${rule.moistureMin}`,
      tempC >= rule.tempMin ? null : `温度 ${tempC.toFixed(1)}°C < 下限 ${rule.tempMin}°C`,
      tempC <= rule.tempMax ? null : `温度 ${tempC.toFixed(1)}°C > 上限 ${rule.tempMax}°C`,
    ].filter(Boolean),
  };
}

export function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

export function windVector(angleDeg) {
  const rad = (angleDeg * Math.PI) / 180;
  return { x: Math.cos(rad), y: Math.sin(rad) };
}

// 风向（种子飞行去向）方位标签：角度表示种子飞行方向。
export function directionLabel(angleDeg) {
  const a = ((angleDeg % 360) + 360) % 360;
  const dirs = ['向东', '向东南', '向南', '向西南', '向西', '向西北', '向北', '向东北'];
  return dirs[Math.round(a / 45) % 8];
}
